const api = globalThis.browser ?? globalThis.chrome;
const DEFAULTS = {
  provider: "auto",
  claudeModel: "sonnet",
  geminiKey: "",
  geminiModel: "gemini-2.5-flash",
  language: "the same language the messages are written in",
  fallbackCount: 50,
  webSearch: true,
};
const CHECKS = ["webSearch"];
const $ = (id) => document.getElementById(id);

api.storage.local.get(DEFAULTS).then((s) => {
  for (const k of Object.keys(DEFAULTS)) {
    if (CHECKS.includes(k)) $(k).checked = s[k] !== false;
    else $(k).value = s[k];
  }
});

$("save").onclick = async () => {
  const data = {};
  for (const k of Object.keys(DEFAULTS)) {
    data[k] = CHECKS.includes(k) ? $(k).checked : $(k).value.trim();
  }
  data.fallbackCount = Math.max(5, Math.min(1000, Number(data.fallbackCount) || 50));
  data.geminiModel ||= DEFAULTS.geminiModel;
  data.language ||= DEFAULTS.language;
  await api.storage.local.set(data);
  $("status").textContent = "Saved.";
  setTimeout(() => ($("status").textContent = ""), 1500);
};

$("test").onclick = async () => {
  const el = $("native");
  el.className = "";
  el.textContent = "Checking…";
  const res = await api.runtime.sendMessage({ type: "ping-native" });
  if (res?.ok) {
    el.textContent = `OK: ${res.version || "claude found"}`;
  } else {
    el.className = "err";
    el.textContent = res?.error || "Not reachable. Run native-host/install.sh.";
  }
};
