// Content script for web.whatsapp.com.
// Adds a "Summarize unread" button to the open chat, collects the messages
// below WhatsApp's "N unread messages" divider, and asks the background
// worker for a summary.
(() => {
  "use strict";

  const api = globalThis.browser ?? globalThis.chrome;
  const BAR_ID = "was-bar";
  const POP_ID = "was-date-pop";
  const PANEL_ID = "was-summary-panel";

  // "46 unread messages", "46 MENSAJES NO LEÍDOS", "46 mensagens não lidas", ...
  const UNREAD_RE =
    /^\s*(\d+)\s+(unread message|mensajes? no le[ií]dos?|mensage(?:m|ns) n[aã]o lidas?|ungelesene|messages? non lus?|messaggi non lett)/i;

  let busy = false;
  let fallbackCount = 50;

  api.storage.local.get({ fallbackCount: 50 }).then((s) => {
    fallbackCount = Number(s.fallbackCount) || 50;
  });
  api.storage.onChanged.addListener((changes) => {
    if (changes.fallbackCount) fallbackCount = Number(changes.fallbackCount.newValue) || 50;
  });

  // ---------- DOM helpers ----------

  const mainPane = () => document.querySelector("#main");

  function chatTitle() {
    const header = document.querySelector("#main header");
    if (!header) return "";
    const span = header.querySelector("span[dir='auto'][title], span[dir='auto']");
    return (span?.getAttribute("title") || span?.textContent || "").trim();
  }

  function findUnreadDivider(main) {
    const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const text = node.nodeValue;
      if (text && text.length < 60) {
        const m = text.match(UNREAD_RE);
        if (m) return { el: node.parentElement, count: Number(m[1]) };
      }
    }
    return null;
  }

  // Text of an element with emoji <img alt> kept.
  function textWithEmoji(el) {
    if (!el) return "";
    const clone = el.cloneNode(true);
    clone.querySelectorAll("img[alt]").forEach((img) => img.replaceWith(img.getAttribute("alt")));
    return clone.textContent.replace(/\s+\n/g, "\n").trim();
  }

  // Outermost [data-id] elements inside #main are message rows.
  function messageRows(main) {
    return [...main.querySelectorAll("[data-id]")].filter(
      (el) => !el.parentElement.closest("[data-id]")
    );
  }

  // "[09:19, 12/8/2026] Ana Pérez: " -> { clock, date, author }
  // Some locales put the date first; the part with ":" is the clock.
  function parsePrePlain(s) {
    const m = s && s.match(/^\[([^\]]+)\]\s*(.*?):\s*$/);
    if (!m) return null;
    const parts = m[1].split(",").map((p) => p.trim());
    const clock = parts.find((p) => p.includes(":")) || "";
    const date = parts.find((p) => p !== clock) || "";
    return { clock, date, author: m[2].trim() };
  }

  function parseRow(row, lastAuthor) {
    const pre = row.querySelector("[data-pre-plain-text]");
    const meta = parsePrePlain(pre?.getAttribute("data-pre-plain-text"));
    const textEl = row.querySelector(".selectable-text.copyable-text, span.selectable-text");
    let text = textWithEmoji(textEl);
    if (!text) {
      if (row.querySelector("img[src^='blob:'], video")) text = "[image/video]";
      else if (row.querySelector("[data-icon*='audio'], [data-icon*='ptt'], audio")) text = "[voice note]";
      else if (row.querySelector("[data-icon*='sticker'], img[src*='sticker']")) text = "[sticker]";
      else if (row.querySelector("[data-icon*='document']")) text = "[document]";
      else return null; // system notices, date chips, deleted messages...
    }
    const author = meta?.author || lastAuthor || "?";
    return {
      id: row.getAttribute("data-id"),
      time: meta?.clock || "",
      date: meta?.date || "",
      author,
      text,
      ...headerNames(row, meta?.author, textEl),
    };
  }

  const isPhone = (s) => /^\+?[\d\s\-().]{6,}$/.test(s || "");
  const digitsOf = (s) => (s || "").replace(/\D/g, "");
  const isClock = (s) => /^\d{1,2}:\d{2}(\s*[ap]\.?\s*m\.?)?$/i.test(s);

  // For authors not in your contacts, data-pre-plain-text only has the phone
  // number. The first message of a run shows a header: "~ Push name", the
  // number, then an optional group member label ("Full Stack AI Engineer").
  function headerNames(row, author, textEl) {
    if (!isPhone(author)) return {};
    const leaves = [...row.querySelectorAll("span, div")].filter(
      (e) => !e.children.length && e.textContent.trim() && !(textEl && textEl.contains(e))
    );
    const want = digitsOf(author);
    const i = leaves.findIndex((e) => digitsOf(e.textContent) === want);
    if (i < 0) return {};
    const text = (e) => e?.textContent.trim().replace(/^~\s*/, "") || "";
    const before = leaves[i - 1];
    const after = leaves[i + 1];
    const pushName =
      before && before.getAttribute("dir") === "auto" && !isPhone(text(before)) && !isClock(text(before))
        ? text(before)
        : "";
    // The label follows the number and precedes the message text. Quoted
    // authors and link previews also follow it, but carry a dir attribute.
    const label =
      after &&
      !after.getAttribute("dir") &&
      text(after).length <= 60 &&
      !isClock(text(after)) &&
      !isPhone(text(after)) &&
      (!textEl || after.compareDocumentPosition(textEl) & Node.DOCUMENT_POSITION_FOLLOWING)
        ? text(after)
        : "";
    return { pushName, label };
  }

  // "~Ana Pérez", "…1234 (Product Designer)" or "…1234".
  function displayName(author, names) {
    if (!isPhone(author)) return author;
    const d = digitsOf(author);
    const n = names.get(d) || {};
    if (n.pushName) return `~${n.pushName}`;
    return n.label ? `…${d.slice(-4)} (${n.label})` : `…${d.slice(-4)}`;
  }

  // Merge the push name and label seen on a message into names.
  function rememberNames(names, msg) {
    if (!msg.pushName && !msg.label) return;
    const key = digitsOf(msg.author);
    const prev = names.get(key) || {};
    names.set(key, { pushName: prev.pushName || msg.pushName, label: prev.label || msg.label });
  }

  // Messages in chat order: later messages in a run carry no author,
  // captionless media no date. Take them from the message before.
  function fillGaps(messages) {
    let last = { author: "?", date: "", time: "" };
    for (const m of messages) {
      if (m.author === "?") m.author = last.author;
      if (!m.date) { m.date = last.date; m.time = m.time || last.time; }
      last = m;
    }
  }

  // WhatsApp writes dates in the phone's locale (12/8/2026 may be D/M or M/D).
  // Pick the field order under which every sample is a valid date and the
  // newest one is closest to now without being in the future.
  function makeDateParser(dateStrings) {
    const split = (s) => s.split(/[\/.\-]/).map((x) => Number(x));
    const build = (s, order) => {
      const p = split(s);
      if (p.length !== 3 || p.some(isNaN)) return null;
      let y, mo, d;
      if (order === "YMD") [y, mo, d] = p;
      else if (order === "DMY") [d, mo, y] = p;
      else [mo, d, y] = p;
      if (y < 100) y += 2000;
      if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
      const dt = new Date(y, mo - 1, d);
      return dt.getMonth() === mo - 1 ? dt : null;
    };
    const samples = [...new Set(dateStrings.filter(Boolean))];
    const now = Date.now();
    let best = "DMY";
    let bestScore = Infinity;
    for (const order of ["DMY", "MDY", "YMD"]) {
      const dates = samples.map((s) => build(s, order));
      if (!dates.length || dates.some((d) => !d)) continue;
      const newest = Math.max(...dates.map((d) => d.getTime()));
      const score = newest <= now + 86400000 ? now - newest : Infinity;
      if (score < bestScore) { bestScore = score; best = order; }
    }
    return (dateStr, clock) => {
      const day = dateStr && build(dateStr, best);
      if (!day) return null;
      const c = (clock || "").match(/(\d{1,2}):(\d{2})\s*([ap])?/i);
      if (c) {
        let h = Number(c[1]) % (c[3] ? 12 : 24);
        if (c[3] && /p/i.test(c[3])) h += 12;
        day.setHours(h, Number(c[2]));
      }
      return day.getTime();
    };
  }

  function scrollContainerOf(el) {
    for (let p = el?.parentElement; p; p = p.parentElement) {
      const oy = getComputedStyle(p).overflowY;
      if ((oy === "auto" || oy === "scroll") && p.scrollHeight > p.clientHeight) return p;
    }
    return null;
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const MAX_MESSAGES = 2000;

  // WhatsApp Web keeps only recent history; this button asks the phone for more.
  const OLDER_RE =
    /older messages|mensajes (m[aá]s )?antiguos|mensajes anteriores|mensagens (mais )?antigas|[aä]ltere nachrichten|messages plus anciens|messaggi (meno recenti|pi[uù] vecchi)/i;
  const olderButton = (main) =>
    [...main.querySelectorAll("button")].find((b) => b.textContent.length < 120 && OLDER_RE.test(b.textContent));

  // Collect messages. WhatsApp keeps rows in the DOM but renders a row's
  // content only near the viewport, so the chat is read one screen at a
  // time and rows are keyed by data-id.
  //   { since: ms }  messages at or after that time (scan up)
  //   { count: n }   the last n messages (scan up)
  //   {}             messages below the unread divider (scan down),
  //                  else the last N from the options (scan up)
  async function collectMessages({ since, count, onProgress } = {}) {
    const main = mainPane();
    if (!main) throw new Error("Open a chat first.");

    const divider = since == null && count == null ? findUnreadDivider(main) : null;
    const target =
      since != null ? MAX_MESSAGES : count != null ? count : divider ? divider.count : fallbackCount;
    const collected = new Map();
    const names = new Map(); // phone digits -> { pushName, label }

    const harvest = () => {
      const div = divider && document.contains(divider.el) ? divider.el : null;
      for (const row of messageRows(main)) {
        if (div && !(div.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        const id = row.getAttribute("data-id");
        if (collected.has(id)) continue;
        const msg = parseRow(row, "");
        if (!msg) continue; // not rendered yet, or a system notice
        msg.hasMeta = !!msg.date;
        rememberNames(names, msg);
        collected.set(id, msg);
      }
    };

    const oldestCollected = () => {
      const all = [...collected.values()].filter((m) => m.hasMeta);
      const parse = makeDateParser(all.map((m) => m.date));
      let min = Infinity;
      for (const m of all) min = Math.min(min, parse(m.date, m.time) ?? Infinity);
      return min;
    };

    const rows = messageRows(main);
    const scroller = scrollContainerOf(rows[rows.length - 1]);
    harvest();

    if (scroller && divider) {
      // Unread: read down from the divider to the bottom.
      for (let i = 0; i < 400; i++) {
        if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4) break;
        scroller.scrollTop += scroller.clientHeight * 0.8;
        await sleep(300);
        harvest();
      }
    } else if (scroller) {
      // Since / last N: start at the bottom and read up one screen at a time.
      scroller.scrollTop = scroller.scrollHeight;
      await sleep(300);
      harvest();
      let stale = 0;
      let clicks = 0;
      for (let i = 0; i < 1500 && stale < 8; i++) {
        if (collected.size >= MAX_MESSAGES) break;
        if (since != null ? oldestCollected() < since : collected.size >= target) break;
        const height = scroller.scrollHeight;
        scroller.scrollTop = Math.max(0, scroller.scrollTop - scroller.clientHeight * 0.8);
        await sleep(250);
        harvest();
        onProgress?.(collected.size);
        const atTop = scroller.scrollTop === 0 && scroller.scrollHeight === height;
        if (!atTop) { stale = 0; continue; }
        const older = clicks < 20 && olderButton(main);
        if (older) {
          older.click();
          clicks++;
          stale = 0;
          await sleep(2000);
        } else {
          stale++;
          await sleep(500); // give WhatsApp time to load the previous page
        }
      }
      scroller.scrollTop = scroller.scrollHeight;
    }

    // Put messages in chat order, then fill in what headerless rows lack.
    const order = new Map(messageRows(main).map((r, i) => [r.getAttribute("data-id"), i]));
    let messages = [...collected.values()].sort(
      (a, b) => (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1)
    );
    fillGaps(messages);

    if (since != null) {
      const parse = makeDateParser(messages.map((m) => m.date));
      messages = messages.filter((m) => {
        const ts = parse(m.date, m.time);
        return ts == null || ts >= since;
      });
    }
    if (messages.length > target) messages = messages.slice(-target);
    messages = messages.map((m, i) => ({
      id: m.id,
      ref: i + 1,
      time: m.time,
      author: displayName(m.author, names),
      text: m.text,
    }));
    return { messages, unread: divider ? divider.count : null, chat: chatTitle() };
  }

  // ---------- UI ----------

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  // Tiny, safe markdown: escape first, then inline marks, headings and lists.
  // "[#3]" or "[#3, #7]" -> one "go to message" button per ref.
  const REFS_RE = /\s*\[#\d+(?:\s*,\s*#?\d+)*\]/g;
  const stripRefs = (md) => md.replace(REFS_RE, "");

  // Links become placeholders first, so the other marks never touch a URL.
  const LINK_RE = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g;
  const linkHtml = (url, text) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`;

  function inlineMarkdown(s) {
    const links = [];
    return s
      .replace(LINK_RE, (_, text, url, bare) => {
        links.push(url ? linkHtml(url, text) : linkHtml(bare, bare));
        return `\u0000${links.length - 1}\u0000`;
      })
      .replace(REFS_RE, (m) =>
        m.match(/\d+/g)
          .map((n) => ` <button type="button" class="was-ref" data-ref="${n}" title="Go to message"><svg viewBox="0 0 12 12" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5 8.5 3.5M4.5 3.5h4v4"/></svg></button>`)
          .join("")
      )
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
      .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, "$1<i>$2</i>")
      .replace(/\u0000(\d+)\u0000/g, (_, i) => links[i]);
  }

  function renderMarkdown(md) {
    const lines = escapeHtml(md).split("\n");
    let html = "";
    let list = null; // "ul" | "ol"
    const closeList = () => { if (list) { html += `</${list}>`; list = null; } };
    for (const raw of lines) {
      const ul = raw.match(/^\s*[-*•]\s+(.*)/);
      const ol = raw.match(/^\s*\d+[.)]\s+(.*)/);
      if (ul || ol) {
        const kind = ul ? "ul" : "ol";
        if (list !== kind) { closeList(); html += `<${kind}>`; list = kind; }
        html += `<li>${inlineMarkdown((ul || ol)[1])}</li>`;
        continue;
      }
      closeList();
      const h = raw.match(/^#{1,6}\s+(.*)/);
      if (h) html += `<h4>${inlineMarkdown(h[1])}</h4>`;
      else if (raw.trim()) html += `<p>${inlineMarkdown(raw)}</p>`;
    }
    closeList();
    return html;
  }

  // ---------- Panel: summary plus follow-up conversation ----------

  // The conversation behind the open panel. history holds the summary as the
  // first assistant turn, then each question and answer.
  let convo = null; // { chat, messages, refIds, focus?, history: [{ role, content }] }
  // Counts summary runs; closing the panel bumps it, so a run still going
  // knows its panel is gone and stops instead of opening it again.
  let panelRun = 0;

  function closePanel() {
    panelRun++;
    document.getElementById(PANEL_ID)?.remove();
    convo = null;
  }

  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <div class="was-head">
        <img class="was-logo" alt="">
        <span class="was-title"></span>
        <button type="button" class="was-copy was-icon" title="Copy" aria-label="Copy"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg></button>
        <button type="button" class="was-close was-icon" title="Close" aria-label="Close"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      </div>
      <div class="was-meta"></div>
      <div class="was-body">
        <div class="was-summary"></div>
        <div class="was-thread"></div>
      </div>
      <form class="was-ask" hidden>
        <textarea rows="1" placeholder="Ask about these messages…"></textarea>
        <button type="submit" title="Send" aria-label="Send"><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M3.4 20.4 21 12 3.4 3.6v6.5L16 12 3.4 13.9z"/></svg></button>
      </form>`;
    panel.querySelector(".was-logo").src = api.runtime.getURL("icons/icon-32.png");
    panel.querySelector(".was-close").onclick = closePanel;
    panel.querySelector(".was-body").addEventListener("click", (e) => {
      const b = e.target.closest("[data-ref]");
      if (b) goToMessage(Number(b.dataset.ref));
    });
    const copyBtn = panel.querySelector(".was-copy");
    const copyIcon = copyBtn.innerHTML;
    copyBtn.onclick = async () => {
      await navigator.clipboard.writeText(copyText());
      copyBtn.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>';
      clearTimeout(copyBtn.t);
      copyBtn.t = setTimeout(() => (copyBtn.innerHTML = copyIcon), 1500);
    };

    wireAsk(panel.querySelector(".was-ask"), (q) => {
      if (busy || !convo) return false;
      onAsk(q);
    });
    keepKeys(panel);
    document.body.appendChild(panel);
    return panel;
  }

  // Question box: grows with the text, Enter sends, Shift+Enter breaks the
  // line. submit(question) returns false to keep the text.
  function wireAsk(form, submit) {
    const input = form.querySelector("textarea");
    // box-sizing is border-box, so add the borders to scrollHeight.
    const grow = () => {
      input.style.height = "auto";
      const borders = input.offsetHeight - input.clientHeight;
      input.style.height = `${Math.min(input.scrollHeight + borders, 120)}px`;
    };
    input.addEventListener("input", grow);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const q = input.value.trim();
      if (!q || submit(q) === false) return;
      input.value = "";
      grow();
    });
  }

  // WhatsApp moves typing into its own composer: keep our keys to ourselves.
  function keepKeys(el) {
    for (const type of ["keydown", "keypress", "keyup", "paste"]) {
      el.addEventListener(type, (e) => e.stopPropagation());
    }
  }

  function copyText() {
    if (!convo) return document.querySelector(`#${PANEL_ID} .was-summary`)?.innerText || "";
    return convo.history
      .map((t, i) => (i === 0 ? stripRefs(t.content) : `${t.role === "user" ? "Q" : "A"}: ${stripRefs(t.content)}`))
      .join("\n\n");
  }

  // Header and status. body/html replace the summary area.
  function showPanelNow({ title, body, html, meta, error, keepThread }) {
    const panel = ensurePanel();
    panel.querySelector(".was-title").textContent = title;
    const metaEl = panel.querySelector(".was-meta");
    delete metaEl.dataset.base;
    metaEl.textContent = meta || "";
    const summary = panel.querySelector(".was-summary");
    summary.classList.toggle("was-error", !!error);
    if (html != null) summary.innerHTML = html;
    else summary.textContent = body || "";
    if (!keepThread) panel.querySelector(".was-thread").textContent = "";
    panel.querySelector(".was-ask").hidden = !convo;
  }

  // Follow streamed text unless the user scrolled up to read.
  function keepScrolledDown(body) {
    if (body && body.scrollHeight - body.scrollTop - body.clientHeight < 80) {
      body.scrollTop = body.scrollHeight;
    }
  }

  function addTurn(thread, role, { md, text, error, pending }) {
    if (!thread) return null;
    const el = document.createElement("div");
    el.className = `was-turn was-${role}`;
    setTurn(el, { md, text, error, pending });
    thread.appendChild(el);
    // Scroll only the box's own body. scrollIntoView would also scroll
    // WhatsApp's containers and could push the box off screen.
    const body = thread.closest(".was-body");
    body?.scrollTo({ top: body.scrollHeight, behavior: "smooth" });
    return el;
  }

  function setTurn(el, { md, text, error, pending }) {
    el.classList.toggle("was-error", !!error);
    el.classList.toggle("was-pending", !!pending);
    if (md != null) el.innerHTML = renderMarkdown(md);
    else el.textContent = text || "";
  }

  const fmtDate = (ms) =>
    new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

  function flashMeta(text) {
    const meta = document.querySelector(`#${PANEL_ID} .was-meta`);
    if (!meta) return;
    const old = meta.dataset.base ?? meta.textContent;
    meta.dataset.base = old;
    meta.textContent = text;
    clearTimeout(flashMeta.t);
    flashMeta.t = setTimeout(() => (meta.textContent = old), 2500);
  }

  async function goToMessage(ref, c = convo) {
    const id = c?.refIds[ref - 1];
    if (!id) return;
    if (chatTitle() !== c.chat) return flashMeta(`Open "${c.chat}" first.`);
    const main = mainPane();
    const find = () => main.querySelector(`[data-id="${CSS.escape(id)}"]`);
    let row = find();
    // Scrolled out of the loaded range: scroll up until WhatsApp renders it.
    for (let i = 0; !row && i < 40; i++) {
      const rows = messageRows(main);
      const scroller = scrollContainerOf(rows[rows.length - 1]);
      if (!scroller) break;
      scroller.scrollTop = 0;
      await sleep(600);
      row = find();
    }
    if (!row) return flashMeta("Message not found in the loaded chat.");
    row.scrollIntoView({ block: "center", behavior: "smooth" });
    row.classList.remove("was-flash");
    void row.offsetWidth; // restart the animation
    row.classList.add("was-flash");
    setTimeout(() => row.classList.remove("was-flash"), 2200);
  }

  // Sends a request to the background worker and streams the reply.
  // onText(fullTextSoFar, status) runs as text arrives, at most once per
  // frame. status says what the model is doing while there is no text yet.
  // live(), if given, is checked as text arrives: once it returns false (its
  // box was closed), the request is dropped, which also stops the model.
  function streamRequest(msg, onText, live = () => true) {
    return new Promise((resolve) => {
      const port = api.runtime.connect({ name: "stream" });
      let text = "";
      let status = "";
      let frame = 0;
      let settled = false;
      const flush = () => {
        frame = 0;
        if (!live()) return finish({ ok: false, cancelled: true, error: "Closed." });
        onText(text, status);
      };
      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (frame) cancelAnimationFrame(frame);
        port.disconnect();
        resolve(res);
      };
      port.onMessage.addListener((m) => {
        if (m.type === "delta") {
          text += m.text;
          if (!frame) frame = requestAnimationFrame(flush);
        } else if (m.type === "reset") {
          text = "";
          status = m.status || "";
          flush();
        } else if (m.type === "done") {
          finish(m);
        }
      });
      port.onDisconnect.addListener(() =>
        finish({ ok: false, error: "Extension was reloaded. Reload this tab." })
      );
      port.postMessage(msg);
    });
  }

  function setBusy(on) {
    busy = on;
    document.getElementById(BAR_ID)?.classList.toggle("was-busy", on);
    const send = document.querySelector(`#${PANEL_ID} .was-ask button`);
    if (send) send.disabled = on;
  }

  // since: ms timestamp for "from date" mode; count: last n messages.
  // Neither: unread, else the last N from the options.
  async function onSummarize({ since, count } = {}) {
    if (busy) return;
    setBusy(true);
    convo = null;
    document.getElementById(POP_ID)?.remove();
    const run = ++panelRun;
    const live = () => run === panelRun;
    const showPanel = (o) => live() && showPanelNow(o);
    try {
      showPanel({
        title: "Summarizing…",
        body: since != null ? `Loading messages since ${fmtDate(since)}…` : "Collecting messages…",
      });
      const { messages, unread, chat } = await collectMessages({
        since,
        count,
        onProgress: (n) =>
          showPanel({ title: "Summarizing…", body: `Loading older messages… (${n} loaded)` }),
      });
      if (!live()) return; // closed while loading: do not call the model
      if (!messages.length) throw new Error("No messages found to summarize.");
      showPanel({ title: "Summarizing…", body: `Sending ${messages.length} messages to the model…` });

      const payload = messages.map(({ id, ...m }) => m);
      const refIds = messages.map((m) => m.id);
      const title = chat ? `Summary: ${chat}` : "Summary";
      // Refs work while streaming, so set the conversation up front.
      convo = { chat, messages: payload, refIds, history: [] };
      const res = await streamRequest(
        { type: "summarize", chat, messages: payload },
        (text) => showPanel({ title, html: renderMarkdown(text), meta: "Writing…" }),
        live
      );
      if (!live()) return;
      if (!res?.ok) throw new Error(res?.error || "Unknown error");
      convo.history.push({ role: "assistant", content: res.text });
      const label =
        since != null
          ? `${messages.length} messages since ${fmtDate(since)}`
          : unread != null
            ? `${messages.length} of ${unread} unread`
            : `last ${messages.length} messages`;
      showPanel({
        title,
        html: renderMarkdown(res.text),
        meta: `${label} · via ${res.provider}`,
      });
    } catch (e) {
      if (!live()) return;
      convo = null;
      showPanel({ title: "Summary failed", body: String(e.message || e), error: true });
    } finally {
      setBusy(false);
    }
  }

  // Asks a question in conversation c and streams the answer into box:
  // { root, setBusy }, where root holds .was-body, .was-thread and a textarea.
  // Closing root drops the request.
  async function askIn(c, question, box) {
    const thread = box.root.querySelector(".was-thread");
    const body = box.root.querySelector(".was-body");
    box.setBusy(true);
    addTurn(thread, "user", { text: question });
    const answerEl = addTurn(thread, "assistant", { text: "Thinking…", pending: true });
    try {
      const res = await streamRequest(
        { type: "ask", chat: c.chat, messages: c.messages, focus: c.focus, history: c.history, question },
        (text, status) => {
          if (!answerEl) return;
          setTurn(answerEl, text ? { md: text } : { text: status || "Thinking…", pending: true });
          keepScrolledDown(body);
        },
        () => box.root.isConnected
      );
      if (!res?.ok) throw new Error(res?.error || "Unknown error");
      c.history.push({ role: "user", content: question }, { role: "assistant", content: res.text });
      if (answerEl) setTurn(answerEl, { md: res.text });
    } catch (e) {
      if (answerEl) setTurn(answerEl, { text: String(e.message || e), error: true });
    } finally {
      box.setBusy(false);
      box.root.querySelector("textarea")?.focus();
    }
  }

  function onAsk(question) {
    const panel = document.getElementById(PANEL_ID);
    if (panel) askIn(convo, question, { root: panel, setBusy });
  }

  // ---------- Ask about one message ----------
  // A small logo button sits beside the message under the mouse. Clicking it
  // opens a question box next to that message.

  const MSG_BTN_ID = "was-msg-btn";
  const CONTEXT_BEFORE = 20;
  const CONTEXT_AFTER = 5;
  let hoverRow = null;

  // Messages parsed so far, by data-id. WhatsApp renders a row's content
  // only near the viewport, so rows the user scrolled past are kept here.
  const seen = new Map();

  function harvestSeen(main) {
    for (const row of messageRows(main)) {
      const m = parseRow(row, "");
      if (m) seen.set(m.id, m);
    }
    if (seen.size > 5000) [...seen.keys()].slice(0, 1000).forEach((k) => seen.delete(k));
  }

  // The target message plus the messages around it. If too few earlier
  // messages are known, read a few screens up, then scroll back so the
  // target sits where it was.
  async function contextAround(target) {
    const main = mainPane();
    const id = target.getAttribute("data-id");
    const around = () => {
      const rows = messageRows(main);
      const idx = rows.findIndex((r) => r.getAttribute("data-id") === id);
      if (idx < 0) return [];
      // Read further back than needed so headerless rows find their author.
      return rows.slice(Math.max(0, idx - CONTEXT_BEFORE * 3), idx + CONTEXT_AFTER * 3 + 1);
    };
    const earlier = () => {
      const w = around();
      const i = w.findIndex((r) => r.getAttribute("data-id") === id);
      return w.slice(0, i).filter((r) => seen.has(r.getAttribute("data-id"))).length;
    };
    harvestSeen(main);
    const scroller = scrollContainerOf(target);
    if (scroller && earlier() < CONTEXT_BEFORE) {
      const anchor = target.getBoundingClientRect().top;
      for (let i = 0; i < 4 && earlier() < CONTEXT_BEFORE && scroller.scrollTop > 0; i++) {
        scroller.scrollTop -= scroller.clientHeight * 0.8;
        await sleep(250);
        harvestSeen(main);
      }
      const row = main.querySelector(`[data-id="${CSS.escape(id)}"]`);
      if (row) scroller.scrollTop += row.getBoundingClientRect().top - anchor;
    }

    const names = new Map();
    const list = around()
      .map((r) => seen.get(r.getAttribute("data-id")))
      .filter(Boolean)
      .map((m) => ({ ...m })); // fillGaps edits in place; keep the cache raw
    list.forEach((m) => rememberNames(names, m));
    fillGaps(list);
    const t = list.findIndex((m) => m.id === id);
    if (t < 0) return null;
    const picked = list.slice(Math.max(0, t - CONTEXT_BEFORE), t + CONTEXT_AFTER + 1);
    const messages = picked.map((m, i) => ({
      id: m.id,
      ref: i + 1,
      time: m.time,
      author: displayName(m.author, names),
      text: m.text,
    }));
    return { messages, focus: picked.indexOf(list[t]) + 1, chat: chatTitle() };
  }

  // ---------- Popover next to the message ----------

  const MSG_POP_ID = "was-msg-pop";
  let msgConvo = null; // { id, row, chat, messages, refIds, focus, history }
  let msgBusy = false;

  let msgResize = null; // ResizeObserver on the popover's parts

  function closeMsgPop() {
    msgResize?.disconnect();
    msgResize = null;
    document.getElementById(MSG_POP_ID)?.remove();
    msgConvo = null;
    msgBusy = false; // an answer still on its way lands in the removed box
  }

  // The popover's height is set from its content, so it can animate (CSS
  // transition on height) and so positionMsgPop knows the final size while
  // the transition runs.
  const MSG_POP_MAX_H = 360;
  function msgPopHeight(pop) {
    const part = (sel) => pop.querySelector(sel)?.offsetHeight || 0;
    const thread = pop.querySelector(".was-thread");
    const body = thread?.childElementCount ? thread.offsetHeight + 1 : 0; // + the form's top border
    return Math.min(MSG_POP_MAX_H, part(".was-head") + body + part(".was-ask"));
  }

  function fitMsgPop() {
    const pop = document.getElementById(MSG_POP_ID);
    if (!pop || !msgConvo) return;
    const h = msgPopHeight(pop);
    if (h && h !== msgConvo.height) {
      msgConvo.height = h;
      pop.style.height = `${h}px`;
      positionMsgPop(true);
    }
  }

  // Beside the top of the bubble, where its button was, if there is room;
  // else below or above it. Always inside the visible message list. The side
  // is chosen once, so a growing answer never makes the popover jump to the
  // other side; it grows down, or up when it sits above the message, and
  // slides back inside the list when it would leave it. animate glides to
  // the new place (size changes); scrolling follows the message at once.
  function positionMsgPop(animate = false) {
    const pop = document.getElementById(MSG_POP_ID);
    const main = mainPane();
    if (!pop || !msgConvo) return;
    if (!main) return closeMsgPop();
    if (!document.contains(msgConvo.row)) {
      msgConvo.row = main.querySelector(`[data-id="${CSS.escape(msgConvo.id)}"]`);
    }
    const bubble = msgConvo.row?.querySelector("[data-testid='msg-container']");
    if (!bubble) return;
    const b = bubble.getBoundingClientRect();
    const a = listArea(msgConvo.row);
    const w = pop.offsetWidth;
    const h = msgConvo.height || pop.offsetHeight;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi));
    const outgoing = b.left + b.width / 2 > a.left + a.width / 2;
    if (!msgConvo.side) {
      const room = outgoing ? b.left - a.left : a.right - b.right;
      if (room - 16 >= w) msgConvo.side = "beside";
      // Below if the full-size box fits there, else above.
      else msgConvo.side = b.bottom + 6 + MSG_POP_MAX_H <= a.bottom - 8 ? "below" : "above";
    }
    let x;
    let y;
    if (msgConvo.side === "beside") {
      x = outgoing ? b.left - w - 8 : b.right + 8;
      y = b.top;
    } else {
      x = outgoing ? b.right - w : b.left;
      y = msgConvo.side === "below" ? b.bottom + 6 : b.top - h - 6;
    }
    x = clamp(x, a.left + 8, a.right - w - 8);
    y = clamp(y, a.top + 8, Math.max(a.top + 8, a.bottom - h - 8));
    pop.classList.toggle("was-glide", animate);
    pop.style.left = `${Math.round(x)}px`;
    pop.style.top = `${Math.round(y)}px`;
  }

  function setMsgBusy(on) {
    msgBusy = on;
    const send = document.querySelector(`#${MSG_POP_ID} .was-ask button`);
    if (send) send.disabled = on;
  }

  // Opens a small question box next to one message. Nothing is sent until
  // the user asks; the messages around it go along as context.
  async function onAskMessage(row) {
    if (msgBusy) return;
    hideMsgButton();
    closeMsgPop();
    document.getElementById(POP_ID)?.remove();

    const pop = document.createElement("div");
    pop.id = MSG_POP_ID;
    pop.innerHTML = `
      <div class="was-head">
        <img class="was-logo" alt="">
        <span class="was-title">Ask about this message</span>
        <button type="button" class="was-close was-icon" title="Close" aria-label="Close"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      </div>
      <div class="was-body"><div class="was-thread"></div></div>
      <form class="was-ask">
        <textarea rows="1" placeholder="e.g. what does a word mean?"></textarea>
        <button type="submit" title="Send" aria-label="Send"><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M3.4 20.4 21 12 3.4 3.6v6.5L16 12 3.4 13.9z"/></svg></button>
      </form>`;
    pop.querySelector(".was-logo").src = api.runtime.getURL("icons/icon-32.png");
    pop.querySelector(".was-close").onclick = closeMsgPop;
    pop.querySelector(".was-body").addEventListener("click", (e) => {
      const b = e.target.closest("[data-ref]");
      if (b) goToMessage(Number(b.dataset.ref), msgConvo);
    });
    // Only this box's request may change the busy state: after it closes,
    // another box may be open and busy.
    const box = { root: pop, setBusy: (on) => pop.isConnected && setMsgBusy(on) };
    let pending = null; // a question typed before the context was ready
    wireAsk(pop.querySelector(".was-ask"), (q) => {
      if (msgBusy) return false;
      if (!msgConvo?.messages) {
        pending = q;
        return;
      }
      askIn(msgConvo, q, box);
    });
    keepKeys(pop);
    pop.addEventListener("keydown", (e) => e.key === "Escape" && closeMsgPop());
    document.body.appendChild(pop);

    const id = row.getAttribute("data-id");
    msgConvo = { id, row, history: [] };
    msgConvo.height = msgPopHeight(pop);
    pop.style.height = `${msgConvo.height}px`;
    positionMsgPop();
    msgResize = new ResizeObserver(fitMsgPop);
    for (const el of pop.querySelectorAll(".was-head, .was-thread, .was-ask")) msgResize.observe(el);
    pop.querySelector("textarea").focus();

    try {
      const ctx = await contextAround(row);
      if (msgConvo?.id !== id) return; // closed or replaced meanwhile
      if (!ctx) throw new Error("Could not read this message.");
      const { messages, focus, chat } = ctx;
      Object.assign(msgConvo, {
        chat,
        messages: messages.map(({ id: _, ...m }) => m),
        refIds: messages.map((m) => m.id),
        focus,
      });
      positionMsgPop();
      if (pending) askIn(msgConvo, pending, box);
    } catch (e) {
      if (msgConvo?.id !== id) return;
      addTurn(pop.querySelector(".was-thread"), "assistant", { text: String(e.message || e), error: true });
    }
  }

  // Follow the message while the chat scrolls; close when clicking elsewhere
  // or when another chat opens.
  document.addEventListener(
    "scroll",
    () => {
      if (msgConvo) requestAnimationFrame(positionMsgPop);
    },
    true
  );
  document.addEventListener(
    "mousedown",
    (e) => {
      const inside = (id) => document.getElementById(id)?.contains(e.target);
      // The options menu: its own ⌄ button toggles it.
      const menu = document.getElementById(POP_ID);
      if (menu && !menu.contains(e.target) && !e.target.closest?.(`#${BAR_ID} .was-date`)) menu.remove();
      // The summary panel. The bar and the options menu start a new summary,
      // which replaces it anyway; the message box and its button sit on top.
      if (
        document.getElementById(PANEL_ID) &&
        ![PANEL_ID, BAR_ID, POP_ID, MSG_POP_ID, MSG_BTN_ID].some(inside)
      ) {
        closePanel();
      }
      const pop = document.getElementById(MSG_POP_ID);
      if (!pop || pop.contains(e.target) || e.target.closest?.(`#${MSG_BTN_ID}`)) return;
      closeMsgPop();
    },
    true
  );

  function msgButton() {
    let btn = document.getElementById(MSG_BTN_ID);
    if (btn) return btn;
    btn = document.createElement("button");
    btn.id = MSG_BTN_ID;
    btn.type = "button";
    btn.title = "Ask about this message";
    btn.setAttribute("aria-label", "Ask about this message");
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M13.5 2 4.5 13.5h6.2L9.8 22l9-11.5h-6.2z"/></svg>';
    btn.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus in WhatsApp
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (hoverRow && document.contains(hoverRow)) onAskMessage(hoverRow);
    });
    btn.addEventListener("mouseleave", (e) => {
      if (!hoverRow?.contains(e.relatedTarget)) hideMsgButton();
    });
    document.body.appendChild(btn);
    return btn;
  }

  // The visible message list: the chat pane minus its header and composer.
  function listArea(row) {
    return (scrollContainerOf(row) || mainPane()).getBoundingClientRect();
  }

  function hideMsgButton() {
    hoverRow = null;
    document.getElementById(MSG_BTN_ID)?.classList.remove("was-show");
  }

  // Place the button beside the top of the bubble, on the side away from
  // the bubble's tail: right of incoming messages, left of outgoing ones.
  function showMsgButton(row) {
    const bubble = row.querySelector("[data-testid='msg-container']");
    const main = mainPane();
    if (!bubble || !main || !parseRow(row, "")) return hideMsgButton();
    hoverRow = row;
    const btn = msgButton();
    const b = bubble.getBoundingClientRect();
    const m = listArea(row);
    if (b.bottom < m.top + 8 || b.top > m.bottom - 8) return hideMsgButton();
    const outgoing = b.left + b.width / 2 > m.left + m.width / 2;
    // WhatsApp's own hover buttons sit beside the middle of short bubbles.
    const gap = b.height < 72 ? 40 : 8;
    const size = 26;
    const x = outgoing ? b.left - gap - size : b.right + gap;
    const y = Math.max(m.top + 4, b.top + 2);
    btn.style.left = `${Math.round(x)}px`;
    btn.style.top = `${Math.round(y)}px`;
    btn.classList.add("was-show");
  }

  document.addEventListener(
    "mouseover",
    (e) => {
      if (e.target.closest?.(`#${MSG_BTN_ID}`)) return;
      const main = mainPane();
      let row = main && main.contains(e.target) ? e.target.closest("[data-id]") : null;
      // Rows can nest [data-id] elements; the outermost one is the message.
      while (row?.parentElement?.closest("[data-id]")) row = row.parentElement.closest("[data-id]");
      if (!row) return hideMsgButton();
      if (row !== hoverRow) showMsgButton(row);
    },
    true
  );
  // The button is fixed, so hide it when the chat scrolls under it.
  document.addEventListener("scroll", () => hideMsgButton(), true);

  // ---------- Copy the last messages as context for an LLM ----------

  const COPY_MAX = 50;
  let copyCount = 5; // set with the slider in the button
  const copyLabel = () => `Copy last ${copyCount} as LLM context`;
  const copyTitle = () =>
    `Copy the last ${copyCount === 1 ? "message" : `${copyCount} messages`}, with photos, audio and files, to paste into an LLM`;
  let copying = false;

  // Asks page.js, which can reach WhatsApp's message store, for the last
  // messages of the open chat with their media.
  function exportFromPage(count, onProgress) {
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const finish = (settle, value) => {
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        settle(value);
      };
      const timer = setTimeout(() => finish(reject, new Error("Reload this tab, then try again.")), 3000);
      const onMessage = (e) => {
        const m = e.data;
        if (e.source !== window || m?.source !== "was-page" || m.id !== id) return;
        if (m.type === "started") clearTimeout(timer);
        else if (m.type === "progress") onProgress(m.done, m.total);
        else if (m.ok) finish(resolve, m);
        else finish(reject, new Error(m.error));
      };
      window.addEventListener("message", onMessage);
      window.postMessage({ source: "was-content", type: "export", id, count }, location.origin);
    });
  }

  function toBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  // The native host saves the file and puts it on the clipboard.
  async function copyFile(name, blob) {
    const port = api.runtime.connect({ name: "copy-file" });
    const reply = new Promise((resolve) => {
      port.onMessage.addListener(resolve);
      port.onDisconnect.addListener(() => resolve({ ok: false, error: "Extension was reloaded. Reload this tab." }));
    });
    try {
      port.postMessage({ type: "copy-file", name });
      const size = 3 * 1024 * 1024;
      for (let at = 0; at < blob.size; at += size) {
        port.postMessage({ type: "chunk", data: await toBase64(blob.slice(at, at + size)) });
      }
      port.postMessage({ type: "end" });
    } catch {
      // The port closed early: reply says why.
    }
    const res = await reply;
    port.disconnect();
    return res;
  }

  function downloadFile(name, blob) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }

  // Text only: copied as text. With media: a zip of the transcript and the
  // files. Without the native host the zip is downloaded instead, and the
  // clipboard gets the transcript.
  async function onCopyContext() {
    if (copying) return;
    copying = true;
    const btn = document.querySelector(`#${BAR_ID} .was-context`);
    const show = (text, title = "") => {
      btn.querySelector("span").textContent = text;
      btn.title = title;
    };
    const slider = document.querySelector(`#${BAR_ID} .was-context-count`);
    btn.disabled = slider.disabled = true;
    show("Copying…");
    // Start the clipboard write now, while the click still allows it. Its
    // text arrives later; rejecting it leaves the clipboard alone.
    let giveText;
    let dropText;
    const text = new Promise((resolve, reject) => ((giveText = resolve), (dropText = reject)));
    const written = navigator.clipboard
      .write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })])
      .then(() => null, (e) => e);
    const writeText = async (t) => {
      giveText(t);
      const err = await written;
      if (err) throw err;
    };
    try {
      const data = await exportFromPage(copyCount, (done, total) => total && show(`Copying… ${Math.min(done, total)}/${total} files`));
      if (!data.messages.length) throw new Error("No messages to copy.");
      const { text: md, files } = globalThis.wasExport.transcript(data);
      const missing = data.messages.filter((m) => m.media?.missing).length;
      const note = missing ? ` (${missing} media missing)` : "";
      if (!files.length) {
        await writeText(md);
        show(`Copied as text${note}`);
      } else {
        const name = globalThis.wasExport.zipName(data.chat);
        const zip = await globalThis.wasExport.zip([{ path: "chat.md", blob: new Blob([md]) }, ...files]);
        const res = await copyFile(name, zip);
        if (res?.ok) {
          dropText(new Error("copied as a file"));
          show(`Copied zip, paste it${note}`);
        } else {
          downloadFile(name, zip);
          await writeText(md);
          show(`Copied text, zip downloaded${note}`, `${res?.error || ""} Run native-host/install.sh to copy the zip itself.`.trim());
        }
      }
    } catch (e) {
      dropText(e);
      show("Copy failed", String(e.message || e));
      console.warn("[Superpowers for WhatsApp] copy failed:", e);
    } finally {
      btn.disabled = slider.disabled = false;
      copying = false;
      clearTimeout(showCopyLabel.t);
      showCopyLabel.t = setTimeout(() => !copying && showCopyLabel(), 4000);
    }
  }

  function showCopyLabel() {
    const btn = document.querySelector(`#${BAR_ID} .was-context`);
    if (!btn) return;
    btn.querySelector("span").textContent = copyLabel();
    btn.title = copyTitle();
  }

  function wireCopySlider(slider) {
    const fill = () => slider.style.setProperty("--fill", `${((copyCount - 1) / (COPY_MAX - 1)) * 100}%`);
    fill();
    slider.addEventListener("input", () => {
      copyCount = Number(slider.value);
      fill();
      showCopyLabel();
    });
    // Give the keyboard back to WhatsApp after a drag, but keep the keys that
    // move the slider from also moving WhatsApp's own lists.
    slider.addEventListener("pointerup", () => slider.blur());
    slider.addEventListener("keydown", (e) => {
      if (/^(Arrow|Page|Home|End)/.test(e.key)) e.stopPropagation();
    });
  }

  // <input type="datetime-local"> value for a Date, in local time.
  const toLocalInput = (d) =>
    new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

  function toggleDatePopover() {
    const existing = document.getElementById(POP_ID);
    if (existing) return existing.remove();
    const pop = document.createElement("div");
    pop.id = POP_ID;
    const startOfDay = (daysAgo) => {
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - daysAgo);
      return d;
    };
    pop.innerHTML = `
      <label>Summarize from</label>
      <input type="datetime-local">
      <div class="was-chips">
        <button type="button" data-days="0">Today</button>
        <button type="button" data-days="1">Yesterday</button>
        <button type="button" data-days="7">7 days</button>
      </div>
      <button type="button" class="was-go was-go-date">Summarize</button>
      <hr>
      <label for="was-count">Summarize the last</label>
      <div class="was-count-row">
        <input id="was-count" type="number" min="1" max="${MAX_MESSAGES}" step="1">
        <span>messages</span>
        <button type="button" class="was-go was-go-count">Summarize</button>
      </div>`;
    const input = pop.querySelector("input[type='datetime-local']");
    const countInput = pop.querySelector("#was-count");
    countInput.value = String(fallbackCount);
    input.value = toLocalInput(startOfDay(0));
    input.max = toLocalInput(new Date());
    pop.querySelectorAll("[data-days]").forEach((b) => {
      b.onclick = () => (input.value = toLocalInput(startOfDay(Number(b.dataset.days))));
    });
    const byDate = () => {
      const ms = new Date(input.value).getTime();
      if (!isNaN(ms)) onSummarize({ since: ms });
    };
    const byCount = () => {
      const n = Math.round(Number(countInput.value));
      if (!(n >= 1)) return countInput.focus();
      onSummarize({ count: Math.min(n, MAX_MESSAGES) });
    };
    pop.querySelector(".was-go-date").onclick = byDate;
    pop.querySelector(".was-go-count").onclick = byCount;
    // Keep WhatsApp's global key handlers from stealing typing.
    pop.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key !== "Enter") return;
      if (e.target === input) byDate();
      if (e.target === countInput) byCount();
    });
    document.body.appendChild(pop);
    input.focus();
  }

  function ensureButton() {
    const main = mainPane();
    let bar = document.getElementById(BAR_ID);
    if (!main) {
      bar?.remove();
      document.getElementById(POP_ID)?.remove();
      return;
    }
    if (!bar) {
      bar = document.createElement("div");
      bar.id = BAR_ID;
      bar.innerHTML = `
        <div class="was-context-box">
          <button type="button" class="was-context" title="${copyTitle()}"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg><span aria-live="polite">${copyLabel()}</span></button>
          <input type="range" class="was-context-count" min="1" max="${COPY_MAX}" step="1" value="${copyCount}" title="How many messages to copy" aria-label="How many messages to copy">
        </div>
        <button type="button" class="was-main"></button>
        <button type="button" class="was-date" title="More summary options" aria-label="More summary options" aria-haspopup="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button>`;
      bar.querySelector(".was-context").addEventListener("click", onCopyContext);
      wireCopySlider(bar.querySelector(".was-context-count"));
      bar.querySelector(".was-main").addEventListener("click", () => onSummarize());
      bar.querySelector(".was-date").addEventListener("click", toggleDatePopover);
      document.body.appendChild(bar);
    }
    const btn = bar.querySelector(".was-main");
    const divider = findUnreadDivider(main);
    const label = divider ? `✨ Summarize ${divider.count} unread` : `✨ Summarize last ${fallbackCount}`;
    if (btn.dataset.label !== label) {
      btn.dataset.label = label;
      btn.textContent = label;
    }
  }

  let scheduled = false;
  new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => {
      scheduled = false;
      ensureButton();
      const main = mainPane();
      if (main) harvestSeen(main);
      if (msgConvo?.chat && msgConvo.chat !== chatTitle()) closeMsgPop();
    }, 800);
  }).observe(document.body, { childList: true, subtree: true });
  ensureButton();
})();
