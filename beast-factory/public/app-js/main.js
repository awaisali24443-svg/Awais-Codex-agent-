// Awais Codex — entry point: loads every app-js module (each wires its own
// controls), then boots the first state load + poll loop.
//
// Error boundary (bugfix5-14): modules load via dynamic import, one by
// one, so a single module throwing at evaluation cannot leave the page
// on a permanent skeleton with login dead too. Non-critical failures
// are reported and boot continues with the modules that loaded; if the
// modules needed to load state (api/load) are unavailable, the skeleton
// is replaced by an error card with a Retry (reload) button.
// Pre-paint theme (CSP script-src 'self' forbids an inline head
// script): apply the saved theme before any module loads so a dark
// user does not get a light flash while modules evaluate.
try {
  const t = localStorage.getItem("waisTheme");
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  const dark = t === "dark"
    || (t !== "light" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", dark ? "#0A0F1A" : "#FFFFFF");
} catch {}

const MODULES = [
  "./state.js", "./nav.js", "./api.js", "./missions.js", "./poll.js",
  "./composer.js", "./intake.js", "./load.js", "./settings.js",
  "./preview.js", "./render.js", "./voice.js", "./projects.js", "./chrome.js",
];

function showBootError(failures) {
  const sk = document.querySelector("#skeleton");
  if (!sk) return;
  sk.setAttribute("aria-busy", "false");
  sk.innerHTML = "";
  const card = document.createElement("section");
  card.className = "card state-card";
  card.setAttribute("role", "alert");
  const h = document.createElement("h1");
  h.textContent = "Awais Codex could not start";
  const p = document.createElement("p");
  p.className = "muted";
  p.textContent = "Part of the app failed to load"
    + (failures.length ? ` (${failures.join(", ")})` : "")
    + ". Check your connection, then retry. Your saved tasks and drafts are not affected.";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "primary";
  btn.textContent = "Retry";
  btn.addEventListener("click", () => location.reload());
  card.append(h, p, btn);
  sk.append(card);
  btn.focus();
}

const loaded = {};
const failures = [];
for (const path of MODULES) {
  try { loaded[path] = await import(path); }
  catch (e) {
    failures.push(path.replace("./", "").replace(".js", ""));
    console.error(`[boot] module failed: ${path}`, e);
  }
}

const api = loaded["./api.js"];
const loadMod = loaded["./load.js"];
const poll = loaded["./poll.js"];
if (!api || !loadMod) {
  showBootError(failures);
} else {
  if (failures.length) {
    // Degraded, not dead: say so once, keep the working app usable.
    try { api.toast(`Some features failed to load (${failures.join(", ")}). Reload to retry.`, true); } catch {}
  }
  // Boot watchdog: a load that never settles must not strand the
  // skeleton forever — offer Retry instead of an endless spinner.
  const watchdog = setTimeout(() => {
    const sk = document.querySelector("#skeleton");
    const app = document.querySelector("#app");
    const login = document.querySelector("#login");
    if (sk && !sk.classList.contains("hidden")
        && app?.classList.contains("hidden") && login?.classList.contains("hidden")) {
      showBootError(failures);
    }
  }, 30000);
  loadMod.load()
    .catch((e) => {
      if (api.classifyApiError(e.status) === "auth") api.showLogin();
      else if (e.code === "login_not_configured") api.showLogin(e.message);
      else api.showNetError(e.message);
    })
    .finally(() => clearTimeout(watchdog));
  poll?.schedulePoll();
}
