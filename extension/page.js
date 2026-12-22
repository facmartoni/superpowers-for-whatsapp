// Runs in WhatsApp Web's own JavaScript world (see "world": "MAIN" in the
// manifest), the only place where its message store and media downloader are
// reachable. content.js asks for the last messages of the open chat with
// window.postMessage; this script answers with their text and media Blobs.
// It only reads: it never sends, marks as read or changes anything.
(() => {
  "use strict";

  const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
  const DOWNLOAD_MS = 90000;
  const REUPLOAD_MS = 20000; // expired media: the phone has to upload it again
  const MEDIA_TYPES = {
    image: "image", video: "video", gif: "video", ptv: "video note",
    ptt: "voice note", audio: "audio", document: "document", sticker: "sticker",
    interactive: "image", // business messages: the media in their header
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const load = (name) => window.require(name);

  function contactName(wid, notifyName) {
    const { Contact } = load("WAWebCollections");
    const c = wid && Contact.get(wid);
    if (c?.name || c?.verifiedName) return c.name || c.verifiedName;
    const push = c?.pushname || notifyName;
    if (push) return `~${push}`;
    return wid?.user ? `…${wid.user.slice(-4)}` : "?";
  }

  const authorOf = (m) => (m.id.fromMe ? "Me" : contactName(m.author || m.from, m.notifyName));

  // Mentions are stored as "@<number>": show the name instead.
  function withMentions(m, text) {
    for (const wid of m.mentionedJidList || []) {
      if (wid?.user) text = text.replaceAll(`@${wid.user}`, `@${contactName(wid)}`);
    }
    return text;
  }

  // For media, body holds a base64 thumbnail, so it is never used as text.
  // Returns null for calls, system notices, deleted messages and the like.
  function textOf(m) {
    if (m.type === "chat") return m.body || "";
    if (MEDIA_TYPES[m.type]) {
      const caption = m.caption && m.caption !== m.filename ? m.caption : "";
      return [m.title, caption, m.footer].filter(Boolean).join("\n");
    }
    if (m.type === "location") {
      return `[location: ${[m.loc, `${m.lat}, ${m.lng}`].filter(Boolean).join(" · ")}]`;
    }
    if (m.type === "vcard") return `[contact: ${m.vcardFormattedName || ""}]\n${m.body || ""}`.trim();
    if (m.type === "multi_vcard") {
      return `[contacts: ${(m.vcardList || []).map((v) => v.displayName).filter(Boolean).join(", ")}]`;
    }
    if (m.type === "poll_creation") {
      return `[poll: ${m.pollName}]\n${(m.pollOptions || []).map((o) => `- ${o.name}`).join("\n")}`;
    }
    if (m.type === "event_creation") return `[event: ${[m.eventName, m.eventDescription].filter(Boolean).join(" · ")}]`;
    if (m.type === "list") return [m.title, m.description].filter(Boolean).join("\n") || null;
    return null;
  }

  function quoteOf(m) {
    const q = m.quotedMsg;
    if (!q) return null;
    const text = (q.type === "chat" ? q.body : q.caption) || `[${MEDIA_TYPES[q.type] || q.type}]`;
    const me = load("WAWebUserPrefsMeUser");
    const user = m.quotedParticipant?.user;
    const mine = user && [me.getMaybeMePnUser?.(), me.getMaybeMeLidUser?.()].some((w) => w?.user === user);
    return { author: mine ? "Me" : contactName(m.quotedParticipant), text: text.slice(0, 200) };
  }

  // The last count messages as the user sees them: an album is one message,
  // whatever its number of photos. An HD upload repeats its normal-quality
  // parent, so it is left out.
  function lastMessages(chat, count) {
    const picked = [];
    const units = new Set();
    const all = chat.msgs.getModelsArray();
    for (let i = all.length - 1; i >= 0; i--) {
      const m = all[i];
      if (/^HD_/.test(m.associationType || "") || textOf(m) == null) continue;
      const album = m.associationType === "MEDIA_ALBUM" && m.parentMsgKey?.id;
      const unit = album || m.id.id;
      if (!units.has(unit) && units.size >= count) break;
      units.add(unit);
      picked.unshift(m);
    }
    return { picked, units: units.size };
  }

  async function download(m) {
    const started = Date.now();
    const stage = () => String(m.mediaData?.mediaStage || "");
    // Always ask, even at stage RESOLVED: the cached blob may be gone.
    let failed = false;
    m.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: true })
      .catch(() => (failed = true));
    while (Date.now() - started < DOWNLOAD_MS) {
      const blob =
        load("WAWebMediaInMemoryBlobCache").InMemoryMediaBlobCache.get(m.mediaObject?.filehash) ||
        m.mediaObject?.mediaBlob?.forceToBlob?.();
      if (blob) return blob;
      if (failed || stage().includes("ERROR")) return null;
      if (stage() === "REUPLOADING" && Date.now() - started > REUPLOAD_MS) return null;
      await sleep(150);
    }
    return null;
  }

  async function exportMessages(count, onProgress) {
    const { Chat } = load("WAWebCollections");
    const chat = Chat.getActive();
    if (!chat) throw new Error("Open a chat first.");
    for (let i = 0; i < 10; i++) {
      if (lastMessages(chat, count).units >= count || chat.msgs.msgLoadState?.noEarlierMsgs) break;
      const before = chat.msgs.length;
      await load("WAWebChatLoadMessages").loadEarlierMsgs({ chat });
      if (chat.msgs.length === before) break;
    }
    const { picked, units } = lastMessages(chat, count);

    let total = 0;
    let done = 0;
    const withFile = picked.filter((m) => MEDIA_TYPES[m.type] && (m.directPath || m.mediaObject?.filehash));
    const messages = await Promise.all(
      picked.map(async (m) => {
        const out = { t: m.t, author: authorOf(m), text: withMentions(m, textOf(m)), quote: quoteOf(m) };
        if (m.type === "interactive" && !withFile.includes(m)) return out;
        if (!MEDIA_TYPES[m.type]) return out;
        out.media = { kind: MEDIA_TYPES[m.type], mime: m.mimetype || "", name: m.filename || "" };
        if (m.isViewOnce) out.media.missing = "view once, not copied";
        else if (total + (m.size || 0) > MAX_TOTAL_BYTES) out.media.missing = "too large, not copied";
        else {
          total += m.size || 0;
          out.media.blob = await download(m).catch(() => null);
          if (!out.media.blob) out.media.missing = "could not be downloaded";
        }
        onProgress(++done, withFile.length);
        return out;
      })
    );
    return { chat: chat.formattedTitle || "", count: units, messages };
  }

  window.addEventListener("message", async (e) => {
    if (e.source !== window || e.data?.source !== "was-content" || e.data.type !== "export") return;
    const { id, count } = e.data;
    const reply = (m) => window.postMessage({ source: "was-page", id, ...m }, location.origin);
    reply({ type: "started" });
    try {
      const result = await exportMessages(count, (done, total) => reply({ type: "progress", done, total }));
      reply({ type: "done", ok: true, ...result });
    } catch (err) {
      reply({ type: "done", ok: false, error: String(err?.message || err) });
    }
  });
})();
