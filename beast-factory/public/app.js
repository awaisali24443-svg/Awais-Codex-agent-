// WAIS Studio clean front (2026-12-28): greeting + one composer + result
// stream, minimal nav (Studio / Projects / Settings). Every task is
// submitted to Main Office; the backend plans and routes it. Legacy
// #/factory/<slug> links land on Studio — there is no specialist picker.
const $ = (s) => document.querySelector(s);
let state = null, current = "main-office";
const DRAFT_KEY = "beastDraft"; // one composer draft, follows the user
function parseFactoryHash(hash) {
  const m = typeof hash === "string" && hash.match(/^#\/factory\/([a-z-]+)$/);
  return m ? m[1] : "main-office";
}
function factoryFromHash() { return parseFactoryHash(location.hash); }
function canonicalizeHash(slug) {
  const want = `#/factory/${slug}`;
  if (location.hash !== want) history.replaceState(null, "", want);
}
function clearSkillSearch() { const el = $("#skillSearch"); if (el) el.value = ""; } // legacy no-op guard
function setCurrentFactory(slug) {
  current = "main-office"; // front is WAIS only; routing is the backend's job
}
function goFactory(slug) {
  setActiveTab("work"); // any legacy specialist link opens Studio
  setCurrentFactory(slug); canonicalizeHash(current); if (state) render();
}
window.addEventListener("hashchange", () => {
  const slug = "main-office"; // legacy #/factory/* -> Studio
  setCurrentFactory(slug);
  canonicalizeHash(slug);
  setActiveTab("work");
  if (state) render();
});
current = "main-office";
canonicalizeHash(current); // initial load: bare "/" -> #/factory/main-office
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
// Provider-retry countdown text for a blocked card (pure; now injectable).
function retryCountdown(nextRetryAt, now = Date.now()) {
  const t = Date.parse(nextRetryAt || "");
  if (!Number.isFinite(t)) return "";
  const at = new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const ms = t - now;
  if (ms <= 0) return `retry time ${at} has passed — you can retry now`;
  const mins = Math.ceil(ms / 60000);
  return mins < 60 ? `next retry ${at} (in ~${mins} min)` : `next retry ${at} (in ~${Math.floor(mins / 60)}h ${mins % 60}m)`;
}
function retryWaitMs(nextRetryAt, now = Date.now()) {
  const t = Date.parse(nextRetryAt || "");
  return Number.isFinite(t) ? Math.max(0, t - now) : 0;
}
// State polling cadence: fast only while something is running/verify.
function pollDelayMs(st) {
  const ms = st?.missions || [];
  return ms.some((m) => m.liveThinking?.live) ? 2000
    : ms.some((m) => m.submission?.state === "planning") ? 3000
    : ms.some((m) => m.status === "running") ? 2500
    : ms.some((m) => m.status === "verify") ? 15000 : 60000;
}
function showNetError(msg) {
  $("#skeleton")?.classList.add("hidden");
  if (!state) { $("#app").classList.add("hidden"); $("#mobileNav")?.classList.add("hidden"); }
  const box = $("#netError"); if (box) { box.classList.remove("hidden"); if (msg) $("#netErrorMsg").textContent = msg; }
}
function showLogin(msg) {
  state = null; globalThis.__stateEtag = null;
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
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add("hidden"), isErr ? 12000 : 6000);
}
// ---- submission cards: NEVER silent (2026-12-28 Noor Coffee fail) ----
// Optimistic pending card the instant Send is tapped; it resolves to the
// real mission card, or stays as a persistent error card (reason +
// Retry + Dismiss), saved in localStorage so poll/reload cannot erase it.
const SUBMISSIONS_KEY = "waisSubmissions";
let localSubmissions = (() => {
  try {
    const rows = JSON.parse(localStorage.getItem(SUBMISSIONS_KEY) || "[]");
    return (Array.isArray(rows) ? rows : []).map((r) => r.state === "pending" && r.missionId
      ? null // server confirmed it: the real card carries the outcome, no duplicate
      : r.state === "pending"
      ? { ...r, state: "error", error: "Submission was interrupted (page closed or connection lost) before the server confirmed. Retry — it finds the same task if it was saved." }
      : r).filter((r) => r && r.id && r.objective);
  } catch { return []; }
})();
function saveSubmissions() {
  try { localStorage.setItem(SUBMISSIONS_KEY, JSON.stringify(localSubmissions.slice(-10))); } catch {}
}
function upsertSubmission(row) {
  const i = localSubmissions.findIndex((r) => r.id === row.id);
  if (i >= 0) localSubmissions[i] = { ...localSubmissions[i], ...row };
  else localSubmissions.push(row);
  saveSubmissions();
  if (state) render();
}
function removeSubmission(id) {
  localSubmissions = localSubmissions.filter((r) => r.id !== id);
  saveSubmissions();
  if (state) render();
}
function submissionCardsHtml() {
  const realIds = new Set((state?.missions || []).map((m) => m.id));
  return localSubmissions.filter((r) => !(r.missionId && realIds.has(r.missionId))).map((r) => r.state === "pending"
    ? `<div class="mission submission-card" data-status="running"><div class="m-title"><strong>${esc(r.title)}</strong> <span class="badge warn">submitting</span></div><div class="objective">${esc(r.objective)}</div><div class="mission-status" role="status">Working… planning and running. This card stays until the real task card replaces it or an error is shown here.</div></div>`
    : `<div class="mission submission-card" data-status="failed"><div class="m-title"><strong>${esc(r.title)}</strong> <span class="badge bad">submission failed</span></div><div class="objective">${esc(r.objective)}</div><div class="err" role="alert">⚠ ${esc(r.error || "Submission failed for an unknown reason.")}</div><div class="acts"><button type="button" class="primary small" data-sub-retry="${esc(r.id)}">↻ Retry</button><button type="button" data-sub-dismiss="${esc(r.id)}">Dismiss</button></div></div>`
  ).join("");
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
// Preserve open <details>/expanded cards across the poll re-render.
// Keyed by stable data-details-key, NOT index: poll re-renders insert
// thinking/timeline <details>, index restore opened the wrong one and
// "Full result" appeared dead (closed itself every poll).
function captureOpen(root) {
  if (!root) return [];
  return [...root.querySelectorAll("details[data-details-key]")].filter((d) => d.open).map((d) => d.dataset.detailsKey);
}
function restoreOpen(root, openKeys) {
  if (!root) return;
  const want = new Set(openKeys || []);
  root.querySelectorAll("details[data-details-key]").forEach((d) => { if (want.has(d.dataset.detailsKey)) d.open = true; });
}
let loadSeq = 0, lastLoadOkAt = 0, renderDeferredForFocus = false;
function setStaleNote(msg) {
  const el = $("#staleNote"); if (!el) return;
  el.textContent = msg || ""; el.classList.toggle("hidden", !msg);
}
async function loadOnce() {
  const seq = ++loadSeq; // sequencing: only the latest load may apply
  let fresh;
  try { fresh = await api("/api/state?light=1", state && globalThis.__stateEtag ? { headers: { "if-none-match": globalThis.__stateEtag } } : {}); }
  catch (e) {
    if (seq === loadSeq && lastLoadOkAt)
      setStaleNote(`⚠ Data may be stale — last updated ${new Date(lastLoadOkAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Retrying automatically.`);
    throw e;
  }
  if (seq !== loadSeq) return; // a newer load already won; drop stale reply
  if (fresh?.__notModified) { lastLoadOkAt = Date.now(); setStaleNote(""); maybeAutoResume(); return; }
  state = fresh; lastLoadOkAt = Date.now();
  setCurrentFactory("main-office");
  canonicalizeHash(current);
  $("#skeleton")?.classList.add("hidden");
  hideLogin();
  $("#netError")?.classList.add("hidden"); $("#app").classList.remove("hidden"); $("#mobileNav")?.classList.remove("hidden");
  if (renderDeferredForFocus) setStaleNote("⚠ New data waiting — finish typing / tap outside the card and it will refresh (nothing you typed is wiped).");
  else setStaleNote("");
  renderIfChanged();
  maybeAutoResume(); // on open, not only after the first 20s poll tick
}
// Load coalescing: poll + wake + action + auto-resume loads used to run
// in parallel (seq dropped the losers, but the fetches/server work and
// mobile data were already spent). One in flight + at most one queued
// rerun; a caller awaiting load() after a mutation still gets a fetch
// that started after the in-flight one, never the pre-mutation reply.
let loadInFlight = null, loadQueued = null;
function load() {
  if (loadInFlight) {
    if (!loadQueued) loadQueued = loadInFlight.catch(() => {}).then(() => { loadQueued = null; return load(); });
    return loadQueued;
  }
  loadInFlight = loadOnce().finally(() => { loadInFlight = null; });
  return loadInFlight;
}
function esc(s) { return String(s && typeof s === "object" ? (s.name || s.summary || s.text || "") : s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
const safeUrl = (u) => /^https:\/\//i.test(String(u || "")) ? esc(u) : "#"; // URL scheme validation: https only
// Long card text is clamped with an explicit Show more/less — never
// silently truncated.
function expandable(text, cls = "") {
  const t = String(text ?? "");
  if (t.length <= 180) return `<div class="${cls}">${esc(t)}</div>`;
  return `<div class="${cls} clamp">${esc(t)}</div><button type="button" class="expand-btn" data-expand aria-expanded="false">Show full text</button>`;
}
function wireExpanders(root = document) {
  root.querySelectorAll("[data-expand]").forEach((b) => b.onclick = () => {
    const box = b.previousElementSibling; const open = box.classList.toggle("expanded");
    b.textContent = open ? "Show less" : "Show full text"; b.setAttribute("aria-expanded", String(open));
  });
}
let activeTab = "work";
let draftFactory = null, lastRenderedFactory = null;
// Hero heading/subtitle/chips follow the open section.
const SECTION_CONTEXT = {
  work: { heading: "What should WAIS Studio do?", tagline: "Write your task — WAIS completes it.", chips: true },
  projects: { heading: "Client projects", tagline: "Track each project from intake to handover.", chips: false },
  setup: { heading: "Settings", tagline: "API keys for WAIS and each agent.", chips: false },
};
function applySectionContext() {
  const ctx = SECTION_CONTEXT[activeTab] || SECTION_CONTEXT.work;
  const h = $("#factoryName"); if (h) h.textContent = ctx.heading;
  const t = $("#heroTagline"); if (t) t.textContent = ctx.tagline;
  const chips = $("#starterRow"); if (chips) chips.classList.toggle("hidden", !ctx.chips);
}
function setActiveTab(tab) {
  saveDraft(); // composer draft survives every navigation
  activeTab = ["work", "projects", "setup"].includes(tab) ? tab : "work";
  document.querySelectorAll("[data-panel]").forEach((el) => el.classList.toggle("hidden", el.dataset.panel !== activeTab));
  document.querySelectorAll("#mobileNav [data-tab]").forEach((b) => {
    b.setAttribute("aria-selected", String(b.dataset.tab === activeTab));
    b.classList.toggle("active", b.dataset.tab === activeTab);
  });
  applySectionContext();
  if (activeTab === "work") restoreDraft(current);
  // render() now builds only the active panel (hidden panels were rebuilt
  // on every 2s thinking poll); switching must paint the newly shown one.
  if (state) render();
}
document.querySelectorAll("#mobileNav [data-tab]").forEach((b) => b.onclick = () => setActiveTab(b.dataset.tab));
const closeDrawer = () => {}; // no drawer on the clean front; legacy calls stay safe
setActiveTab("work");
const statusBadgeClass = (s) => s === "done" ? "ok" : ["blocked", "failed"].includes(s) ? "bad" : s === "verify" ? "warn" : "";
// Run THAT queued mission by id (never just "next in factory"), toast
// names the actual mission that ran.
async function runMissionById(id) {
  const before = state?.missions.find((x) => x.id === id);
  const r = await api("/api/run-next", { method: "POST", body: JSON.stringify({ missionId: id }) });
  await load();
  const title = r.mission?.title || before?.title || "Task";
  const orchState = r.state || r.orchestration?.state || r.mission?.orchestration?.state;
  const finished = r.mission?.status === "verify" || r.mission?.status === "done" || orchState === "done";
  if (r.ok && finished) toast(`Done — the result for “${title}” is below; verify it to close.`);
  else if (r.ok && ["deadline_pause", "steps_in_flight", "already_running", "claim_wait", "gate_repair"].includes(r.reason))
    toast(`“${title}” is still working${r.total ? ` — team ${r.done ?? 0}/${r.total} steps done` : ""}. It resumes automatically; no need to tap again.`);
  else if (r.ok) toast(`“${title}” update: ${r.detail || r.reason || r.mission?.status || "working"} — the card shows the real status.`);
  else if (r.reason === "antigravity_running") toast(`“${title}” is running in the sandbox — the card auto-polls, no extra request is spent.`);
  else if (r.reason === "queue_empty") toast(`“${title}” is no longer in the queue — check the card status.`, true);
  else toast(`“${title}” did not complete: ${r.detail || r.reason}. The card shows the exact reason.`, true);
  if (voiceSettings().autoRead && r.evidence?.summary) speak(r.evidence.summary);
  return r;
}
// Recovery requeue flow: if backoff still running, show the retry time and
// do not requeue; once nextRetryAt has passed, requeue AND run it — the
// user is never left hunting for a Run button that does not exist.
async function requeueAndRun(id, body = {}) {
  const before = state?.missions.find((x) => x.id === id);
  if (before && retryWaitMs(before.nextRetryAt)) {
    toast(`“${before.title}” — ${retryCountdown(before.nextRetryAt)}; retry only after that time.`, true);
    return null;
  }
  const r = await api(`/api/missions/${id}/requeue`, { method: "POST", body: JSON.stringify(body) });
  await load();
  const m = state.missions.find((x) => x.id === id) || r.mission;
  if (m?.nextRetryAt && retryWaitMs(m.nextRetryAt)) {
    toast(`Queued — “${m.title}” ${retryCountdown(m.nextRetryAt)}.`);
    return r;
  }
  toast(`Requeued — running “${m?.title || before?.title || "Task"}” now…`);
  return runMissionById(id);
}
function missionRetryLine(m) {
  if (!["blocked", "failed"].includes(m.status)) return "";
  const count = m.providerRetryCount || 0, cap = m.providerRetryCap || 6;
  if (!count && !m.nextRetryAt && !m.recoveryEligible) return "";
  const wait = retryWaitMs(m.nextRetryAt);
  return `<div class="retry-line">↻ Provider retry ${count}/${cap}${m.nextRetryAt ? ` · ${esc(retryCountdown(m.nextRetryAt))}` : ""}${wait ? ` · waiting: provider retry at ${esc(m.nextRetryAt)}` : ""}</div>`;
}
const leaseExpired = (m) => m.status === "running" && (!m.lease || !(Number(m.lease.expiresAt) >= Date.now())
  || (Number(m.lease.heartbeatAt || m.lease.claimedAt || 0) > 0
    && Number(m.lease.heartbeatAt || m.lease.claimedAt || 0) < Date.now() - 75000));
const missionRunLabel = (m) => `Run #${String(m.id || "").slice(0, 8)} · ${m.createdAt ? new Date(m.createdAt).toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "time unknown"}${m.submission?.attempt ? ` · plan attempt ${m.submission.attempt}/${m.submission.maxAttempts || 2}` : ""}${m.requestCount ? ` · request ${m.requestCount}` : ""}`;
function missionStatusLine(m) {
  const orch = m.orchestration;
  if (orch?.steps?.length && orch.state !== "done") {
    const done = orch.steps.filter((x) => x.status === "done").length;
    const cur = orch.steps.find((x) => x.status === "running") || orch.steps.find((x) => x.status === "pending");
    if (orch.state === "awaiting_approval") return `<div class="mission-status" role="status">⏸ Team ${done}/${orch.steps.length} — waiting for your approval on the card.</div>`;
    if (orch.state === "blocked" || m.status === "blocked") return `<div class="mission-status" role="status">✗ Team blocked at ${done}/${orch.steps.length} steps — reason and Resume are on this card.</div>`;
    return `<div class="mission-status" role="status">◐ Team working — ${done}/${orch.steps.length} steps done${cur ? `, now ${esc(agentName(cur.owner))}: ${esc(cur.title)}` : ""}. Resumes automatically.</div>`;
  }
  const planning = m.submission?.state === "planning" && !m.plan;
  const stalePlanning = planning && Date.now() - Date.parse(m.submission?.at || 0) >= 65000;
  const text = stalePlanning && m.status === "queued" ? `Planning died (over 65s, no plan) — ${(m.submission?.attempt || 0) >= (m.submission?.maxAttempts || 2) ? "deterministic fallback starting automatically" : `fast auto-replan starting automatically (attempt ${(m.submission?.attempt || 0) + 1}/${m.submission?.maxAttempts || 2})`}. No tap needed; never runs unplanned.`
    : planning && m.status === "queued" ? "Planning… Hydrogen is writing the plan. Card is saved; it runs automatically when planning finishes (fast auto-replan after 65s if planning died)."
    : leaseExpired(m) ? "Runner died / lease expired — tap Reclaim & resume. Sandbox builds resume polling; no silent hold."
    : m.status === "running" ? "Running — wait, auto-updates. Run is unavailable until this finishes."
    : m.status === "verify" ? "Finished — waiting for your verify. Verify & close, or send it back for repair."
    : m.status === "queued" && m.nextRetryAt && Date.parse(m.nextRetryAt) > Date.now() ? `Queued — provider backoff until ${new Date(m.nextRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}; fallback rotates automatically, no manual Reclaim.`
    : m.status === "queued" ? "Queued — tap Run to start it."
    : m.status === "done" ? "Done — verified and closed."
    : ["blocked", "failed"].includes(m.status) ? "Blocked — the reason and recovery options are on this card."
    : "";
  return text ? `<div class="mission-status" role="status">${esc(text)}</div>` : "";
}
function missionActs(m) {
  const wait = retryWaitMs(m.nextRetryAt);
  const waitLabel = wait ? `Retry at ${new Date(m.nextRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : null;
  const dis = wait ? ` disabled title="Provider backoff — ${esc(retryCountdown(m.nextRetryAt))}"` : "";
  const rc = m.requestCount || 0;
  const providerish = m.recoveryEligible || wait > 0 || /Gemini API (403|404|429|503)|\b503\b|UNAVAILABLE|overloaded|quota|tier|permission|timed out|timeout|high demand|Antigravity/i.test(m.blockedReason || "");
  return [
    m.status === "queued" && m.submission?.state === "planning" && !m.plan && Date.now() - Date.parse(m.submission.at || 0) < 65000
      ? `<button class="primary small" disabled>Planning…</button><span class="btn-reason">Run unavailable while Hydrogen plans — this card is already saved.</span>`
      : m.status === "queued" && m.submission?.state === "planning" && !m.plan
      ? `<button class="primary small" disabled>↻ Auto-replanning…</button><span class="btn-reason">Planning died — auto-replan runs by itself, bounded attempts then deterministic fallback. No manual tap; never runs unplanned.</span>`
      : m.status === "queued" ? `<button data-run="${m.id}" class="primary small"${dis}>${wait ? esc(waitLabel) : "▶ Run"}</button>${wait ? `<span class="btn-reason">Run unavailable — provider backoff, ${esc(retryCountdown(m.nextRetryAt))}.</span>` : ""}` : "",
    leaseExpired(m) ? `<button data-run="${m.id}" class="primary small">↻ Reclaim &amp; resume</button><span class="btn-reason">Lease expired — the runner is gone. Reclaim resumes this same task.</span>`
      : m.status === "running" ? `<button class="primary small" disabled title="Running — wait, auto-updates">Running — wait, auto-updates</button><span class="btn-reason">Run is unavailable while this task is running. The card updates itself — no need to tap again.</span>` : "",
    m.antigravity && m.status === "running" ? (m.antigravity.interactionId
      ? `<button data-poll="${m.id}">↻ Poll sandbox</button>`
      : `<button disabled title="Poll unavailable — no sandbox interaction yet">↻ Poll sandbox</button><span class="btn-reason">Poll unavailable — the sandbox has not started an interaction yet.</span>`) : "",
    m.antigravity ? (m.antigravity.environmentId
      ? `<button data-files="${m.id}">⬇ Sandbox files</button>`
      : `<button disabled title="Sandbox files unavailable — no sandbox environment yet">⬇ Sandbox files</button><span class="btn-reason">Sandbox files unavailable — no sandbox environment was created for this task yet.</span>`) : "",
    m.evidence ? `<button data-read="${m.id}">Read result</button>` : "",
    (typeof canRecord === "undefined" || canRecord) ? `<button data-note="${m.id}">Voice note</button>` : `<button disabled title="Voice note recording is not available in this browser">Voice note</button>`,
    m.status === "verify" ? `<button data-verify="${m.id}">✓ Verify &amp; close</button><button data-reject="${m.id}">✗ Send back (repair)</button>` : "",
    ...(m.orchestration?.steps || []).filter((st) => st.requiresApproval && !st.approved && st.status !== "done").map((st) =>
      `<span class="approval-box" role="alert">⏸ Approval needed — Step ${st.n} (${esc(agentName(st.owner))}): ${esc(st.title)}. Deploy/publish/delete/payment step, runs only if you approve.<button data-orch-approve="${m.id}:${st.n}" class="primary small">✓ Approve step ${st.n}</button><button data-orch-reject="${m.id}:${st.n}">✗ Reject</button></span>`),
    m.status === "blocked" && m.orchestration && m.orchestration.state !== "done"
      ? `<button data-run="${m.id}" class="primary small">↻ Resume team (done steps kept)</button>` : "",
    ["blocked", "failed"].includes(m.status) && !m.orchestration && (rc < 2 || m.recoveryEligible || wait > 0)
      ? `<button data-requeue="${m.id}"${dis}>${wait ? esc(waitLabel) : "↻ Requeue &amp; run"}</button>` : "",
    ["blocked", "failed"].includes(m.status) && providerish && (rc < 3 || m.recoveryEligible || wait > 0)
      ? `<button data-recover="${m.id}" class="primary small"${dis}>${wait ? esc(waitLabel) : "Recover &amp; run"}</button>` : "",
    m.workerRepairEligible && m.workerBlocker?.kind === "repair"
      ? `<button data-worker-repair="${m.id}" class="primary small">Repair &amp; requeue (${m.workerRepairCount || 0}/${m.workerRepairCap || 2})</button>` : "",
    m.workerBlocker?.kind === "human-decision"
      ? `<span class="decision-needed">Decision needed: ${esc(m.workerBlocker.decision)} — use the ${esc(m.workerBlocker.control)}</span>` : "",
  ].join("");
}
// Composer draft preserved per chat (localStorage), restored on switch;
// poll re-renders of the SAME chat never touch the textarea.
function draftKey(slug) { return DRAFT_KEY; } // one draft, follows the user
function updateDraftCount() {
  const el = $("#missionObjective"), c = $("#draftCount");
  if (el && c) c.textContent = `${el.value.length} / ${el.maxLength || 4000}`;
}
function saveDraft() {
  const el = $("#missionObjective"); if (!el) return;
  try { el.value ? localStorage.setItem(DRAFT_KEY, el.value) : localStorage.removeItem(DRAFT_KEY); } catch {}
  updateDraftCount();
}
function restoreDraft(slug) {
  const el = $("#missionObjective"); if (!el) return;
  if (el.value) saveDraft(); // never lose typed text; never wipe stored draft
  draftFactory = slug;
  try { el.value = localStorage.getItem(DRAFT_KEY) || localStorage.getItem(`beastDraft:${slug}`) || ""; } catch { el.value = ""; }
  updateDraftCount();
}
function clearDraft() {
  try { localStorage.removeItem(DRAFT_KEY); if (draftFactory) localStorage.removeItem(`beastDraft:${draftFactory}`); } catch {}
  updateDraftCount();
}
// Single source of truth for board counts: the column headings and the
// status line both read these, so "N waiting for verify" always equals
// the Verify column count (same specialist, same search filter).
function boardMissions(status) {
  const bf = ($("#boardFilter")?.value || "").toLowerCase();
  return (state?.missions || []).filter((m) => !m.projectId && !m.parentMissionId
    && (m.status === status || (status === "queued" && ["blocked", "failed"].includes(m.status)))
    && (!bf || (m.title + " " + m.objective + " " + m.status).toLowerCase().includes(bf)));
}
function boardCounts() {
  return { queued: boardMissions("queued").length, running: boardMissions("running").length,
    verify: boardMissions("verify").length, done: boardMissions("done").length,
    blocked: boardMissions("queued").filter((m) => ["blocked", "failed"].includes(m.status)).length };
}
// Small evidence line on each result card: plan summary, the specialists
// on the plan steps, and the skills used. Defensive about plan shape —
// the backend owns it; absent fields simply don't render.
const AGENT_NAMES = { "main-office": "Main Office", architect: "Architect", code: "Code", qa: "QA",
  research: "Research", design: "Design", security: "Security", deploy: "Deploy", video: "Video", study: "Study" };
function agentName(slug) {
  return AGENT_NAMES[slug] || state?.factories?.find((x) => x.slug === slug)?.name?.replace(" Factory", "")
    || String(slug || "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
function missionEvidenceLine(m) {
  const plan = m.plan || m.hydrogenPlan || m.evidence?.plan || null;
  const summary = m.planSummary || plan?.summary || plan?.objective || "";
  const steps = m.planSteps || plan?.steps || [];
  const owners = [...new Set((Array.isArray(steps) ? steps : [])
    .map((st) => st?.owner || st?.factory || st?.specialist || st?.agent).filter(Boolean).map(agentName))];
  const skillHow = new Map();
  for (const x of [...(m.evidence?.skills_applied || []), ...(m.skillsApplied || [])]) {
    const name = x?.skill || x; if (name && x?.how && !skillHow.has(name)) skillHow.set(name, String(x.how));
  }
  const skillNames = [...new Set([
    ...(m.evidence?.skills_applied || []).map((x) => x?.skill || x),
    ...(m.skillsApplied || []).map((x) => x?.skill || x),
    ...(m.injectedSkills || []).map((x) => x?.skill || x?.name || x),
  ].filter(Boolean))].map((name) => {
    const how = skillHow.get(name);
    return how ? `${name} — ${how.length > 140 ? how.slice(0, 140) + "…" : how}` : name;
  });
  const bits = [];
  const orch = m.orchestration;
  if (orch?.steps?.length) {
    const done = orch.steps.filter((s) => s.status === "done").length;
    bits.push(`Team: ${done}/${orch.steps.length} steps done (${orch.steps.map((s) => `${agentName(s.owner)} ${s.status === "done" ? "✓" : s.status}`).join(", ")})`);
    if (orch.skillsLoaded?.length) bits.push(`Orchestration skills: ${orch.skillsLoaded.join(", ")}`);
  }
  if (summary) bits.push(`Plan: ${summary}`);
  if (owners.length) bits.push(`Specialists: ${owners.join(", ")}`);
  if (skillNames.length) bits.push(`Skills used: ${skillNames.join(", ")}`);
  return bits.length ? `<div class="evidence-line">${esc(bits.join(" · "))}</div>` : "";
}

function liveThinkingHtml(m) {
  // Child step thinking mirrors to root server-side; also aggregate here
  // for older cards so thinking is visible on the card user watches.
  let t = m.liveThinking;
  if (!t?.text) {
    const kids = (state?.missions || []).filter((x) => (x.rootMissionId === m.id || x.parentMissionId === m.id) && x.liveThinking?.text)
      .sort((a, b) => Date.parse(b.liveThinking.at || 0) - Date.parse(a.liveThinking.at || 0));
    if (kids.length) t = { ...kids[0].liveThinking, fromFactory: kids[0].factory };
  }
  if (!t?.text) return "";
  const fresh = Date.now() - Date.parse(t.at || 0) < 120000;
  return `<details class="thinking" data-details-key="${esc(m.id)}:thinking" ${fresh ? "open" : ""}><summary>${fresh ? '<span class="think-dot" aria-hidden="true"></span>' : "💭"} ${fresh ? "Thinking live" : "Thinking"}${t.fromFactory ? " · " + esc(agentName(t.fromFactory)) : ""} · ${esc(t.model || "")} <small>(thought summary)</small></summary><div class="thinking-text">${esc(t.text)}</div></details>`;
}
function missionTimeline(m) {
  const o = m.orchestration; if (!o?.steps?.length) return liveThinkingHtml(m);
  const icon = { done: "✓", running: "◐", pending: "○", failed: "✗", blocked: "⏸" };
  const rows = o.steps.map((st) => `<li class="tl-step tl-${esc(st.status)}"><span class="tl-dot" aria-hidden="true">${icon[st.status] || "○"}</span><span class="tl-main"><strong>${esc(agentName(st.owner))}</strong> · ${esc(st.title)} <small>${esc(st.status)}${st.attempts ? ` · attempt ${st.attempts}` : ""}${st.requiresApproval && !st.approved ? " · approval needed" : ""}</small>${st.progress ? `<span class="tl-summary">⏳ ${esc(st.progress.note || "working")} · checked ${st.progress.polls || 0}×${st.progress.lastPolledAt ? ` · last check ${esc(String(st.progress.lastPolledAt).slice(11,19))}` : ""}</span>` : ""}${st.summary ? `<span class="tl-summary">${esc(String(st.summary).slice(0, 180))}${String(st.summary).length > 180 ? "…" : ""}</span>` : ""}${st.error ? `<span class="tl-error">${esc(String(st.error).slice(0, 180))}${String(st.error).length > 180 ? "…" : ""}</span>` : ""}</span></li>`).join("");
  const stateLabel = { awaiting_approval: "⏸ Waiting for your approval", running: "◐ Team working", done: "✓ Team done", blocked: "✗ Blocked — reason on card" }[o.state] || o.state;
  const doneN = o.steps.filter((x) => x.status === "done").length;
  const started = o.startedAt ? Date.parse(o.startedAt) : null;
  const endMs = o.state === "running" ? Date.now() : (o.finishedAt ? Date.parse(o.finishedAt) : null);
  const elapsedSec = started && endMs ? Math.max(0, Math.round((endMs - started) / 1000)) : null;
  const elapsed = elapsedSec !== null ? ` · ${elapsedSec >= 60 ? Math.floor(elapsedSec/60) + "m " + (elapsedSec%60) + "s" : elapsedSec + "s"} elapsed` : "";
  const bar = `<div class="tl-bar" role="progressbar" aria-valuenow="${doneN}" aria-valuemax="${o.steps.length}" aria-label="Team progress ${doneN} of ${o.steps.length} steps"><span style="transform:scaleX(${o.steps.length ? (doneN / o.steps.length).toFixed(3) : 0})"></span></div>`;
  const current = o.steps.find((x) => x.status === "running");
  const nowLine = current ? ` · now ${esc(agentName(current.owner))}` : "";
  // Preview per run: each checkpoint version links to its saved artifact
  // (hash match against registry) — Replit/v0-style version previews.
  const previews = [];
  for (const cp of o.checkpoints || []) for (const h of cp.artifactHashes || []) {
    const reg = (state?.artifacts || []).find((a) => a.hasContent && String(a.sha256 || "").startsWith(h.hash));
    if (reg && !previews.some((x) => x.id === reg.id))
      previews.push(`<a class="preview-chip" href="/preview/${esc(reg.id)}" target="_blank" rel="noopener">▶ step ${esc(cp.afterStep)} · ${esc(h.name)}</a>`);
  }
  const previewRow = previews.length ? `<div class="preview-per-run"><small>Preview per run:</small>${previews.join("")}</div>` : "";
  return liveThinkingHtml(m) + bar + `<details class="timeline" data-details-key="${esc(m.id)}:timeline" ${["awaiting_approval", "running"].includes(o.state) ? "open" : ""}><summary>${esc(stateLabel)} · ${doneN}/${o.steps.length} steps${nowLine}${esc(elapsed)}</summary><ol class="tl-list">${rows}</ol>${previewRow}</details>`;
}
// Per-agent API keys (Settings): organization only, one quota ledger.
const AGENTS = Object.entries(AGENT_NAMES).map(([slug, name]) => ({ slug, name }));
// Result artifacts: registry records (state.artifacts, body via
// /api/artifacts/:id/download) plus evidence artifact strings. HTML
// artifacts get an in-app sandboxed preview — no public preview URL.
function isHtmlArtifact(name, body) {
  return /\.html?$/i.test(String(name || "")) || /<!doctype html|<html[\s>]/i.test(String(body || "").slice(0, 2000));
}
function missionArtifacts(m) {
  // Orchestrated bodies were registered under CHILD missions (and older
  // roots carry object entries with no registry row): include children
  // + artifactRefs so preview/download exist on the root card.
  const childIds = new Set((state?.missions || []).filter((x) => x.parentMissionId === m.id || x.rootMissionId === m.id).map((x) => x.id));
  const refIds = new Set((m.evidence?.artifactRefs || []).map((r) => r.id));
  const seenNames = new Map();
  for (const a of state?.artifacts || [])
    if (a.missionId === m.id || childIds.has(a.missionId) || refIds.has(a.id)) {
      const cur = seenNames.get(a.name);
      // Pin evidence refs (primary) and highest version; never arbitrary
      // last-in-list (preview opened the wrong/shrunk file).
      const rank = (x) => (refIds.has(x.id) ? 1e9 : 0) + (x.version || 1) * 1e6 + (x.bytes || 0);
      if (!cur || rank(a) > rank(cur)) seenNames.set(a.name, a);
    }
  const registry = [...seenNames.values()].sort((a,b) => (refIds.has(b.id)-refIds.has(a.id)) || (b.bytes||0)-(a.bytes||0));
  const names = new Set(registry.map((a) => a.name));
  const fmtB = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`;
  const rows = registry.map((a, i) => `<div class="artifact-row${i === 0 ? " artifact-primary" : ""}"><span class="artifact-name">${i === 0 ? '<span class="primary-badge">★ Result</span> ' : ""}${esc(a.name)}${a.version ? ` <small>v${esc(a.version)}</small>` : ""} <small>${fmtB(a.bytes || 0)}</small>${a.truncated ? ` <span class="btn-reason warn">⚠ Truncated — stored file is incomplete (${esc(a.originalChars || "?")} chars originally).</span>` : ""}</span>
    ${a.hasContent ? `<button type="button" data-art-preview="${esc(a.id)}">Preview</button><a class="btn-link" href="/preview/${esc(a.id)}" target="_blank" rel="noopener">Open ↗</a><button type="button" data-art-download="${esc(a.id)}">Download</button><button type="button" data-art-bundle="${esc(a.id)}">ZIP bundle</button><button type="button" data-art-deploy="${esc(a.id)}">Deploy</button>`
      : `<span class="btn-reason warn">⚠ Summary-only — no file body stored. Preview/download would be a stub.</span><button type="button" data-art-regen="${esc(a.id)}">↻ Regenerate real file</button>`}</div>`);
  if (registry.length) rows.push(`<div class="artifact-row"><button type="button" data-mission-report="${esc(m.id)}">Run report (trace + cost + eval)</button></div>`);
  for (const raw of m.evidence?.artifacts || []) {
    if (raw && typeof raw === "object") { // legacy orchestrated entry, never "[object Object]"
      if (names.has(raw.name)) continue;
      if (typeof raw.content === "string" && raw.content) {
        const key = `${m.id}:${rows.length}`;
        inlineArtifacts.set(key, { name: raw.name || "result.html", body: raw.content });
        rows.push(`<div class="artifact-row"><span class="artifact-name">${esc(raw.name || "result.html")}</span><button type="button" data-art-preview-inline="${esc(key)}">Preview</button><button type="button" data-art-download-inline="${esc(key)}">Download</button></div>`);
      } else if (raw.name) rows.push(`<div class="artifact-row"><span class="artifact-name">${esc(raw.name)}${raw.summary ? ` — ${esc(raw.summary)}` : ""}</span></div>`);
      continue;
    }
    const text = String(raw);
    if (names.has(text) || [...names].some((n) => text.startsWith(n + " —"))) continue;
    if (isHtmlArtifact("", text)) {
      const key = `${m.id}:${rows.length}`;
      inlineArtifacts.set(key, { name: "result.html", body: text });
      rows.push(`<div class="artifact-row"><span class="artifact-name">result.html</span><button type="button" data-art-preview-inline="${esc(key)}">Preview</button><button type="button" data-art-download-inline="${esc(key)}">Download</button></div>`);
    } else if (!/\.html?$/i.test(text)) {
      rows.push(`<div class="artifact-row"><span class="artifact-name">${esc(text)}</span></div>`);
    }
  }
  return rows.length ? `<div class="artifacts"><strong>Artifacts</strong>${rows.join("")}</div>` : "";
}
const inlineArtifacts = new Map();
async function fetchArtifactBody(id) {
  const r = await fetch(`/api/artifacts/${encodeURIComponent(id)}/download`);
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `Artifact download failed (${r.status})`); }
  return r.text();
}
function downloadArtifact(name, body) {
  const safe = String(name || "artifact").replace(/[^\w.-]+/g, "_").slice(0, 80) || "artifact";
  const fileName = /\.[a-z0-9]+$/i.test(safe) ? safe : safe + ".txt";
  const blob = new Blob([body], { type: isHtmlArtifact(fileName, body) ? "text/html" : "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = fileName;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(`✓ Downloaded ${fileName} (${body.length} bytes) — check your downloads.`);
  document.querySelectorAll("[data-art-download],#previewDownload").forEach((b)=>{const o=b.textContent;b.textContent="✓ Downloaded";setTimeout(()=>{if(b.isConnected)b.textContent=o;},3000);});
}
let previewArtifact = null; // {id, name, body, versions} currently in the modal
let previewOpener = null;
const pendingActionKeys = new Map();
function actionKey(scope) {
  if (!pendingActionKeys.has(scope))
    pendingActionKeys.set(scope, `${scope}:${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);
  return pendingActionKeys.get(scope);
}
const clearActionKey = (scope) => pendingActionKeys.delete(scope);
async function openPreview(name, body, id = null) {
  previewArtifact = { id, name, body, versions: [] };
  const modal = $("#previewModal"); if (!modal) return;
  $("#previewTitle").textContent = name;
  const sel = $("#previewVersion"), note = $("#previewNote"), dep = $("#previewDeployBox");
  if (dep) { dep.classList.add("hidden"); dep.innerHTML = ""; }
  if (sel) sel.innerHTML = "";
  // Show modal IMMEDIATELY (was invisible until fetches finished)
  if (modal.classList.contains("hidden")) previewOpener = document.activeElement;
  modal.classList.remove("hidden");
  document.body.style.overflow = "hidden";
  if (note) note.textContent = "Loading preview…";
  if (id) {
    try {
      const r = await api(`/api/artifacts/${encodeURIComponent(id)}`);
      previewArtifact.versions = r.artifact.versions || [];
      if (sel) sel.innerHTML = previewArtifact.versions.map((v) =>
        `<option value="${esc(v.id)}" ${v.id === id ? "selected" : ""}>v${esc(v.version)} · ${esc(v.size)} · ${esc(v.diff)}${v.deployment?.liveUrl ? " · live" : ""}</option>`).join("");
      if (note) note.textContent = `Rendered preview · ${r.artifact.size} · stable link: ${location.origin}${r.artifact.stablePath || r.artifact.previewPath || ""} · this version: ${location.origin}${r.artifact.versionPath || ""}`;
      const live = (r.artifact.deployments || []).find((d) => d.liveUrl);
      if (live && dep) { dep.classList.remove("hidden"); dep.innerHTML = `Live v${esc(live.version || "")}: <a href="${esc(live.liveUrl)}" target="_blank" rel="noopener">${esc(live.liveUrl)}</a>${live.stableUrl ? `<br>Stable: <a href="${esc(live.stableUrl)}" target="_blank" rel="noopener">${esc(live.stableUrl)}</a>` : ""}`; }
    } catch { /* preview still renders from body */ }
  } else if (note) note.textContent = "Rendered preview of the stored file.";
  const frame = $("#previewFrame"), pre = $("#previewText");
  if (isHtmlArtifact(name, body)) {
    pre.classList.add("hidden"); frame.classList.remove("hidden");
    frame.removeAttribute("src"); frame.srcdoc = body; // sandbox="" in markup: no scripts, no same-origin
  } else {
    frame.classList.add("hidden"); frame.removeAttribute("srcdoc"); pre.classList.remove("hidden");
    pre.textContent = body;
  }
  // Dead buttons are disabled WITH the reason (title + visible line),
  // never silently doing nothing. Close is always enabled/reachable.
  const isHtml = isHtmlArtifact(name, body);
  const reasons = [];
  const setBtn = (sel, enabled, reason) => {
    const b = $(sel); if (!b) return;
    b.disabled = !enabled;
    b.title = enabled ? "" : reason;
    if (!enabled && reason) reasons.push(reason);
  };
  setBtn("#previewOpenFull", Boolean(id), "Open full unavailable — this is an inline result, not a saved artifact.");
  setBtn("#previewDeploy", Boolean(id && body), id ? "Deploy unavailable — no file body to deploy." : "Deploy unavailable — save the artifact first (inline result).");
  setBtn("#previewDownload", Boolean(body), "Download unavailable — no file body stored.");
  setBtn("#previewDesktop", isHtml, "Desktop/Mobile sizes apply to HTML previews only.");
  setBtn("#previewMobile", isHtml, "");
  setBtn("#previewVersion", Boolean(id && previewArtifact.versions.length), "No saved versions for this preview.");
  setBtn("#previewClose", true, "");
  const reasonEl = $("#previewReason");
  if (reasonEl) reasonEl.textContent = [...new Set(reasons)].join(" ");
  $("#previewClose")?.focus();
}
function closePreview() {
  const modal = $("#previewModal"); if (!modal) return;
  modal.classList.add("hidden"); document.body.style.overflow = "";
  const frame = $("#previewFrame"); if (frame) frame.removeAttribute("srcdoc");
  previewArtifact = null;
  if (previewOpener?.isConnected) previewOpener.focus(); previewOpener = null;
}
function renderAgentKeys() {
  const el = $("#agentKeys"); if (!el) return;
  const typed = {}; // never wipe a half-typed key on a poll re-render
  el.querySelectorAll("[data-agent-key-input]").forEach((i) => { if (i.value) typed[i.dataset.agentKeyInput] = i.value; });
  const keys = state.settings?.agentKeys || {};
  el.innerHTML = AGENTS.map(({ slug, name }) => {
    const k = keys[slug] || {};
    const hint = k.configured ? (k.hint || "Configured") : "Not configured";
    return `<div class="agent-key-row">
      <div class="agent-key-head"><strong>${esc(name)}</strong><span class="badge ${k.configured ? "ok" : ""}">${esc(hint)}</span></div>
      <div class="pw-row"><input type="password" data-agent-key-input="${slug}" placeholder="${esc(name)} API key" autocomplete="off" aria-label="${esc(name)} API key">
      <button type="button" class="small-btn" data-agent-show="${slug}" aria-label="Show or hide ${esc(name)} API key">Show</button></div>
      <div class="voice-row"><button type="button" class="primary small" data-agent-save="${slug}">Save</button>
      <button type="button" data-agent-clear="${slug}" ${k.configured ? "" : "disabled"}>Clear</button></div>
    </div>`;
  }).join("");
  el.querySelectorAll("[data-agent-key-input]").forEach((i) => { if (typed[i.dataset.agentKeyInput]) i.value = typed[i.dataset.agentKeyInput]; });
}
// WhatsApp config honesty (Settings only, clean front kept): the backend
// always sent state.whatsapp but the UI never showed it, so key rotation
// and poll proof were impossible from the app. Show agent + cloud state
// exactly as reported; never claim "connected" without a poll reply.
function renderWaSettings() {
  const el = $("#whatsappState"); if (!el) return;
  const wa = state?.whatsapp, agent = wa?.agent || {};
  if (!wa) { el.textContent = "WhatsApp state unavailable from the server — configuration cannot be verified here."; return; }
  const bits = [];
  bits.push(agent.configured
    ? `Agent key configured (${agent.keySource || "saved"}${agent.keyHint ? " " + agent.keyHint : ""}).`
    : "Agent key NOT configured — paste it below or set WHATSAPP_AGENT_API_KEY in server env.");
  if (agent.baseValid === false) bits.push(`Agent base invalid: ${agent.baseError || "check server env"}.`);
  if (agent.blocked) bits.push(`Blocked: ${typeof agent.blocked === "string" ? agent.blocked : agent.blocked.reason || JSON.stringify(agent.blocked)}`);
  bits.push(agent.lastPollAt
    ? `Last poll ${String(agent.lastPollAt).slice(0, 16).replace("T", " ")}${agent.lastPollResult ? " — " + (typeof agent.lastPollResult === "string" ? agent.lastPollResult : agent.lastPollResult.reason || (agent.lastPollResult.ok ? "ok" : "no reply")) : ""}.`
    : "Never polled yet — tap Poll now, then send “status” in WhatsApp; only a reply proves the link.");
  bits.push(wa.configured ? "Cloud API configured (can receive + send)."
    : `Cloud API not configured — missing in server env: ${(wa.missing || []).join(", ") || "unknown"}${wa.invalid?.length ? "; invalid: " + wa.invalid.join(", ") : ""}.`);
  el.textContent = bits.join(" ");
  const poll = $("#whatsappPollBtn"), clear = $("#clearWhatsappKeyBtn");
  if (poll) { poll.disabled = !agent.configured; poll.title = agent.configured ? "" : "Poll unavailable — configure the agent key first."; }
  if (clear) { clear.disabled = !(agent.keyHint && agent.keySource !== "env"); clear.title = clear.disabled ? "No saved key to clear (env key, if any, is managed in server env)." : ""; }
}
function render() {
  current = "main-office";
  if (draftFactory !== current) restoreDraft(current);
  lastRenderedFactory = current;
  canonicalizeHash(current);
  document.title = "WAIS Studio";
  applySectionContext(); // heading/subtitle/chips match the open section
  const kb = $("#keyBadge");
  kb.textContent = state.settings.mock ? "Demo mode" : state.settings.keyConfigured ? "Ready" : "Setup needed";
  kb.className = "badge " + (state.settings.keyConfigured || state.settings.mock ? "ok" : "warn");
  const banner = $("#ephemeralBanner");
  banner.classList.toggle("hidden", !state.server?.storeEphemeral);
  if (state.server?.storageDegraded) banner.textContent = "⚠ Postgres temporarily unavailable — WAIS Studio is serving fallback storage. New model work pauses before quota spend and resumes automatically; a server restart before recovery can lose recent changes.";
  else if (state.server?.storeEphemeral) banner.textContent = "⚠ Ephemeral storage: chats, settings and usage on this deployment reset when the server cold-starts. Set DATABASE_URL (Postgres) in server env to make data persistent. The API key in server env survives.";
  // Only the active panel is built: hidden Projects/Settings (and the
  // board while in them) were rebuilt + rewired on every thinking poll.
  if (activeTab === "work") {
  const cols = [["running", "Working"], ["verify", "Verify"], ["queued", "Queued"], ["done", "Done"]];
  const boardOpen = captureOpen($("#board"));
  const bfActive = Boolean(($("#boardFilter")?.value || "").trim());
  const visibleTotal = cols.reduce((n, [s]) => n + boardMissions(s).length, 0);
  if (!visibleTotal && !localSubmissions.length) {
    $("#board").innerHTML = bfActive
      ? '<div class="col"><p class="muted" role="status">No tasks match your search. Clear the search above to see all tasks.</p></div>'
      : '<div class="col"><p class="muted" role="status">No tasks yet — write your first task above and tap Send. Results, approvals and artifacts will appear here.</p></div>';
  } else $("#board").innerHTML = cols.map(([s, label]) => {
    const all = boardMissions(s);
    const ms = [...all].reverse().slice(0, 20); // newest first, board stays usable
    return `<div class="col"><h3>${label} (${all.length})</h3>${s === "running" ? submissionCardsHtml() : ""}${ms.map((m) => `<div class="mission tilt-card" data-status="${esc(m.status)}"><div class="m-title"><strong>${esc(m.title)}</strong> <span class="badge ${statusBadgeClass(m.status)}">${esc(m.status)}</span></div><div class="model-line">${esc(missionRunLabel(m))}</div>${expandable(m.objective, "objective")}${m.blockedReason ? expandable(m.blockedReason, "err") : ""}${missionStatusLine(m)}${missionRetryLine(m)}${m.evidence ? expandable(m.evidence.summary, "ev") : ""}${missionEvidenceLine(m)}${missionTimeline(m)}${missionArtifacts(m)}${m.evidence ? `<details data-details-key="${esc(m.id)}:full"><summary>Full result</summary>${(m.evidence.evidence || []).length ? `<p><strong>Evidence:</strong><br>${m.evidence.evidence.map(esc).join("<br>")}</p>` : ""}${(m.evidence.risks || []).length ? `<p><strong>Risks:</strong><br>${m.evidence.risks.map(esc).join("<br>")}</p>` : ""}${m.evidence.next ? `<p><strong>Next:</strong> ${esc(m.evidence.next)}</p>` : ""}</details>` : ""}${m.antigravity && m.status === "running" ? `<div class="model-line">◆ Working in the sandbox — polling automatically, no extra request spent.</div>` : ""}<div class="acts">${missionActs(m)}</div>${(m.voiceNotes || []).map((n) => `<div class="voice-note">Voice note · ${esc(n.at.slice(0, 16).replace("T", " "))}${n.transcript ? ` — “${esc(n.transcript)}”` : ""}${n.hasAudio ? ` <button data-play="${m.id}:${n.id}">Play</button><span id="audio-${n.id}"></span>` : ""}</div>`).join("")}</div>`).join("") || '<p class="muted">Empty</p>'}${all.length > 20 ? `<p class="muted">Showing newest 20 of ${all.length}.</p>` : ""}</div>`;
  }).join("");
  const mn = $("#missionsNote");
  if (mn) {
    const total = state.missionsTotal ?? state.missions.length;
    mn.classList.toggle("hidden", total <= state.missions.length);
    if (total > state.missions.length) mn.textContent = `Showing latest ${state.missions.length} of ${total} tasks.`;
  }
  document.querySelectorAll("[data-sub-retry]").forEach((b) => b.onclick = () => submitObjective(localSubmissions.find((r) => r.id === b.dataset.subRetry)));
  document.querySelectorAll("[data-sub-dismiss]").forEach((b) => b.onclick = () => removeSubmission(b.dataset.subDismiss));
  document.querySelectorAll("[data-run]").forEach((b) => b.onclick = () => act(() => runMissionById(b.dataset.run), null, b));
  document.querySelectorAll("[data-read]").forEach((b) => b.onclick = () => { const m = state.missions.find((x) => x.id === b.dataset.read); speak(`${m.title}. ${m.evidence?.summary || ""} ${(m.evidence?.evidence || []).join(". ")}`); });
  document.querySelectorAll("[data-note]").forEach((b) => b.onclick = () => toggleVoiceNote(b.dataset.note, b));
  document.querySelectorAll("[data-play]").forEach((b) => b.onclick = () => act(async () => { const [mid, nid] = b.dataset.play.split(":"); const r = await api(`/api/missions/${mid}/voice-notes/${nid}`); const slot = document.querySelector(`#audio-${CSS.escape(nid)}`); if (!slot) return; slot.innerHTML = ""; if (r.note.dataUrl && /^data:audio\//.test(r.note.dataUrl)) { const a = document.createElement("audio"); a.controls = true; a.autoplay = true; a.src = r.note.dataUrl; slot.appendChild(a); } else slot.textContent = " (audio no longer stored)"; }));
  document.querySelectorAll("[data-verify]").forEach((b) => b.onclick = () => act(async () => { await api(`/api/missions/${b.dataset.verify}/verify`, { method: "POST", body: JSON.stringify({ pass: true, notes: "verified" }) }); await load(); }, "Done — verified and closed."));
  document.querySelectorAll("[data-reject]").forEach((b) => b.onclick = () => {
    // Inline repair-note input (no window.prompt).
    const acts = b.parentElement;
    if (acts.querySelector(".repair-note")) { acts.querySelector(".repair-note").focus(); return; }
    const input = document.createElement("input");
    input.className = "repair-note"; input.placeholder = "What is wrong? Goes into the one repair request";
    input.setAttribute("aria-label", "Repair note");
    const go = document.createElement("button"); go.textContent = "Send back"; go.className = "primary small";
    go.onclick = () => act(async () => {
      await api(`/api/missions/${b.dataset.reject}/verify`, { method: "POST", body: JSON.stringify({ pass: false, notes: input.value.trim() || "Sent back" }) });
      await load();
    }, "Sent back for the repair round.");
    acts.append(input, go); input.focus();
  });
  document.querySelectorAll("[data-orch-approve],[data-orch-reject]").forEach((b) => b.onclick = () => act(async () => {
    const raw = b.dataset.orchApprove || b.dataset.orchReject; const [mid, step] = raw.split(":");
    const decision = b.dataset.orchApprove ? "approve" : "reject";
    await api(`/api/missions/${mid}/orchestration/approve`, { method: "POST", body: JSON.stringify({ step: Number(step), decision }) });
    await load();
    const mm = state.missions.find((x) => x.id === mid);
    toast(decision === "reject" ? "Rejected — step blocked with reason."
      : mm?.status === "blocked" ? "Approved — tap Resume team on the card to continue."
      : "Approved — the team continues on the next run/poll.");
  }, null, b));
  document.querySelectorAll("[data-requeue]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.requeue), null, b));
  document.querySelectorAll("[data-recover]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.recover, { modelId: "flash-lite-3-5" }), null, b));
  document.querySelectorAll("[data-worker-repair]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.workerRepair, { workerRepair: true }), null, b));
  document.querySelectorAll("[data-poll]").forEach((b) => b.onclick = () => act(async () => {
    const r = await api(`/api/missions/${b.dataset.poll}/poll`, { method: "POST", body: "{}" }); await load();
    toast(r.ok ? "Finished — in the Verify column." : r.reason === "antigravity_running" ? "Sandbox still working — auto-polling continues, no extra request spent." : `Poll: ${r.detail || r.reason}`, !r.ok && r.reason !== "antigravity_running");
  }));
  document.querySelectorAll("[data-files]").forEach((b) => b.onclick = () => act(async () => {
    const r = await fetch(`/api/missions/${b.dataset.files}/files`);
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `files download failed (${r.status})`); }
    const blob = await r.blob(); const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = `beast-${b.dataset.files.slice(0, 8)}-sandbox-files.tar`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000); toast("Sandbox files downloaded.");
  }));
  document.querySelectorAll("[data-art-preview]").forEach((b) => b.onclick = () => act(async () => {
    const a = (state.artifacts || []).find((x) => x.id === b.dataset.artPreview);
    openPreview(a?.name || "Artifact", await fetchArtifactBody(b.dataset.artPreview), b.dataset.artPreview);
  }, null, b));
  document.querySelectorAll("[data-art-download]").forEach((b) => b.onclick = () => act(async () => {
    const a = (state.artifacts || []).find((x) => x.id === b.dataset.artDownload);
    downloadArtifact(a?.name || "artifact", await fetchArtifactBody(b.dataset.artDownload));
  }, null, b));
  document.querySelectorAll("[data-art-bundle]").forEach((b) => b.onclick = () => act(async () => {
    const r = await fetch(`/api/artifacts/${encodeURIComponent(b.dataset.artBundle)}/bundle`);
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `bundle failed (${r.status})`); }
    const blob = await r.blob(); const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "wais-export.zip"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000); toast("ZIP bundle downloaded.");
  }, null, b));
  document.querySelectorAll("[data-art-deploy]").forEach((b) => b.onclick = () => act(async () => {
    const a = (state.artifacts || []).find((x) => x.id === b.dataset.artDeploy);
    await openPreview(a?.name || "Artifact", await fetchArtifactBody(b.dataset.artDeploy), b.dataset.artDeploy);
    deployWithApproval(b.dataset.artDeploy);
  }, null, b));
  document.querySelectorAll("[data-art-regen]").forEach((b) => b.onclick = () => act(async () => {
    const scope = `regenerate:${b.dataset.artRegen}`;
    const r = await api(`/api/artifacts/${encodeURIComponent(b.dataset.artRegen)}/regenerate`, { method: "POST", body: JSON.stringify({ idempotencyKey: actionKey(scope) }) });
    clearActionKey(scope);
    await load(); toast("Regenerating the real file — new task card created.");
    if (r.mission?.id) await runMissionById(r.mission.id);
  }, null, b));
  document.querySelectorAll("[data-mission-report]").forEach((b) => b.onclick = () => {
    window.open(`/api/missions/${encodeURIComponent(b.dataset.missionReport)}/report?format=md`, "_blank", "noopener");
  });
  document.querySelectorAll("[data-art-preview-inline]").forEach((b) => b.onclick = () => {
    const a = inlineArtifacts.get(b.dataset.artPreviewInline); if (a) openPreview(a.name, a.body);
  });
  document.querySelectorAll("[data-art-download-inline]").forEach((b) => b.onclick = () => {
    const a = inlineArtifacts.get(b.dataset.artDownloadInline); if (a) downloadArtifact(a.name, a.body);
  });
  restoreOpen($("#board"), boardOpen);
  wireExpanders($("#board"));
  } // end work panel
  if (activeTab === "setup") {
    const gk = $("#globalKeyState");
    if (gk) gk.textContent = state.settings.keyConfigured
      ? `Configured (${state.settings.keySource}) ${state.settings.globalKeyHint || ""}. The global key is the fallback for every agent.`
      : "Not configured yet. Paste the Gemini key here (needs BEAST_VAULT_SECRET on server) or set GEMINI_API_KEY in server env.";
    renderAgentKeys();
    renderWaSettings();
  }
  if (activeTab === "projects") renderProjects();
  renderVoiceSettings();
  updateStatusLine();
}
async function deployWithApproval(id) {
  const box = $("#previewDeployBox");
  if (box) { box.classList.remove("hidden");
    box.innerHTML = `Deploy this artifact to a public GitHub Pages site? <button type="button" id="deployApprove" class="small-btn primary">Approve & deploy</button> <button type="button" id="deployCancel" class="small-btn">Cancel</button>`;
    $("#deployCancel").onclick = () => box.classList.add("hidden");
    $("#deployApprove").onclick = () => act(async () => {
      const scope = `deploy:${id}`;
      const r = await api(`/api/artifacts/${encodeURIComponent(id)}/deploy`, { method: "POST", body: JSON.stringify({ approved: true, idempotencyKey: actionKey(scope) }) });
      clearActionKey(scope);
      const d = r.deployment;
      box.innerHTML = d.liveUrl ? `Live v${esc(d.version || "")}: <a href="${esc(d.liveUrl)}" target="_blank" rel="noopener">${esc(d.liveUrl)}</a>${d.stableUrl ? `<br>Stable: <a href="${esc(d.stableUrl)}" target="_blank" rel="noopener">${esc(d.stableUrl)}</a>` : ""}`
        : `${esc(d.status)} — ${esc(d.note || (d.logs || []).join(" · "))}`;
      toast(d.liveUrl ? "Deployed — live URL ready." : `Deploy: ${d.status}`);
    });
  }
}
const previewModalEl = $("#previewModal");
if (previewModalEl) {
  $("#previewClose").onclick = closePreview;
  $("#previewDownload").onclick = () => { if (previewArtifact) downloadArtifact(previewArtifact.name, previewArtifact.body); };
  $("#previewDesktop").onclick = () => $("#previewFrame").classList.remove("mobile");
  $("#previewMobile").onclick = () => $("#previewFrame").classList.add("mobile");
  $("#previewRefresh").onclick = (e) => act(async () => {
    if (!previewArtifact) return;
    // Refresh must refetch the stored body, not re-render the stale copy.
    const body = previewArtifact.id ? await fetchArtifactBody(previewArtifact.id) : previewArtifact.body;
    await openPreview(previewArtifact.name, body, previewArtifact.id);
    toast("Preview refreshed from the stored file.");
  }, null, e.currentTarget);
  $("#previewOpenFull").onclick = () => { if (previewArtifact?.id) window.open(`/preview/${previewArtifact.id}`, "_blank", "noopener"); };
  $("#previewDeploy").onclick = () => { if (previewArtifact?.id) deployWithApproval(previewArtifact.id); };
  $("#previewVersion").onchange = (e) => act(async () => {
    const v = previewArtifact?.versions.find((x) => x.id === e.target.value);
    openPreview(previewArtifact.name, await fetchArtifactBody(e.target.value), e.target.value);
    if (v) toast(`Version v${v.version} · ${v.size} · ${v.diff}`);
  });
  previewModalEl.addEventListener("click", (e) => { if (e.target === previewModalEl) closePreview(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !previewModalEl.classList.contains("hidden")) closePreview(); });
}
const boardFilterEl = $("#boardFilter");
// Debounced: every keystroke rebuilt the whole board (80 cards) on a
// low-end phone. The input lives outside #board, so focus/caret survive.
let boardFilterTimer = null;
if (boardFilterEl) boardFilterEl.oninput = () => { clearTimeout(boardFilterTimer); boardFilterTimer = setTimeout(() => { if (state) render(); }, 150); };
const boardClearBtn = $("#boardFilterClear"); if (boardClearBtn) boardClearBtn.onclick = () => { clearTimeout(boardFilterTimer); boardFilterEl.value = ""; if (state) render(); boardFilterEl.focus(); };
// Show/hide password toggles (global key, agent key)
document.querySelectorAll("[data-toggle-password]").forEach((b) => b.onclick = () => {
  const input = document.getElementById(b.dataset.togglePassword); if (!input) return;
  const show = input.type === "password"; input.type = show ? "text" : "password";
  b.textContent = show ? "Hide" : "Show"; b.setAttribute("aria-pressed", String(show));
});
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
$("#missionObjective").addEventListener("input", saveDraft);
$("#missionObjective").addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); submitObjective(null); }
});
// One submit = one visible outcome: pending card -> real card, or a
// persistent error card with reason + Retry. Same idempotency key on
// retry, so a timeout-after-save finds the same mission, never a copy.
let submitInFlight = null; // double-tap guard: same submission, same idempotency key
async function submitObjective(existing) {
  if (submitInFlight) return submitInFlight; // second tap joins the first, never a second task/key
  const run = submitObjectiveInner(existing);
  submitInFlight = run;
  try { return await run; } finally { if (submitInFlight === run) submitInFlight = null; }
}
async function submitObjectiveInner(existing) {
  const objective = String(existing?.objective || $("#missionObjective")?.value || "").trim();
  if (!objective) { toast("Write the task first.", true); return; }
  const row = existing || { id: `submit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    title: objective.slice(0, 80), objective, at: new Date().toISOString() };
  const form = $("#missionForm");
  // Lock the REAL Send button by id — the old selector picked the hidden
  // voice-confirm button (first button.primary in the form), so Send was
  // never locked and double-taps created duplicate submissions.
  const btn = $("#sendBtn");
  if (btn?.dataset.busy) return;
  if (btn) { btn.dataset.busy = "1"; btn.disabled = true; btn.dataset.label = btn.textContent; btn.textContent = "Working…"; }
  const filter = $("#boardFilter"); if (filter) filter.value = ""; // never hide the new card behind search
  if (typeof clearVoiceConfirm === "function") clearVoiceConfirm(); // no stale voice Confirm beside a typed submit
  setStatusLine("Working…", true);
  upsertSubmission({ ...row, state: "pending", error: null });
  $("#board")?.scrollIntoView({ behavior: "smooth", block: "start" });
  let missionId = row.missionId || null;
  try {
    const r = await api("/api/missions", { method: "POST", body: JSON.stringify({
      factory: "main-office", title: row.title, objective, idempotencyKey: row.id }) });
    missionId = r.mission?.id || missionId;
    if (!missionId) throw new Error("Server replied without a task card — submission not confirmed.");
    upsertSubmission({ ...row, state: "pending", missionId });
    form?.reset(); clearDraft(); await load();
    if (state?.missions.some((m) => m.id === missionId)) removeSubmission(row.id); // real card replaces submitting card
    let mission = state?.missions.find((m) => m.id === missionId) || r.mission;
    // Dedupe while planning: wait visibly on the pending card, then run.
    for (let i = 0; mission?.submission?.state === "planning" && i < 14; i++) {
      await new Promise((res) => setTimeout(res, 5000)); await load();
      mission = state?.missions.find((m) => m.id === missionId) || mission;
    }
    if (mission?.status === "queued" && mission?.submission?.state !== "planning") await runMissionById(missionId);
    else if (mission?.status === "queued") toast(`Planning is taking long — “${mission?.title || row.title}” will auto-replan and run by itself. No tap needed.`);
    else if (["blocked", "failed"].includes(mission?.status)) await requeueAndRun(missionId);
    else toast(`Task card is below — “${mission?.title || row.title}” (${mission?.status || "queued"}).`);
    removeSubmission(row.id); // real card now carries the outcome
    await load();
  } catch (e) {
    // Timeout/network reconcile first: server may have saved/planned/run
    // the task after the browser gave up. A found card is NOT a failure
    // and must not invite a duplicate Retry.
    await load().catch(() => {});
    const found = state?.missions.find((m) => m.id === missionId || m.idempotencyKey === row.id
      || (m.objective === objective && Date.now() - Date.parse(m.createdAt || 0) < 10 * 60000));
    if (found) {
      removeSubmission(row.id);
      toast(`Task saved — “${found.title}” is ${found.status}; server supervisor continues it. No Retry needed.`);
    } else {
      // Visible forever until Retry/Dismiss — never a vanishing toast only.
      upsertSubmission({ ...row, state: "error", missionId,
        error: `${e.message || "Submission failed."}${e.requestId ? ` (request ${e.requestId})` : ""}` });
      toast(e.message || "Submission failed — see the error card below.", true);
    }
  } finally {
    if (btn) { delete btn.dataset.busy; btn.disabled = false; btn.textContent = btn.dataset.label || "Send"; }
    updateStatusLine();
  }
}
$("#missionForm").onsubmit = (e) => { e.preventDefault(); submitObjective(null); };
$("#globalKeyForm").onsubmit = (e) => {
  e.preventDefault(); const fd = new FormData(e.target);
  act(async () => { const r = await api("/api/settings/global-key", { method: "POST", body: JSON.stringify({ apiKey: fd.get("apiKey") }) }); e.target.reset(); await load(); toast(r.note || "Global key saved."); });
};
// Per-agent key Save/Clear/Show (delegated: rows re-render on poll).
const agentKeysEl = $("#agentKeys");
if (agentKeysEl) agentKeysEl.addEventListener("click", (e) => {
  const showBtn = e.target.closest("[data-agent-show]");
  if (showBtn) {
    const input = agentKeysEl.querySelector(`[data-agent-key-input="${showBtn.dataset.agentShow}"]`);
    if (input) { const show = input.type === "password"; input.type = show ? "text" : "password"; showBtn.textContent = show ? "Hide" : "Show"; }
    return;
  }
  const saveBtn = e.target.closest("[data-agent-save]");
  if (saveBtn) {
    const slug = saveBtn.dataset.agentSave;
    const input = agentKeysEl.querySelector(`[data-agent-key-input="${slug}"]`);
    const apiKey = input?.value.trim();
    if (!apiKey) { toast(`Paste the ${agentName(slug)} API key first.`, true); input?.focus(); return; }
    act(async () => {
      const r = await api("/api/settings/agent-key", { method: "POST", body: JSON.stringify({ factory: slug, apiKey }) });
      if (input) input.value = "";
      await load(); toast(r.note || `${agentName(slug)} key saved.`);
    }, null, saveBtn);
    return;
  }
  const clearBtn = e.target.closest("[data-agent-clear]");
  if (clearBtn) {
    const slug = clearBtn.dataset.agentClear;
    if (!clearBtn.dataset.armed) {
      clearBtn.dataset.armed = "1"; clearBtn.textContent = "Tap again to clear";
      setTimeout(() => { delete clearBtn.dataset.armed; clearBtn.textContent = "Clear"; }, 4000);
      return;
    }
    act(async () => {
      const r = await api("/api/settings/agent-key/clear", { method: "POST", body: JSON.stringify({ factory: slug }) });
      await load(); toast(r.note || `${agentName(slug)} key cleared.`);
    }, null, clearBtn);
  }
});
// Two-tap arm for destructive key clears: first tap asks, second clears.
function armClear(btn, fn) {
  if (!btn) return;
  btn.onclick = () => {
    if (!btn.dataset.armed) {
      btn.dataset.armed = "1"; btn.dataset.label = btn.textContent;
      btn.textContent = "Tap again to clear";
      setTimeout(() => { delete btn.dataset.armed; btn.textContent = btn.dataset.label; }, 4000);
      return;
    }
    delete btn.dataset.armed; btn.textContent = btn.dataset.label;
    act(fn, null, btn);
  };
}
armClear($("#clearKeyBtn"), async () => { const r = await api("/api/settings/global-key/clear", { method: "POST", body: "{}" }); await load(); toast(r.note); });
armClear($("#clearWhatsappKeyBtn"), async () => { const r = await api("/api/settings/whatsapp-agent-key/clear", { method: "POST", body: "{}" }); await load(); toast(r.note); });
const whatsappKeyForm = $("#whatsappKeyForm");
if (whatsappKeyForm) whatsappKeyForm.onsubmit = (e) => {
  e.preventDefault(); const fd = new FormData(e.target);
  if (!String(fd.get("apiKey") || "").trim()) { toast("Paste the WhatsApp agent key first.", true); return; }
  act(async () => { const r = await api("/api/settings/whatsapp-agent-key", { method: "POST", body: JSON.stringify({ apiKey: fd.get("apiKey") }) }); e.target.reset(); await load(); toast(r.note || "WhatsApp key saved."); });
};
const whatsappPollBtn = $("#whatsappPollBtn");
if (whatsappPollBtn) whatsappPollBtn.onclick = () => act(async () => {
  const r = await api("/api/whatsapp/agent/poll", { method: "POST", body: JSON.stringify({ timeoutSec: 5 }) });
  await load();
  toast(r.ok ? `Poll ok — ${r.updates ?? 0} update(s). Send “status” in WhatsApp to prove the reply path.` : `Poll did not prove the link: ${r.reason || r.detail || "no reply"}`, !r.ok);
}, null, whatsappPollBtn);
load().catch((e) => {
  if (classifyApiError(e.status) === "auth") showLogin();
  else if (e.code === "login_not_configured") showLogin(e.message);
  else showNetError(e.message);
});
// Live updates: SSE is short-lived replay on serverless (Vercel), so poll
// /api/state as the fallback — 20s only while a mission is running/verify,
// else 60s. Skips hidden tabs and typing.
let pollTimer = null;
function schedulePoll(delay) {
  clearTimeout(pollTimer); // one timer only: wake-up polls must not stack loops
  pollTimer = setTimeout(pollTick, delay ?? (state ? pollDelayMs(state) : 20000));
}
// Return-to-app freshness: hidden tabs skip polls and idle delay is 60s,
// so coming back (or regaining network) showed stale board for up to a
// minute. Wake = poll now (ETag 304 makes unchanged wake ~free).
document.addEventListener("visibilitychange", () => { if (!document.hidden && state) schedulePoll(0); });
window.addEventListener("online", () => { if (state) schedulePoll(0); });
// Stuck-team auto-resume: supervisor window died (lease expired / child
// finished / no live child) -> resume root. Runs on first load (open)
// and every poll; per-mission 60s guard so a failing resume cannot
// hammer quota, but a later poll retries instead of giving up forever.
const orchResumeAt = new Map();
function maybeAutoResume() {
  if (!state || window.__orchResuming || state.server?.storageDegraded) return false; // server supervisor probes/retries; tab must not hammer storage
  const now = Date.now();
  const priority = (m) => {
    if (m.parentMissionId) return null;
    // Stale planning first, freshest first: killed planner auto-replans
    // and runs with zero manual taps; old stuck roots cannot starve it.
    if (m.status === "queued" && m.submission?.state === "planning" && !m.plan
        && now - Date.parse(m.submission?.at || 0) >= 65000
        && now - (orchResumeAt.get(m.id) || 0) >= 15000) return 0;
    if (!m.orchestration?.steps?.length) {
      if (m.status === "queued" && m.plan?.steps?.length && m.submission?.state !== "planning"
          && now - (orchResumeAt.get(m.id) || 0) >= 15000) return 1;
      // Gemini 503/provider block auto-recovers when backoff is due.
      if (["blocked", "failed"].includes(m.status) && m.recoveryEligible
          && !(m.nextRetryAt && Date.parse(m.nextRetryAt) > now)
          && now - (orchResumeAt.get(m.id) || 0) >= 15000) return 2;
      return null;
    }
    if (!["running", "blocked", "done"].includes(m.orchestration.state)) return null;
    if (!["running", "blocked", "queued"].includes(m.status)) return null;
    const allDone = m.orchestration.steps.every((st) => st.status === "done");
    if (allDone || m.orchestration.state === "done")
      return now - (orchResumeAt.get(m.id) || 0) >= 5000 ? 2 : null;
    const claimWait = m.orchestration.steps.some((st) => ["pending", "running"].includes(st.status)
      && st.childMissionId
      && ["queued", "blocked", "failed"].includes(state.missions.find((x) => x.id === st.childMissionId)?.status));
    if (claimWait) return (!m.orchestration.nextResumeAt || Date.parse(m.orchestration.nextResumeAt) <= now)
      && now - (orchResumeAt.get(m.id) || 0) >= 15000 ? 2 : null;
    const resumeDue = m.orchestration.nextResumeAt && Date.parse(m.orchestration.nextResumeAt) <= now;
    if (resumeDue && now - (orchResumeAt.get(m.id) || 0) >= 5000) return 2;
    const childPollDue = m.orchestration.steps.some((st) => st.status === "running" && st.childMissionId
      && state.missions.find((x) => x.id === st.childMissionId)?.status === "running"
      && leaseExpired(state.missions.find((x) => x.id === st.childMissionId) || {}));
    if (now - (orchResumeAt.get(m.id) || 0) < (childPollDue ? 5000 : 15000)) return null;
    if (childPollDue) return 3;
    const childDone = m.orchestration.steps.some((st) => st.status === "running" && st.childMissionId
      && ["verify", "done", "blocked", "failed"].includes(state.missions.find((x) => x.id === st.childMissionId)?.status));
    const liveChild = m.orchestration.steps.some((st) => st.status === "running" && st.childMissionId
      && state.missions.find((x) => x.id === st.childMissionId)?.status === "running"
      && !leaseExpired(state.missions.find((x) => x.id === st.childMissionId) || {}));
    return (leaseExpired(m) || childDone || (m.status !== "running" && !liveChild)
      || (m.orchestration.state === "blocked" && !liveChild && leaseExpired(m))) ? 3 : null;
  };
  const stuckRoot = state.missions
    .map((m) => ({ m, p: priority(m) })).filter((x) => x.p !== null)
    .sort((a, b) => a.p - b.p
      || String(b.m.createdAt || "").localeCompare(String(a.m.createdAt || "")))[0]?.m; // fresh task first at every priority
  if (!stuckRoot) return false;
  window.__orchResuming = true; orchResumeAt.set(stuckRoot.id, Date.now());
  api("/api/run-next", { method: "POST", headers: { "x-wais-mission-id": stuckRoot.id }, body: JSON.stringify({ missionId: stuckRoot.id }) })
    .catch((e) => {
      // Browser gate unavailable is honest state on the card, not an
      // auto-resume failure toast.
      if (/playwright|chromium executable|browser gate unavailable/i.test(e.message || "")) {
        orchResumeAt.set(stuckRoot.id, Date.now() + 60000);
        toast(`Browser test unavailable on this server for “${stuckRoot.title}” — deterministic QA still applies, no browser pass claimed.`);
        return;
      }
      if (e.code === "timeout") { toast(`“${stuckRoot.title}” is still working on the server — no tap needed.`); return; }
      toast(`Auto-resume failed for “${stuckRoot.title}”: ${e.message} — server supervisor will retry.`, true);
    })
    .finally(() => { window.__orchResuming = false; load().catch(() => {}); });
  return true;
}
function pollTick() {
  schedulePoll(); // always reschedule, even when this tick is skipped
  if (!state || document.hidden) return;
  if ([...document.querySelectorAll("audio")].some((a) => !a.paused)) return; // don't wipe playing voice note
  if (typeof noteRec !== "undefined" && noteRec) return;
  if (document.querySelector(".listening")) return;
  // Focus freeze fix: typing in the composer/search/settings must not
  // freeze the board forever (those areas are not re-rendered). Only
  // defer when focus is inside a re-rendered container (board/projects/
  // agent keys/preview) where a re-render would destroy the focused
  // control — and say data is waiting instead of going silently stale.
  const ae = document.activeElement;
  const inRerendered = ae && ae.closest?.("#board, #projects, #agentKeys, #previewModal");
  if (inRerendered && ["INPUT", "TEXTAREA", "SELECT", "BUTTON", "SUMMARY"].includes(ae.tagName)) {
    renderDeferredForFocus = true;
    setStaleNote("⚠ New data waiting — finish typing / tap outside the card and it will refresh (nothing you typed is wiped).");
    return;
  }
  renderDeferredForFocus = false;
  if (maybeAutoResume()) return;
  const agRunning = state.server?.storageDegraded ? [] : state.missions.filter((m) => m.status === "running" && m.antigravity?.interactionId);
  if (agRunning.length && !window.__agPolling) {
    window.__agPolling = true;
    (async () => { for (const m of agRunning) { try { await api(`/api/missions/${m.id}/poll`, { method: "POST", body: "{}" }); } catch {} } })()
      .finally(() => { window.__agPolling = false; load().catch(() => {}); });
    load().catch(() => {}); // board must not freeze while sandbox poll runs
    return;
  }
  load().catch(() => {});
}
schedulePoll();

// ---- Voice A-to-Z ----------------------------------------------------------
// Recognition + synthesis are browser-native (zero quota). Where the
// browser lacks an API we say so honestly; typing always works.
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const canListen = Boolean(SR), canSpeak = "speechSynthesis" in window, canRecord = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
function voiceSettings() { return state?.settings?.voice || { lang: "ur-PK", voiceURI: "", rate: 1, pitch: 1, autoRead: false }; }
function voiceLangValue() { return $("#voiceLang")?.value || voiceSettings().lang || "ur-PK"; }
function voiceSupportText() {
  const bits = [];
  bits.push(canListen ? "Voice input: available in this browser." : "Voice input: NOT available in this browser (recognition unsupported) — typing works, try Chrome/Edge for dictation.");
  bits.push(canSpeak ? "Voice output: available." : "Voice output: NOT available in this browser.");
  bits.push(canRecord ? "Voice notes: recording available." : "Voice notes: recording NOT available in this browser.");
  bits.push("Transcription is browser-only — no model quota is spent on voice.");
  return bits.join(" ");
}
function listenOnce({ lang, onText, onState }) {
  if (!canListen) { onState(voiceSupportText()); return null; }
  const rec = new SR();
  rec.lang = lang; rec.interimResults = true; rec.continuous = false;
  let finalText = "";
  rec.onresult = (e) => {
    let interim = "";
    for (const r of e.results) { if (r.isFinal) finalText += r[0].transcript; else interim += r[0].transcript; }
    onText((finalText + interim).trim(), Boolean(finalText));
  };
  let settled = false;
  const finish = (msg) => { if (settled) return; settled = true; onState(msg); };
  rec.onerror = (e) => finish(e.error === "not-allowed" || e.error === "service-not-allowed"
    ? "Microphone permission denied — allow mic access in the browser, or type instead."
    : `Voice input error: ${e.error}. Typing still works.`);
  rec.onend = () => finish(finalText ? `Heard: “${finalText.trim()}”` : "Listening stopped — nothing heard.");
  try { rec.start(); onState("Listening… speak now"); } catch { finish("Could not start microphone."); }
  return rec;
}
let dictateRec = null;
$("#dictateBtn").onclick = () => {
  if (typeof clearVoiceConfirm === "function") clearVoiceConfirm();
  if (dictateRec) { dictateRec.stop(); dictateRec = null; $("#dictateBtn").classList.remove("listening"); return; }
  $("#dictateBtn").classList.add("listening");
  const baseObjective = $("#missionObjective").value.trim();
  dictateRec = listenOnce({
    lang: voiceLangValue(),
    onText: (text) => { if (!$("#missionTitle").value) $("#missionTitle").value = text.slice(0, 80); $("#missionObjective").value = baseObjective ? baseObjective + " " + text : text; saveDraft(); },
    onState: (msg) => { $("#dictateState").textContent = msg + " Edit before adding — nothing is submitted automatically."; $("#dictateBtn").classList.remove("listening"); dictateRec = null; },
  });
  if (!dictateRec) $("#dictateBtn").classList.remove("listening");
};
let commandRec = null, pendingVoiceCommand = null, voiceConfirmTimer = null;
function clearVoiceConfirm(msg) {
  pendingVoiceCommand = null; clearTimeout(voiceConfirmTimer);
  const row = $("#voiceConfirmRow"); if (row) row.hidden = true;
  if (msg) $("#voiceState").textContent = msg;
}
$("#commandBtn").onclick = () => {
  clearVoiceConfirm(); // a stale Confirm from an earlier command never lingers
  if (commandRec) { commandRec.stop(); commandRec = null; $("#commandBtn").classList.remove("listening"); return; }
  $("#commandBtn").classList.add("listening");
  let heard = "", fired = false;
  commandRec = listenOnce({
    lang: voiceLangValue(),
    onText: (text, isFinal) => { heard = text; $("#voiceState").textContent = `“${text}”${isFinal ? " — tap Confirm; voice never runs anything by itself" : ""}`;
      if (isFinal && !fired) { fired = true; pendingVoiceCommand = text; $("#voiceConfirmRow").hidden = false;
        clearTimeout(voiceConfirmTimer);
        voiceConfirmTimer = setTimeout(() => clearVoiceConfirm("Voice command expired — tap Voice command and say it again."), 30000); } },
    onState: (msg) => { if (!heard) { clearVoiceConfirm(); $("#voiceState").textContent = msg; } $("#commandBtn").classList.remove("listening"); commandRec = null; },
  });
  if (!commandRec) $("#commandBtn").classList.remove("listening");
};
$("#voiceConfirmBtn").onclick = () => { const t = pendingVoiceCommand; clearVoiceConfirm(); if (t) runVoiceCommand(t); };
$("#voiceCancelBtn").onclick = () => clearVoiceConfirm("Voice command cancelled — nothing was run.");
let voiceCommandBusy = false;
async function runVoiceCommand(text) {
  if (voiceCommandBusy) return;
  voiceCommandBusy = true;
  try { await runVoiceCommandInner(text); }
  catch (e) { $("#voiceState").textContent = `Voice command failed: ${e.message}`; toast(e.message, true); }
  finally { voiceCommandBusy = false; }
}
async function runVoiceCommandInner(text) {
  const { command } = await api("/api/voice/command", { method: "POST", body: JSON.stringify({ text }) });
  $("#voiceState").textContent = `“${text}” → ${command.message}`;
  if (!command.recognized) { speak(command.message); return; }
  if (command.action === "switch-factory") { goFactory(command.factory); speak(command.message); }
  else if (command.action === "create-task") {
    await api("/api/missions", { method: "POST", body: JSON.stringify({ factory: "main-office", title: command.title.slice(0, 80), objective: command.title }) });
    await load(); speak(`Task created: ${command.title}`);
  } else if (command.action === "run-task") {
    const r = await api("/api/run-next", { method: "POST", body: JSON.stringify({ factory: "main-office" }) });
    await load(); speak(r.evidence?.summary || `Run finished: ${r.reason || "done"}`);
  } else if (command.action === "read-status") { readStatus(); }
  else if (command.action === "stop-reading") window.speechSynthesis?.cancel();
}
function speak(text, overrides = null) {
  if (!canSpeak) { const vs = $("#voiceState"); if (vs) vs.textContent = "Voice output not available in this browser."; toast("Voice output is not available in this browser.", true); return; }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(String(text).slice(0, 1200));
  const v = { ...voiceSettings(), ...(overrides || {}) };
  u.lang = v.lang; u.rate = v.rate; u.pitch = v.pitch;
  const voices = speechSynthesis.getVoices();
  const voice = voices.find((x) => x.voiceURI === v.voiceURI)
    || voices.find((x) => x.lang?.toLowerCase().startsWith(v.lang.slice(0, 2)));
  if (voice) u.voice = voice;
  const warn = $("#voiceUrduWarn");
  if (warn) warn.textContent = v.lang === "ur-PK" && !voices.some((x) => x.lang?.toLowerCase().startsWith("ur"))
    ? "This browser has no Urdu voice — Urdu text will sound odd in an English voice. An English summary works better." : "";
  // Chunk long text by sentence (browser TTS truncates long utterances).
  const chunks = String(text).slice(0, 4000).match(/[^.!?۔]+[.!?۔]*/g) || [String(text)];
  for (const c of chunks.map((x) => x.trim()).filter(Boolean)) {
    const part = new SpeechSynthesisUtterance(c.slice(0, 220));
    part.lang = v.lang; part.rate = v.rate; part.pitch = v.pitch; if (voice) part.voice = voice;
    speechSynthesis.speak(part);
  }
}
function readStatus() {
  const c = boardCounts();
  speak(`WAIS Studio. ${c.running} working, ${c.verify} waiting for verify, ${c.queued} queued, ${c.done} done.`);
}
// Voice settings UI: language select only (dictation + commands).
function renderVoiceSettings() {
  const support = $("#voiceSupport"); if (support) support.textContent = voiceSupportText();
  const dBtn = $("#dictateBtn"), cBtn = $("#commandBtn");
  const noListen = "Voice input is not available in this browser — typing works; try Chrome/Edge for dictation.";
  if (dBtn) { dBtn.disabled = !canListen; dBtn.title = canListen ? "" : noListen; }
  if (cBtn) { cBtn.disabled = !canListen; cBtn.title = canListen ? "" : noListen; }
  const ds = $("#dictateState");
  if (ds && !canListen && !ds.textContent) ds.textContent = noListen;
  const langEl = $("#voiceLang");
  if (langEl && document.activeElement !== langEl && !langEl.dataset.touched)
    langEl.value = voiceSettings().lang || "ur-PK";
}
const voiceLangEl = $("#voiceLang");
if (voiceLangEl) voiceLangEl.onchange = () => {
  voiceLangEl.dataset.touched = "1";
  act(async () => {
    await api("/api/settings/voice", { method: "POST", body: JSON.stringify({ scope: "global",
      voice: { ...voiceSettings(), lang: voiceLangEl.value } }) });
    await load();
  }, "Voice language saved.");
};
// Voice notes: MediaRecorder audio + browser-recognition transcript.
// Transcription is browser-only by design — no model quota is ever spent.
let noteRec = null;
async function toggleVoiceNote(missionId, btn) {
  if (noteRec) { noteRec.stop(); return; }
  if (!canRecord) { toast("Voice note recording is not available in this browser.", true); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { toast("Microphone permission denied — allow mic access to record a voice note.", true); return; }
  const chunks = []; const started = Date.now(); let transcript = "";
  const mr = new MediaRecorder(stream);
  mr.ondataavailable = (e) => chunks.push(e.data);
  mr.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop()); noteRec = null; btn.textContent = "Voice note"; btn.classList.remove("listening");
    const blob = new Blob(chunks, { type: mr.mimeType || "audio/webm" });
    const dataUrl = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
    try {
      const r = await api(`/api/missions/${missionId}/voice-notes`, { method: "POST", body: JSON.stringify({
        mime: blob.type, durationSec: Math.round((Date.now() - started) / 1000), transcript, dataUrl }) });
      if (r.storage?.includes("ephemeral")) $("#voiceState").textContent = "Voice note saved. Note: audio storage is ephemeral until DATABASE_URL (Postgres) is set.";
      await load();
    } catch (e) { toast(`Voice note save failed: ${e.message}`, true); }
  };
  noteRec = mr; mr.start(); btn.textContent = "Stop & save note"; btn.classList.add("listening");
  if (canListen) listenOnce({ lang: voiceLangValue(), onText: (t) => transcript = t, onState: () => {} });
}

// ---- Client projects --------------------------------------------------------
const crDrafts = {}; // change-request drafts survive the poll re-render
const PROJECT_STAGES = ["intake", "spec", "spec-approval", "build", "qa", "deploy-approval", "handover", "maintenance"];
// Mirror of the server push gate (qa+security+video+deploy verified +
// deploy approval) so the button can say exactly what is missing.
function pushMissingFor(ms, deployApproved, opts = {}) {
  const missing = [];
  if (!opts.specApproved) missing.push("spec approval");
  const codeMs = ms.filter((m) => m.factory === "code");
  if (!codeMs.some((m) => m.status === "done"))
    missing.push(`Code not verified${codeMs.length ? ` (${codeMs.map((m) => m.status).join(", ")})` : " (no mission)"}`);
  else if (!opts.hasCodeBody) missing.push("code artifact body missing (summary-only — regenerate the real file)");
  for (const factory of ["qa", "security", "video", "deploy"]) {
    const fms = ms.filter((m) => m.factory === factory);
    if (!fms.some((m) => m.status === "done"))
      missing.push(`${agentName(factory)} not verified${fms.length ? ` (${fms.map((m) => m.status).join(", ")})` : " (no mission)"}`);
  }
  if (!deployApproved) missing.push("deploy approval");
  return missing;
}
function handoverDraftLabel(p, done, total) {
  const draft = PROJECT_STAGES.indexOf(p.stage) < PROJECT_STAGES.indexOf("handover");
  return draft ? `DRAFT · ${done}/${total} done` : null;
}
// Repo-wide edit + PR review panel (static modal: poll re-renders of
// #projects can never wipe typed edits). Preview first; apply/post are
// explicit approved actions. Results via textContent only.
let repoProjectId = null;
function openRepoPanel(projectId) {
  const p = (state.projects || []).find((x) => x.id === projectId);
  if (!p?.github?.url) { toast("Push to GitHub first — repo edit unlocks after.", true); return; }
  repoProjectId = projectId;
  $("#repoTitle").textContent = `Repo & PR review — ${p.name}`;
  $("#repoMeta").textContent = `${p.github.owner}/${p.github.repo} · branch ${p.github.branch} · commit ${String(p.github.commitSha || "").slice(0, 12)}${p.github.pr ? ` · PR #${p.github.pr.number}` : " · no PR yet"}. Preview commits nothing; Apply/Post need your tap and are recorded as approved.`;
  $("#repoOut").textContent = "";
  $("#repoPanel").classList.remove("hidden");
  $("#repoPath").focus();
}
function closeRepoPanel() { $("#repoPanel").classList.add("hidden"); repoProjectId = null; }
$("#repoClose").onclick = closeRepoPanel;
$("#repoPanel").addEventListener("click", (e) => { if (e.target.id === "repoPanel") closeRepoPanel(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#repoPanel").classList.contains("hidden")) closeRepoPanel(); });
const repoEdits = () => [{ path: $("#repoPath").value.trim(), find: $("#repoFind").value, replace: $("#repoReplace").value }];
$("#repoPreviewEdit").onclick = (e) => act(async () => {
  const r = await api(`/api/projects/${repoProjectId}/repo-edit`, { method: "POST", body: JSON.stringify({ edits: repoEdits(), dryRun: true }) });
  $("#repoOut").textContent = JSON.stringify(r, null, 2); toast("Edit preview ready — nothing committed.");
}, null, e.currentTarget);
$("#repoApplyEdit").onclick = (e) => act(async () => {
  const r = await api(`/api/projects/${repoProjectId}/repo-edit`, { method: "POST", body: JSON.stringify({ edits: repoEdits(), approved: true }) });
  $("#repoOut").textContent = JSON.stringify(r, null, 2); await load();
  toast(`Edit committed ${String(r.commitSha || "").slice(0, 12)}${r.pr ? ` · PR #${r.pr.number}` : ""}`);
}, null, e.currentTarget);
$("#repoPreviewReview").onclick = (e) => act(async () => {
  const r = await api(`/api/projects/${repoProjectId}/pr-review`);
  $("#repoOut").textContent = r.body || JSON.stringify(r, null, 2);
  toast(`Review verdict ${r.verdict} — ${r.blockers} blocker(s), nothing posted.`, r.blockers > 0);
}, null, e.currentTarget);
$("#repoPostReview").onclick = (e) => act(async () => {
  const r = await api(`/api/projects/${repoProjectId}/pr-review`, { method: "POST", body: JSON.stringify({ submit: true, approved: true }) });
  $("#repoOut").textContent = r.body || JSON.stringify(r, null, 2);
  toast(`Review posted: ${r.verdict} on PR #${r.pr?.number}`);
}, null, e.currentTarget);

function renderProjects() {
  const el = $("#projects"); if (!el) return;
  el.querySelectorAll("[id^='cr-']").forEach((input) => { if (input.value) crDrafts[input.id.slice(3)] = { detail: input.value, kind: document.querySelector(`#crk-${CSS.escape(input.id.slice(3))}`)?.value || "bug" }; });
  if (!state.projects?.length) { el.innerHTML = '<p class="muted">No client projects yet — create the first one above.</p>'; return; }
  el.innerHTML = state.projects.map((p) => {
    const client = state.clients.find((c) => c.id === p.clientId);
    const allMs = state.missions.filter((m) => m.projectId === p.id);
    const ms = allMs.filter((m) => m.status !== "superseded");
    const supersededCount = allMs.length - ms.length;
    const done = ms.filter((m) => m.status === "done").length;
    const approved = (gate) => state.approvals?.some((a) => a.projectId === p.id && a.gate === gate);
    const deployApproved = approved("deploy");
    const ghConfigured = Boolean(state.settings?.githubConfigured);
    const blockedMs = ms.filter((m) => ["blocked", "failed"].includes(m.status) && (m.recoveryEligible || m.workerRepairEligible || m.workerBlocker || (m.requestCount || 0) < 2 || retryWaitMs(m.nextRetryAt)));
    const codeIds = new Set(ms.filter((m) => m.factory === "code" && m.status === "done").map((m) => m.id));
    const hasCodeBody = (state.artifacts || []).some((a) => a.hasContent && codeIds.has(a.missionId));
    const pushMissing = pushMissingFor(ms, deployApproved, { specApproved: approved("spec"), hasCodeBody });
    const pushReady = pushMissing.length === 0;
    const draftLabel = handoverDraftLabel(p, done, ms.length);
    const stageIdx = Math.max(0, PROJECT_STAGES.indexOf(p.stage));
    const STAGE_LABELS = { intake: "Intake", spec: "Spec", "spec-approval": "Approve spec", build: "Build", qa: "QA check", "deploy-approval": "Approve deploy", handover: "Handover", maintenance: "Maintenance" };
    const stepper = `<div class="pipeline-stepper" aria-label="Pipeline stage ${esc(STAGE_LABELS[p.stage] || p.stage)}">${PROJECT_STAGES.map((st, i) =>
      `<div class="pipe-step ${i < stageIdx ? "done" : i === stageIdx ? "current" : ""}"><div class="pipe-node" aria-hidden="true">${i < stageIdx ? "✓" : i + 1}</div>${esc(STAGE_LABELS[st] || st)}</div>`).join("")}</div>`;
    return `<div class="mission tilt-card"><strong>${esc(p.name)}</strong> <span class="badge">${esc(p.stage)}</span>${stepper}
      <small>${esc(client?.name || "")}${client?.business ? " · " + esc(client.business) : ""} · features: ${esc((p.intake?.features || []).join(", ") || "—")} · tasks ${done}/${ms.length} done${supersededCount ? ` · ${supersededCount} superseded duplicate(s) (recorded, not counted)` : ""} · spec ${approved("spec") ? "approved ✓" : "not approved"} · deploy ${approved("deploy") ? "approved ✓" : "not approved"}</small>
      <div class="acts">
        <button data-pipe="${p.id}" class="primary small">▶ Run pipeline</button>
        ${approved("spec") ? "" : `<button data-gate="${p.id}:spec">✓ Approve spec</button>`}
        ${approved("deploy") ? "" : `<button data-gate="${p.id}:deploy">✓ Approve deploy</button>`}
        <button data-github-push="${p.id}" class="primary small" ${pushReady ? "" : `disabled title="Push locked — missing: ${esc(pushMissing.join("; "))}"`}>⬆ Push to GitHub${pushReady && !ghConfigured ? " (dry-run preview)" : ""}</button>
        <button data-repo-panel="${esc(p.id)}" ${p.github?.url && ghConfigured ? "" : `disabled title="${p.github?.url ? "GitHub not configured on server" : "Push to GitHub first — repo edit unlocks after"}"`}>${p.github?.pr ? "Repo & PR review" : "Edit repo"}</button>
        <button data-report="${p.id}">Progress report</button>
        <button data-handover="${p.id}" ${draftLabel ? `title="Not final — project stage is ${esc(p.stage)}"` : ""}>Handover bundle${draftLabel ? ` (${draftLabel})` : ""}</button>
      </div>
      ${pushReady ? (ghConfigured ? '<small>GitHub configured ✓ — push auto-creates a private repo.</small>' : '<small>GitHub not configured — push is a dry-run preview, nothing is pushed.</small>') : `<small class="push-missing">Push locked — missing: ${esc(pushMissing.join("; "))}.</small>`}
      ${p.github?.url ? `<div class="ev">GitHub: <a href="${safeUrl(p.github.url)}" target="_blank" rel="noopener">${esc(p.github.owner || "")}/${esc(p.github.repo || "")}</a> · branch ${esc(p.github.branch || "")} · commit ${esc(String(p.github.commitSha || "").slice(0, 12))}${p.github.pr ? ` · <a href="${safeUrl(p.github.pr.url)}" target="_blank" rel="noopener">PR #${esc(p.github.pr.number)} (${esc(p.github.pr.state || "open")})</a>` : ""}</div>` : ""}
      ${p.github?.prError ? `<div class="err">PR could not be created: ${esc(p.github.prError)} — the repo/branch is pushed; create the PR manually on GitHub.</div>` : ""}
      ${blockedMs.map((m) => { const wait = retryWaitMs(m.nextRetryAt);
        const ctl = m.workerBlocker?.kind === "human-decision"
          ? `<br><span class="decision-needed">Decision needed: ${esc(m.workerBlocker.decision)} — use the ${esc(m.workerBlocker.control)}</span>`
          : m.workerRepairEligible && m.workerBlocker?.kind === "repair"
            ? ` <button data-worker-repair-project="${m.id}" class="primary small">Repair &amp; requeue (${m.workerRepairCount || 0}/${m.workerRepairCap || 2})</button>`
            : ` <button data-recover-project="${m.id}" class="primary small" ${wait ? `disabled title="Provider backoff — ${esc(retryCountdown(m.nextRetryAt))}"` : ""}>${wait ? `Retry at ${new Date(m.nextRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Recover &amp; run"}</button>`;
        return `<div class="ev">⚠ ${esc(agentName(m.factory))} blocked: ${esc(String(m.blockedReason || "").slice(0, 160))}${wait ? `<br><span class="retry-line">waiting: provider retry at ${esc(m.nextRetryAt)} · retry ${m.providerRetryCount || 0}/${m.providerRetryCap || 6} · ${esc(retryCountdown(m.nextRetryAt))}</span>` : ""}${ctl}</div>`; }).join("")}
      <div class="voice-row"><input id="cr-${p.id}" placeholder="Change request — bug or new feature detail" aria-label="Change request detail" value="${esc(crDrafts[p.id]?.detail || "")}">
      <select id="crk-${p.id}" aria-label="Change request kind">${["bug", "feature", "improvement"].map((k) => `<option value="${k}" ${crDrafts[p.id]?.kind === k ? "selected" : ""}>${k}</option>`).join("")}</select>
      <button data-cr="${p.id}">+ Change request</button></div>
    </div>`;
  }).join("");
  el.querySelectorAll("[id^='cr-']").forEach((input) => input.oninput = () => { crDrafts[input.id.slice(3)] = { detail: input.value, kind: document.querySelector(`#crk-${CSS.escape(input.id.slice(3))}`)?.value || "bug" }; });
  const out = (obj, title = "Project output") => {
    const wrap = $("#projectOutWrap"); wrap.classList.remove("hidden");
    $("#projectOutTitle").textContent = title;
    $("#projectOutSummary").textContent = obj?.label || obj?.nextAction || obj?.summary || obj?.stage
      ? [obj.label, obj.stage && `Stage: ${obj.stage}`, obj.summary, obj.nextAction && `Next: ${obj.nextAction}`].filter(Boolean).join(" · ")
      : "Details are in the Raw JSON below — tap ✕ Close to hide.";
    $("#projectOut").textContent = JSON.stringify(obj, null, 1);
    wrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  el.querySelectorAll("[data-pipe]").forEach((b) => b.onclick = () => act(async () => {
    toast("Pipeline step — one mission, then your verify…");
    const r = await api(`/api/projects/${b.dataset.pipe}/run-pipeline`, { method: "POST", body: JSON.stringify({ step: true }) });
    await load(); out(r, "Pipeline step"); toast(r.nextAction || r.steps?.[r.steps.length - 1] || "Pipeline step done.");
  }));
  el.querySelectorAll("[data-gate]").forEach((b) => b.onclick = () => act(async () => {
    const [pid, gate] = b.dataset.gate.split(":");
    await api(`/api/projects/${pid}/approve`, { method: "POST", body: JSON.stringify({ gate }) }); await load();
  }, "Gate approved. Run pipeline to continue."));
  el.querySelectorAll("[data-github-push]").forEach((b) => b.onclick = () => act(async () => {
    const scope = `github-push:${b.dataset.githubPush}`;
    const r = await api(`/api/projects/${b.dataset.githubPush}/github-push`, { method: "POST", body: JSON.stringify({ idempotencyKey: actionKey(scope) }) });
    clearActionKey(scope);
    await load(); out(r, r.dryRun ? "GitHub push — dry-run preview" : "GitHub push — done");
    toast(r.dryRun ? (r.note || "Dry-run preview — nothing pushed.") : `Pushed to ${r.owner}/${r.repo} · commit ${String(r.commitSha || "").slice(0, 12)}${r.pr ? ` · PR #${r.pr.number} (${r.pr.state || "open"})` : r.prError ? ` · PR failed: ${r.prError}` : ""}`, Boolean(r.prError));
  }, null, b));
  el.querySelectorAll("[data-repo-panel]").forEach((b) => b.onclick = () => openRepoPanel(b.dataset.repoPanel));
  el.querySelectorAll("[data-recover-project]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.recoverProject, { modelId: "flash-lite-3-5" }), null, b));
  el.querySelectorAll("[data-worker-repair-project]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.workerRepairProject, { workerRepair: true }), null, b));
  el.querySelectorAll("[data-report]").forEach((b) => b.onclick = () => act(async () => out(await api(`/api/projects/${b.dataset.report}/report`), "Progress report"), null, b));
  el.querySelectorAll("[data-handover]").forEach((b) => b.onclick = () => act(async () => { const r = await api(`/api/projects/${b.dataset.handover}/handover`); out(r, r.draft ? `Handover bundle — ${r.label || "DRAFT"}` : "Handover bundle"); }, null, b));
  el.querySelectorAll("[data-cr]").forEach((b) => b.onclick = () => act(async () => {
    const detail = document.querySelector(`#cr-${CSS.escape(b.dataset.cr)}`).value.trim();
    if (!detail) { toast("Write the change request detail first.", true); return; }
    const kind = document.querySelector(`#crk-${CSS.escape(b.dataset.cr)}`).value;
    await api(`/api/projects/${b.dataset.cr}/change-requests`, { method: "POST", body: JSON.stringify({ kind, detail }) });
    delete crDrafts[b.dataset.cr]; document.querySelector(`#cr-${CSS.escape(b.dataset.cr)}`).value = ""; await load(); toast("Change request added — work + regression QA missions queued.");
  }));
}
$("#projectForm").onsubmit = (e) => {
  e.preventDefault();
  act(async () => {
    await api("/api/projects", { method: "POST", body: JSON.stringify({
      clientName: $("#clientName").value, business: $("#clientBusiness").value,
      projectName: $("#projectName").value, intake: { features: $("#projectFeatures").value } }) });
    e.target.reset(); await load(); toast("Client project created — Run pipeline to start the spec mission.");
  });
};

const projectOutCloseBtn = $("#projectOutClose");
if (projectOutCloseBtn) projectOutCloseBtn.onclick = () => $("#projectOutWrap")?.classList.add("hidden");

// ---- Butter-smooth UI (2026-12-27): theme, palette, status, diff render --
// Patterns: Claude calm, ChatGPT composer, Gemini status, Linear dim
// chrome, Raycast Cmd+K, Apple/Material labelled nav. Local only.
function setStatusLine(text, working = false) {
  const line = $("#statusLine"), t = $("#statusText");
  if (!line || !t) return;
  t.textContent = text; line.classList.toggle("working", Boolean(working));
}
function updateStatusLine() {
  if (!state) return;
  const c = boardCounts(); // same numbers as the board columns
  if (c.running) setStatusLine(`Working… ${c.running} task${c.running > 1 ? "s" : ""} running`, true);
  else if (c.verify) setStatusLine(`Done — ${c.verify} result${c.verify > 1 ? "s" : ""} waiting for your verify`);
  else if (c.blocked) setStatusLine(`${c.blocked} task${c.blocked > 1 ? "s" : ""} blocked — the card shows why, with recovery`);
  else setStatusLine("Ready");
}
// Diff-before-DOM-write: unchanged poll = zero DOM writes (no scroll jump,
// no selection loss). Signature excludes static catalogue payload.
let lastRenderSig = "";
function renderIfChanged() {
  // Signature = server ETag (content hash) + local UI inputs. Was
  // JSON.stringify(whole state) every changed poll — real CPU/battery
  // cost on a low-end phone with 200 missions. ETag changes exactly
  // when server content changes; filter/tab/submissions are local.
  const sig = (globalThis.__stateEtag || JSON.stringify(state || {})) + "|" + current + "|" + activeTab + "|" + ($("#boardFilter")?.value || "") + "|" + JSON.stringify(localSubmissions);
  if (sig === lastRenderSig && !$("#app").classList.contains("hidden")) { updateStatusLine(); return; }
  if (renderDeferredForFocus && document.activeElement?.closest?.("#board, #projects, #agentKeys, #previewModal")) return; // keep sig: next poll renders
  lastRenderSig = sig;
  if (document.hidden) render(); else requestAnimationFrame(() => render());
}
// Theme: system by default, manual toggle remembered on this device.
function applyTheme(t) {
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}
try { applyTheme(localStorage.getItem("waisTheme") || ""); } catch {}
const themeBtn = $("#themeBtn");
if (themeBtn) themeBtn.onclick = () => {
  const darkNow = document.documentElement.dataset.theme === "dark"
    || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  const next = darkNow ? "light" : "dark";
  applyTheme(next);
  try { localStorage.setItem("waisTheme", next); } catch {}
  toast(next === "dark" ? "Dark theme" : "Light theme");
};
// Starter chips fill composer (never auto-send).
document.querySelectorAll("[data-starter]").forEach((b) => b.onclick = () => {
  const el = $("#missionObjective"); if (!el) return;
  el.value = b.dataset.starter; saveDraft(); el.focus();
  el.setSelectionRange(el.value.length, el.value.length);
});
// Command palette: local fuzzy, no network per keystroke (Raycast).
let paletteSel = 0, paletteItems = [];
function paletteAll() {
  return [
    { label: "Studio — give a task", hint: "section", run: () => { setActiveTab("work"); $("#missionObjective")?.focus(); } },
    { label: "New task", hint: "action", run: () => { setActiveTab("work"); $("#missionObjective")?.focus(); } },
    { label: "Projects", hint: "section", run: () => setActiveTab("projects") },
    { label: "Settings", hint: "section", run: () => setActiveTab("setup") },
    { label: "Toggle theme", hint: "action", run: () => themeBtn?.click() },
  ];
}
function fuzzy(q, text) {
  q = q.toLowerCase(); text = text.toLowerCase();
  if (!q) return true;
  let i = 0; for (const c of text) if (c === q[i]) i++;
  return i >= q.length;
}
function renderPalette() {
  const q = $("#paletteInput").value.trim();
  paletteItems = paletteAll().filter((x) => fuzzy(q, x.label + " " + x.hint)).slice(0, 12);
  paletteSel = Math.min(paletteSel, Math.max(0, paletteItems.length - 1));
  $("#paletteList").innerHTML = paletteItems.length
    ? paletteItems.map((x, i) => `<button type="button" class="palette-item ${i === paletteSel ? "sel" : ""}" data-pal="${i}" role="option" aria-selected="${i === paletteSel}">${esc(x.label)}<small>${esc(x.hint)}</small></button>`).join("")
    : '<p class="muted" style="padding:12px">No match</p>';
  document.querySelectorAll("[data-pal]").forEach((b) => b.onclick = () => runPalette(Number(b.dataset.pal)));
}
function openPalette() {
  const p = $("#palette"); if (!p) return;
  p.classList.remove("hidden"); requestAnimationFrame(() => p.classList.add("open"));
  paletteSel = 0; $("#paletteInput").value = ""; renderPalette(); $("#paletteInput").focus();
}
function closePalette() {
  const p = $("#palette"); if (!p) return;
  p.classList.remove("open"); setTimeout(() => p.classList.add("hidden"), 160);
}
function runPalette(i) { const item = paletteItems[i]; closePalette(); if (item) item.run(); }
const paletteBtn = $("#paletteBtn"); if (paletteBtn) paletteBtn.onclick = openPalette;
const paletteEl = $("#palette");
if (paletteEl) {
  paletteEl.addEventListener("click", (e) => { if (e.target === paletteEl) closePalette(); });
  $("#paletteInput").addEventListener("input", () => { paletteSel = 0; renderPalette(); });
  $("#paletteInput").addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); paletteSel = Math.min(paletteSel + 1, paletteItems.length - 1); renderPalette(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); paletteSel = Math.max(paletteSel - 1, 0); renderPalette(); }
    else if (e.key === "Enter") { e.preventDefault(); runPalette(paletteSel); }
    else if (e.key === "Escape") closePalette();
  });
}
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openPalette(); }
});
// Latest pill: never yank scroll while reading; offer jump instead.
let scrollTick = false;
window.addEventListener("scroll", () => {
  if (scrollTick) return; scrollTick = true;
  requestAnimationFrame(() => {
    scrollTick = false;
    const btn = $("#latestBtn"); if (!btn) return;
    const away = document.documentElement.scrollHeight - (scrollY + innerHeight);
    btn.classList.toggle("show", away > 700 && activeTab === "work");
  });
}, { passive: true });
const latestBtn = $("#latestBtn");
if (latestBtn) latestBtn.onclick = () => scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });

// ---- 3D tilt + hero parallax (transform only, rAF-throttled) ----
// Disabled on touch and reduced-motion; hover-capable pointers only.
(function initTilt3d() {
  const fine = window.matchMedia("(hover:hover) and (pointer:fine)");
  const reduced = window.matchMedia("(prefers-reduced-motion:reduce)");
  if (!fine.matches || reduced.matches) return;
  let raf = 0, target = null, lastEvent = null;
  const apply = () => {
    raf = 0;
    if (!target || !lastEvent) return;
    const r = target.getBoundingClientRect();
    const x = (lastEvent.clientX - r.left) / r.width - .5;
    const y = (lastEvent.clientY - r.top) / r.height - .5;
    target.style.transform = `perspective(900px) rotateX(${(-y * 5).toFixed(2)}deg) rotateY(${(x * 6).toFixed(2)}deg) translateY(-2px)`;
  };
  document.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse" && e.pointerType !== "pen") return;
    const card = e.target.closest?.(".tilt-card");
    if (target && target !== card) { target.classList.remove("tilting"); target.style.transform = ""; }
    target = card || null; lastEvent = e;
    if (target) { target.classList.add("tilting"); if (!raf) raf = requestAnimationFrame(apply); }
    const hero = document.querySelector(".simple-hero");
    if (hero && !document.hidden) {
      hero.style.setProperty("--par-x", `${((e.clientX / innerWidth) - .5) * 14}px`);
      hero.style.setProperty("--par-y", `${((e.clientY / innerHeight) - .5) * 10}px`);
    }
  }, { passive: true });
  document.addEventListener("pointerleave", () => {
    if (target) { target.classList.remove("tilting"); target.style.transform = ""; target = null; }
  }, true);
})();
