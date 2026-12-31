// Awais Codex — API client, login/net-error screens, toast, busy-locked actions.
import { $, state, setState, beginLogout, markLoggedIn } from "./state.js";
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
// The timeout covers the WHOLE exchange — headers AND body read (H5):
// the timer is cleared only after r.json() settles, so a response that
// sends headers then stalls its body still aborts instead of hanging
// the busy lock forever. A caller-supplied opts.signal is composed
// with the timeout (either aborts the fetch), never overwritten;
// opts.timeoutMs overrides the budget (tests / known-slow calls) and
// is not forwarded to fetch.
async function api(path, opts = {}) {
  const { signal: callerSignal, timeoutMs, ...fetchOpts } = opts;
  const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : API_TIMEOUT_MS;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, budget);
  const onCallerAbort = () => ctrl.abort(callerSignal.reason);
  if (callerSignal) {
    if (callerSignal.aborted) ctrl.abort(callerSignal.reason);
    else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const abortError = () => {
    if (timedOut) {
      // Honest timeout: the server may still be running the task. The busy
      // lock is released by withBusy; the card/poll shows the real status.
      const e = new Error(`Timed out after ${Math.round(budget / 1000)}s — the server did not reply. Your submission card stays below with the reason and a Retry button; retrying finds the same task instead of duplicating it.`);
      e.status = 0; e.code = "timeout"; return e;
    }
    const e = new Error("Request cancelled."); e.name = "AbortError"; e.status = 0; e.code = "aborted"; return e;
  };
  try {
    const r = await fetch(path, { ...fetchOpts, signal: ctrl.signal, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
    if (r.status === 304) return { __notModified: true };
    if (path.startsWith("/api/state")) globalThis.__stateEtag = r.headers.get("etag") || globalThis.__stateEtag;
    let j;
    try { j = await r.json(); }
    catch (err) {
      // An abort mid-body is a timeout/cancel, not "empty JSON": never
      // swallow it into a fake success. Genuinely invalid/empty JSON
      // keeps the old {} fallback (error shape built from status).
      if (ctrl.signal.aborted || err?.name === "AbortError") throw abortError();
      j = {};
    }
    const requestId = j.requestId || r.headers.get("x-request-id") || null;
    if (!r.ok) {
      const e = new Error(j.error || `Server error (${r.status})`);
      e.status = r.status; e.requestId = requestId; e.code = j.code || null; e.missing = j.missing || null; e.nextRetryAt = j.nextRetryAt || null;
      throw e;
    }
    return j;
  } catch (err) {
    if (err && (err.code === "timeout" || err.code === "aborted")) throw err;
    if (ctrl.signal.aborted || err?.name === "AbortError") throw abortError();
    if (err && typeof err.status === "number" && err.status > 0) throw err; // HTTP error built above
    const e = new Error("Network error — could not reach the server."); e.status = 0; throw e;
  } finally {
    clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener?.("abort", onCallerAbort);
  }
}
function showNetError(msg) {
  $("#skeleton")?.classList.add("hidden");
  if (!state) { $("#app").classList.add("hidden"); $("#mobileNav")?.classList.add("hidden"); }
  const box = $("#netError"); if (box) { box.classList.remove("hidden"); if (msg) $("#netErrorMsg").textContent = msg; }
}
// Logout/expiry teardown: drop every trace of the authenticated session
// from the page — board/projects/agent-key DOM, open modals/palette,
// typed secrets and drafts — so nothing sensitive sits behind (or over)
// the login screen for the next user of this browser. Modules holding
// in-memory copies (composer submissions, preview, render signature)
// clear themselves on the wais:logout event dispatched by showLogin.
function clearAuthenticatedUi() {
  const byId = (id) => document.getElementById(id);
  for (const id of ["board", "projects", "agentKeys", "paletteList", "previewText",
    "previewDeployBox", "previewVersion", "repoOut", "projectOut"]) {
    const el = byId(id); if (el) el.innerHTML = "";
  }
  for (const id of ["previewTitle", "previewReason", "repoTitle", "repoMeta",
    "projectOutTitle", "projectOutSummary", "globalKeyState", "whatsappState",
    "missionsNote", "staleNote", "dictateState", "voiceState", "voiceUrduWarn", "toast"]) {
    const el = byId(id); if (el) el.textContent = "";
  }
  for (const id of ["accessKey", "globalKeyInput", "whatsappKeyInput", "missionObjective",
    "missionTitle", "boardFilter", "paletteInput", "clientName", "clientBusiness",
    "projectName", "projectFeatures", "repoPath", "repoFind", "repoReplace"]) {
    const el = byId(id); if (el) el.value = "";
  }
  const draftCount = byId("draftCount"); if (draftCount) draftCount.textContent = "0 / 4000";
  const badge = byId("keyBadge"); if (badge) { badge.textContent = "Logged out"; badge.className = "badge"; }
  for (const id of ["palette", "previewModal", "repoPanel", "projectOutWrap", "toast"]) {
    const el = byId(id); if (el) { el.classList.add("hidden"); el.classList.remove("open"); }
  }
  byId("paletteBtn")?.setAttribute("aria-expanded", "false");
  byId("latestBtn")?.classList.remove("show");
  const voiceRow = byId("voiceConfirmRow"); if (voiceRow) voiceRow.hidden = true;
  const frame = byId("previewFrame");
  if (frame) { frame.removeAttribute("srcdoc"); frame.removeAttribute("src"); }
  document.querySelectorAll("[data-intake]").forEach((box) => { box.checked = false; });
  const intakeBadge = document.querySelector("#intakePanel .badge");
  if (intakeBadge) intakeBadge.textContent = `0/${document.querySelectorAll("[data-intake]").length} ready`;
  document.body?.classList.remove("toast-open");
  if (document.body) document.body.style.overflow = "";
}
function showLogin(msg) {
  beginLogout(); // generation bump + latch + local drafts/submissions cleared
  setState(null); globalThis.__stateEtag = null;
  clearAuthenticatedUi();
  try { document.dispatchEvent(new CustomEvent("wais:logout")); } catch {}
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
  // Snapshot prior state: finally must restore, not blanket-enable —
  // a control disabled for a reason (e.g. summary-only Restore) must
  // not become clickable just because an action ran through it (M6).
  const prior = buttons.map((b) => b.disabled);
  buttons.forEach((b) => { b.disabled = true; b.setAttribute?.("aria-busy", "true"); });
  try { return await fn(); }
  finally {
    if (el) delete el.dataset.busy;
    buttons.forEach((b, i) => { b.disabled = prior[i]; b.removeAttribute?.("aria-busy"); });
  }
}
// Scope-level in-flight guard (H13): withBusy locks ONE element, but
// the same logical action can be reachable from several (modal
// Publish + artifact-row Publish, re-rendered Restore buttons, Edit
// after changing the prompt, two variant buttons). submitOnce admits
// one run per scope at a time; a concurrent second call is a silent
// no-op (returns null), never a second request. Pair with a pending
// idempotency key per logical action (reused until success, so a
// retry after timeout/failure dedupes server-side): actionKey below
// is THE single pending-key store — every caller (publish, preview
// deploy, editor, regen, push) imports it from here; do not add
// per-module pending-key maps.
const inFlightScopes = new Set();
async function submitOnce(scope, fn) {
  if (inFlightScopes.has(scope)) return null;
  inFlightScopes.add(scope);
  try { return await fn(); }
  finally { inFlightScopes.delete(scope); }
}
const pendingActionKeys = new Map();
function actionKey(scope) {
  if (!pendingActionKeys.has(scope))
    pendingActionKeys.set(scope, `${scope}:${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  return pendingActionKeys.get(scope);
}
const clearActionKey = (scope) => pendingActionKeys.delete(scope);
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
  try { await load(); if (state) toast("Connection is back."); }
  catch (e) { if (classifyApiError(e.status) === "auth") showLogin(); else showNetError(e.message); }
});
const loginForm = $("#loginForm");
if (loginForm) {
  const loginBtn = $("#loginBtn");
  if (loginBtn) loginBtn.disabled = false; // submit stays disabled in markup until JS wires it (no native form leak)
  loginForm.onsubmit = (e) => {
    e.preventDefault();
    const key = ($("#accessKey")?.value || "").trim();
    if (!key) { showLogin("Access key daalo."); return; }
    withBusy(loginBtn, async () => {
      try {
        await api("/api/auth/login", { method: "POST", body: JSON.stringify({ key }) });
      } catch (err) { showLogin(err.message); return; }
      if ($("#accessKey")) $("#accessKey").value = ""; // never keep the key in the page
      markLoggedIn(); // only a successful login clears the logout latch
      try {
        await load();
        if (state) toast("Login ho gaya. Welcome back, Awais.");
      } catch (err) {
        // Login worked but state load failed: keep the session, show the
        // connection problem with its Retry instead of a fake logout.
        if (classifyApiError(err.status) === "auth") showLogin(err.message);
        else showNetError(err.message);
      }
    });
  };
}
const logoutBtn = $("#logoutBtn");
if (logoutBtn) logoutBtn.onclick = () => withBusy(logoutBtn, async () => {
  // Teardown FIRST: in-flight loads are generation-dropped and local
  // data is gone even if the logout POST hangs or fails.
  showLogin("Logout ho gaya.");
  try { await api("/api/auth/logout", { method: "POST", body: "{}" }); }
  catch {
    showLogin("Logged out on this device, but the server did not confirm — close this browser tab to be safe.");
  }
});

export { act, actionKey, api, classifyApiError, clearActionKey, hideLogin, showLogin, showNetError, submitOnce, toast, withBusy };
