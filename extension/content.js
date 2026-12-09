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

  // Oldest timestamp among the rows currently rendered, or null.
  function oldestRenderedTs(main) {
    const metas = messageRows(main)
      .map((r) => parsePrePlain(r.querySelector("[data-pre-plain-text]")?.getAttribute("data-pre-plain-text")))
      .filter(Boolean);
    if (!metas.length) return null;
    const parse = makeDateParser(metas.map((m) => m.date));
    return parse(metas[0].date, metas[0].clock);
  }

  // Scroll up until a message older than `since` is rendered, or the chat
  // start is reached (nothing new loads for a while).
  async function loadBackTo(main, since, onProgress) {
    let stale = 0;
    let lastFirst = null;
    for (let i = 0; i < 300 && stale < 6; i++) {
      const rows = messageRows(main);
      if (rows.length >= MAX_MESSAGES) break;
      const oldest = oldestRenderedTs(main);
      if (oldest != null && oldest < since) break;
      const first = rows[0]?.getAttribute("data-id");
      stale = first === lastFirst ? stale + 1 : 0;
      lastFirst = first;
      const scroller = scrollContainerOf(rows[rows.length - 1]);
      if (!scroller) break;
      scroller.scrollTop = 0;
      onProgress?.(rows.length);
      await sleep(700);
    }
  }

  // Collect messages, scrolling down so lazily rendered rows are loaded.
  // Keyed by data-id to survive virtualization.
  //   { since: ms }  messages at or after that time
  //   {}             messages below the unread divider, else the last N
  async function collectMessages({ since, onProgress } = {}) {
    const main = mainPane();
    if (!main) throw new Error("Open a chat first.");

    const divider = since == null ? findUnreadDivider(main) : null;
    const target = since != null ? MAX_MESSAGES : divider ? divider.count : fallbackCount;
    const collected = new Map();
    const names = new Map(); // phone digits -> { pushName, label }
    let lastAuthor = "";
    let lastDate = "";
    let lastTime = "";

    if (since != null) await loadBackTo(main, since, onProgress);

    const harvest = () => {
      const div = divider && document.contains(divider.el) ? divider.el : null;
      for (const row of messageRows(main)) {
        if (div && !(div.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING)) continue;
        const msg = parseRow(row, lastAuthor);
        if (!msg) continue;
        // Captionless media has no header: inherit the previous message's.
        if (!msg.date) { msg.date = lastDate; msg.time = msg.time || lastTime; }
        lastAuthor = msg.author;
        lastDate = msg.date;
        lastTime = msg.time;
        if (msg.pushName || msg.label) {
          const prev = names.get(digitsOf(msg.author)) || {};
          names.set(digitsOf(msg.author), {
            pushName: prev.pushName || msg.pushName,
            label: prev.label || msg.label,
          });
        }
        if (!collected.has(msg.id)) collected.set(msg.id, msg);
      }
    };

    harvest();
    const rows = messageRows(main);
    const scroller = scrollContainerOf(rows[rows.length - 1]);
    if (scroller) {
      if (since != null) {
        scroller.scrollTop = 0;
        await sleep(300);
        harvest();
      }
      for (let i = 0; i < 400; i++) {
        const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 4;
        if (atBottom) break;
        scroller.scrollTop += scroller.clientHeight * 0.9;
        await sleep(since != null ? 200 : 350);
        harvest();
      }
    }

    let messages = [...collected.values()];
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

  function inlineMarkdown(s) {
    return s
      .replace(REFS_RE, (m) =>
        m.match(/\d+/g)
          .map((n) => ` <button type="button" class="was-ref" data-ref="${n}" title="Go to message">↗</button>`)
          .join("")
      )
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*(.+?)\*\*/g, "<b>$1</b>")
      .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, "$1<i>$2</i>")
      .replace(/(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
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
  let convo = null; // { chat, messages, refIds, history: [{ role, content }] }

  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <div class="was-head">
        <img class="was-logo" alt="">
        <span class="was-title"></span>
        <button type="button" class="was-copy" title="Copy">Copy</button>
        <button type="button" class="was-close" title="Close">✕</button>
      </div>
      <div class="was-meta"></div>
      <div class="was-body">
        <div class="was-summary"></div>
        <div class="was-thread"></div>
      </div>
      <form class="was-ask" hidden>
        <textarea rows="1" placeholder="Ask about these messages…"></textarea>
        <button type="submit" title="Send">➤</button>
      </form>`;
    panel.querySelector(".was-logo").src = api.runtime.getURL("icons/icon-32.png");
    panel.querySelector(".was-close").onclick = () => {
      panel.remove();
      convo = null;
    };
    panel.querySelector(".was-body").addEventListener("click", (e) => {
      const b = e.target.closest(".was-ref");
      if (b) goToMessage(Number(b.dataset.ref));
    });
    panel.querySelector(".was-copy").onclick = () => navigator.clipboard.writeText(copyText());

    const form = panel.querySelector(".was-ask");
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
      if (!q || busy || !convo) return;
      input.value = "";
      grow();
      onAsk(q);
    });
    // WhatsApp moves typing into its own composer: keep our keys to ourselves.
    for (const type of ["keydown", "keypress", "keyup", "paste"]) {
      panel.addEventListener(type, (e) => e.stopPropagation());
    }
    document.body.appendChild(panel);
    return panel;
  }

  function copyText() {
    if (!convo) return document.querySelector(`#${PANEL_ID} .was-summary`)?.innerText || "";
    return convo.history
      .map((t, i) => (i === 0 ? stripRefs(t.content) : `${t.role === "user" ? "Q" : "A"}: ${stripRefs(t.content)}`))
      .join("\n\n");
  }

  // Header and status. body/html replace the summary area.
  function showPanel({ title, body, html, meta, error, keepThread }) {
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
  function keepScrolledDown() {
    const body = document.querySelector(`#${PANEL_ID} .was-body`);
    if (body && body.scrollHeight - body.scrollTop - body.clientHeight < 80) {
      body.scrollTop = body.scrollHeight;
    }
  }

  function addTurn(role, { md, text, error, pending }) {
    const thread = document.querySelector(`#${PANEL_ID} .was-thread`);
    if (!thread) return null;
    const el = document.createElement("div");
    el.className = `was-turn was-${role}`;
    setTurn(el, { md, text, error, pending });
    thread.appendChild(el);
    el.scrollIntoView({ block: "end", behavior: "smooth" });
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

  async function goToMessage(ref) {
    const id = convo?.refIds[ref - 1];
    if (!id) return;
    if (chatTitle() !== convo.chat) return flashMeta(`Open "${convo.chat}" first.`);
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
  // onText(fullTextSoFar) runs as text arrives, at most once per frame.
  function streamRequest(msg, onText) {
    return new Promise((resolve) => {
      const port = api.runtime.connect({ name: "stream" });
      let text = "";
      let frame = 0;
      let settled = false;
      const flush = () => {
        frame = 0;
        onText(text);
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

  // since: ms timestamp for "from date" mode; omitted for unread / last N.
  async function onSummarize(since) {
    if (busy) return;
    setBusy(true);
    convo = null;
    document.getElementById(POP_ID)?.remove();
    try {
      showPanel({
        title: "Summarizing…",
        body: since != null ? `Loading messages since ${fmtDate(since)}…` : "Collecting messages…",
      });
      const { messages, unread, chat } = await collectMessages({
        since,
        onProgress: (n) =>
          showPanel({ title: "Summarizing…", body: `Loading older messages… (${n} loaded)` }),
      });
      if (!messages.length) throw new Error("No messages found to summarize.");
      showPanel({ title: "Summarizing…", body: `Sending ${messages.length} messages to the model…` });

      const payload = messages.map(({ id, ...m }) => m);
      const refIds = messages.map((m) => m.id);
      const title = chat ? `Summary: ${chat}` : "Summary";
      // Refs work while streaming, so set the conversation up front.
      convo = { chat, messages: payload, refIds, history: [] };
      const res = await streamRequest({ type: "summarize", chat, messages: payload }, (text) =>
        showPanel({ title, html: renderMarkdown(text), meta: "Writing…" })
      );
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
      convo = null;
      showPanel({ title: "Summary failed", body: String(e.message || e), error: true });
    } finally {
      setBusy(false);
    }
  }

  async function onAsk(question) {
    const c = convo;
    setBusy(true);
    addTurn("user", { text: question });
    const answerEl = addTurn("assistant", { text: "Thinking…", pending: true });
    try {
      const res = await streamRequest(
        { type: "ask", chat: c.chat, messages: c.messages, history: c.history, question },
        (text) => {
          if (!answerEl) return;
          setTurn(answerEl, text ? { md: text } : { text: "Thinking…", pending: true });
          keepScrolledDown();
        }
      );
      if (!res?.ok) throw new Error(res?.error || "Unknown error");
      c.history.push({ role: "user", content: question }, { role: "assistant", content: res.text });
      if (answerEl) setTurn(answerEl, { md: res.text });
    } catch (e) {
      if (answerEl) setTurn(answerEl, { text: String(e.message || e), error: true });
    } finally {
      setBusy(false);
      document.querySelector(`#${PANEL_ID} .was-ask textarea`)?.focus();
    }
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
      <button type="button" class="was-go">Summarize</button>`;
    const input = pop.querySelector("input");
    input.value = toLocalInput(startOfDay(0));
    input.max = toLocalInput(new Date());
    pop.querySelectorAll("[data-days]").forEach((b) => {
      b.onclick = () => (input.value = toLocalInput(startOfDay(Number(b.dataset.days))));
    });
    pop.querySelector(".was-go").onclick = () => {
      const ms = new Date(input.value).getTime();
      if (!isNaN(ms)) onSummarize(ms);
    };
    // Keep WhatsApp's global key handlers from stealing typing.
    pop.addEventListener("keydown", (e) => e.stopPropagation());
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
        <button type="button" class="was-main"></button>
        <button type="button" class="was-date" title="Summarize from a date">📅</button>`;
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
    }, 800);
  }).observe(document.body, { childList: true, subtree: true });
  ensureButton();
})();
