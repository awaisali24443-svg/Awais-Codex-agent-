// WAIS Studio — API client, login/net-error screens, toast, busy-locked actions.
import { $, state, setState } from "./state.js";
import { load } from "./load.js";

// Step 1 login (2026-12-30): server refuses every data request without
// a session cookie. The key itself is NEVER stored in the browser —
// it is sent once to /api/auth/login, the server sets an HttpOnly
// cookie. Any stale saved key from before is forgotten.
try { localStorage.removeItem("beastAccessKey"); } catch {}
// 401 = login screen; 429 = rate limit; anything else (offline, 5xx,
// bad JSON) is a connection/server problem shown honestly.
function classifyApiError(status) { return status === 401 ? "auth" : status === 429 ? "rate" : "net"; }
const API_TIMEOUT_MS = 65000;
globalThis.__stateEtag = null; // /api/state poll ETag: unchanged board = 304, no body
async function api(path, opts = {}) {
  let r;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  try {
    r = await fetch(path, { ...opts, signal: ctrl.signal, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
  } catch (err) {
    if (err && err.name === "AbortError") {
      // Honest timeout: the server may still be running the task. The busy
      // lock is released by withBusy; the card/poll shows the real status.
      const e = new Error("Timed out after 65s — the server did not reply. Your submission card stays below with the reason and a Retry button; retrying finds the same task instead of duplicating it.");
      e.status = 0; e.code = "timeout"; throw e;
    }
    const e = new Error("Network error — could not reach the server."); e.status = 0; throw e;
  } finally { clearTimeout(timer); }
  if (r.status === 304) return { __notModified: true };
  if (path.startsWith("/api/state")) globalThis.__stateEtag = r.headers.get("etag") || globalThis.__stateEtag;
  const j = await r.json().catch(() => ({}));
  const requestId = j.requestId || r.headers.get("x-request-id") || null;
  if (!r.ok) {
    const e = new Error(j.error || `Server error (${r.status})`);
    e.status = r.status; e.requestId = requestId; e.code = j.code || null; e.missing = j.missing || null; e.nextRetryAt = j.nextRetryAt || null;
    throw e;
  }
  return j;
}
function showNetError(msg) {
  $("#skeleton")?.classList.add("hidden");
  if (!state) { $("#app").classList.add("hidden"); $("#mobileNav")?.classList.add("hidden"); }
  const box = $("#netError"); if (box) { box.classList.remove("hidden"); if (msg) $("#netErrorMsg").textContent = msg; }
}
function showLogin(msg) {
  setState(null); globalThis.__stateEtag = null;
  $("#skeleton")?.classList.add("hidden");
  $("#netError")?.classList.add("hidden");
  $("#app")?.classList.add("hidden"); $("#mobileNav")?.classList.add("hidden");
  $("#logoutBtn")?.classList.add("hidden");
  $("#login")?.classList.remove("hidden");
  const err = $("#loginError");
  if (err) { err.textContent = msg || ""; err.classList.toggle("hidden", !msg); }
  $("#accessKey")?.focus();
}
function hideLogin() {
  $("#login")?.classList.add("hidden");
  $("#logoutBtn")?.classList.remove("hidden");
}
let toastTimer = null;
function toast(msg, isErr = false) {
  const t = $("#toast"); t.textContent = msg; t.setAttribute("role", isErr ? "alert" : "status"); t.className = "toast" + (isErr ? " err-toast" : "");
  document.body?.classList.add("toast-open"); // Latest pill yields, never stacks under toast
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.classList.add("hidden"); document.body?.classList.remove("toast-open"); }, isErr ? 12000 : 6000);
}
// Every user action goes through act(): errors are shown, never silent,
// and the clicked control is locked while in flight (double-submit guard).
// withBusy: double-tap guard — second tap while in flight is ignored,
// control disabled until done.
async function withBusy(el, fn) {
  if (el && el.dataset.busy) return null;
  const buttons = el ? (el.tagName === "FORM" ? [...el.querySelectorAll("button")] : [el]) : [];
  if (el) el.dataset.busy = "1";
  buttons.forEach((b) => b.disabled = true);
  try { return await fn(); }
  finally { if (el) delete el.dataset.busy; buttons.forEach((b) => b.disabled = false); }
}
async function act(fn, okMsg, el) {
  const target = el || window.event?.currentTarget || window.event?.target?.closest?.("button,form");
  const lockable = target && (target.tagName === "BUTTON" || target.tagName === "FORM") ? target : null;
  return withBusy(lockable, async () => {
    try { const r = await fn(); if (okMsg) toast(typeof okMsg === "function" ? okMsg(r) : okMsg); return r; }
    catch (e) {
      const kind = classifyApiError(e.status);
      if (kind === "auth") { showLogin("Session khatam — dobara login karo."); return null; }
      if (kind === "net" && !state) showNetError(e.message);
      toast(e.message + (e.requestId ? ` (request ${e.requestId})` : ""), true); return null;
    }
  });
}
const netRetryBtn = $("#netRetryBtn");
if (netRetryBtn) netRetryBtn.onclick = () => withBusy(netRetryBtn, async () => {
  try { await load(); toast("Connection is back."); }
  catch (e) { if (classifyApiError(e.status) === "auth") showLogin(); else showNetError(e.message); }
});
const loginForm = $("#loginForm");
if (loginForm) loginForm.onsubmit = (e) => {
  e.preventDefault();
  const key = $("#accessKey")?.value || "";
  withBusy($("#loginBtn"), async () => {
    try {
      await api("/api/auth/login", { method: "POST", body: JSON.stringify({ key }) });
      if ($("#accessKey")) $("#accessKey").value = ""; // never keep the key in the page
      await load();
      toast("Login ho gaya. Welcome back, Awais.");
    } catch (err) { showLogin(err.message); }
  });
};
const logoutBtn = $("#logoutBtn");
if (logoutBtn) logoutBtn.onclick = () => withBusy(logoutBtn, async () => {
  try { await api("/api/auth/logout", { method: "POST", body: "{}" }); } catch {}
  showLogin("Logout ho gaya.");
});

export { act, api, classifyApiError, hideLogin, showLogin, showNetError, toast, withBusy };
