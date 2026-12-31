// Awais Codex — composer: submission cards, draft preservation, submit queue.
import { $, DRAFT_KEY, esc, isLoggedOut, state } from "./state.js";
import { api, toast } from "./api.js";
import { setStatusLine, updateStatusLine } from "./chrome.js";
import { load } from "./load.js";
import { requeueAndRun, runMissionById } from "./missions.js";
import { render } from "./render.js";
import { clearVoiceConfirm } from "./voice.js";

// ---- submission cards: NEVER silent (2026-12-28 Noor Coffee fail) ----
// Optimistic pending card the instant Send is tapped; it resolves to the
// real mission card, or stays as a persistent error card (reason +
// Retry + Dismiss), saved in localStorage so poll/reload cannot erase it.
const SUBMISSIONS_KEY = "waisSubmissions";
let localSubmissions = (() => {
  try {
    const rows = JSON.parse(localStorage.getItem(SUBMISSIONS_KEY) || "[]");
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => r && typeof r === "object" && r.id && typeof r.objective === "string" && r.objective)
      .map((r) => r.state === "pending" && r.missionId
      ? null // server confirmed it: the real card carries the outcome, no duplicate
      : r.state === "pending"
      ? { ...r, state: "error", error: "Sending was interrupted before Awais Codex confirmed your task. Retry — if it was already saved, Awais Codex will find that same task." }
      : r).filter((r) => r && r.id && r.objective);
  } catch { return []; }
})();
function saveSubmissions() {
  if (isLoggedOut()) return; // never re-persist submissions after logout teardown
  // Error cards are the only record of a failed send: a plain slice(-10)
  // silently discarded them. Keep every error card (newest 50) plus the
  // newest other rows, 60 total.
  const errors = localSubmissions.filter((r) => r.state === "error").slice(-50);
  const rest = localSubmissions.filter((r) => r.state !== "error").slice(-Math.max(0, 60 - errors.length));
  const keep = new Set([...errors, ...rest]);
  try { localStorage.setItem(SUBMISSIONS_KEY, JSON.stringify(localSubmissions.filter((r) => keep.has(r)))); } catch {}
}
function upsertSubmission(row) {
  if (isLoggedOut()) return; // an in-flight submit finishing after logout adds nothing back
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
    ? `<article class="mission submission-card" data-status="running" aria-busy="true" aria-label="Sending task: ${esc(r.title)}"><div class="m-title"><strong>${esc(r.title)}</strong> <span class="badge warn">Sending</span></div><div class="objective">${esc(r.objective)}</div><p class="mission-status" role="status"><span class="think-dot" aria-hidden="true"></span>Sending your task — planning starts as soon as Awais Codex confirms it.</p></article>`
    : `<article class="mission submission-card" data-status="failed" aria-label="Task not sent: ${esc(r.title)}"><div class="m-title"><strong>${esc(r.title)}</strong> <span class="badge bad">Not sent</span></div><div class="objective">${esc(r.objective)}</div><p class="err" role="alert">${esc(r.error || "Your task could not be sent. Please retry.")}</p><div class="acts"><button type="button" class="primary small" data-sub-retry="${esc(r.id)}" aria-label="Retry sending: ${esc(r.title)}">Retry</button><button type="button" data-sub-dismiss="${esc(r.id)}" aria-label="Dismiss failed task: ${esc(r.title)}">Dismiss</button></div></article>`
  ).join("");
}
let draftFactory = null;
// One composer draft (localStorage) following the user across sections
// — deliberately not per-factory (existing tests pin this). Poll
// re-renders never touch the textarea.
function draftKey(slug) { return DRAFT_KEY; } // one draft, follows the user
function updateDraftCount() {
  const el = $("#missionObjective"), c = $("#draftCount");
  if (el && c) c.textContent = `${el.value.length.toLocaleString()} / ${(el.maxLength || 4000).toLocaleString()} characters`;
}
function saveDraft() {
  const el = $("#missionObjective"); if (!el) return;
  if (!isLoggedOut()) // never re-persist a draft after logout teardown
    try { el.value ? localStorage.setItem(DRAFT_KEY, el.value) : localStorage.removeItem(DRAFT_KEY); } catch {}
  updateDraftCount();
}
function restoreDraft(slug) {
  const el = $("#missionObjective"); if (!el) return;
  if (el.value) saveDraft(); // never lose typed text; never wipe stored draft
  draftFactory = slug;
  // A storage read failure must not wipe text already in the box.
  try { el.value = localStorage.getItem(DRAFT_KEY) || localStorage.getItem(`beastDraft:${slug}`) || el.value || ""; } catch {}
  updateDraftCount();
}
function clearDraft() {
  try { localStorage.removeItem(DRAFT_KEY); if (draftFactory) localStorage.removeItem(`beastDraft:${draftFactory}`); } catch {}
  updateDraftCount();
}
$("#missionObjective")?.addEventListener("input", saveDraft);
$("#missionObjective")?.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); submitObjective(null); }
});
// One submit = one visible outcome: pending card -> real card, or a
// persistent error card with reason + Retry. Same idempotency key on
// retry, so a timeout-after-save finds the same mission, never a copy.
let submitInFlight = null; // {objective, row, promise, settle} currently sending
const submitQueue = []; // distinct objectives waiting their turn, each with its own idempotency key
async function submitObjective(existing) {
  // Snapshot the objective NOW: a queued submission must send what was
  // submitted, not whatever the composer holds when its turn comes.
  const objective = String(existing?.objective || $("#missionObjective")?.value || "").trim();
  if (!objective) { toast("Write your task first.", true); return; }
  const row = existing || { id: `submit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    title: objective.slice(0, 80), objective, at: new Date().toISOString() };
  const dupe = [submitInFlight, ...submitQueue].find((s) => s && s.objective === objective);
  if (dupe) return dupe.promise; // same objective: second tap joins the first, never a second task/key
  let settle; const promise = new Promise((res) => { settle = res; });
  const entry = { objective, row, promise, settle };
  if (submitInFlight) {
    // A DIFFERENT task while one is sending: queue it visibly instead of
    // silently joining (and vanishing into) the in-flight submission.
    submitQueue.push(entry);
    upsertSubmission({ ...row, state: "pending", error: null });
    toast(`Queued — “${row.title}” sends next.`);
    return promise;
  }
  return runSubmit(entry);
}
async function runSubmit(entry) {
  submitInFlight = entry;
  try { await submitObjectiveInner(entry.row); }
  catch (e) { toast(e.message || "Your task was not sent — see the card below.", true); }
  finally {
    if (submitInFlight === entry) submitInFlight = null;
    entry.settle();
    const next = submitQueue.shift();
    if (next) runSubmit(next); // queued distinct objective sends next, own key intact
  }
  return entry.promise;
}
async function submitObjectiveInner(existing) {
  const objective = String(existing?.objective || $("#missionObjective")?.value || "").trim();
  if (!objective) { toast("Write your task first.", true); return; }
  const row = existing || { id: `submit-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    title: objective.slice(0, 80), objective, at: new Date().toISOString() };
  const form = $("#missionForm");
  // Lock the REAL Send button by id — the old selector picked the hidden
  // voice-confirm button (first button.primary in the form), so Send was
  // never locked and double-taps created duplicate submissions.
  const btn = $("#sendBtn");
  // No busy early-return: submitObjective's queue serializes sends, and
  // returning here left a queued row's pending card stuck forever.
  if (btn) { btn.dataset.busy = "1"; btn.disabled = true; btn.dataset.label = btn.textContent; btn.textContent = "Sending…"; btn.setAttribute?.("aria-busy", "true"); }
  const filter = $("#boardFilter"); if (filter) filter.value = ""; // never hide the new card behind search
  if (typeof clearVoiceConfirm === "function") clearVoiceConfirm(); // no stale voice Confirm beside a typed submit
  setStatusLine("Sending your task…", true);
  upsertSubmission({ ...row, state: "pending", error: null });
  $("#board")?.scrollIntoView({ behavior: "smooth", block: "start" });
  let missionId = row.missionId || null;
  try {
    const r = await api("/api/missions", { method: "POST", body: JSON.stringify({
      factory: "main-office", title: row.title, objective, idempotencyKey: row.id }) });
    missionId = r.mission?.id || missionId;
    if (!missionId) throw new Error("Awais Codex did not confirm your task — please retry.");
    upsertSubmission({ ...row, state: "pending", missionId });
    // Clear the composer ONLY if it still holds this objective: a Retry
    // of an old error card (or a slow send) must not wipe a different
    // draft typed meanwhile, in the textarea or in saved-draft storage.
    if (String($("#missionObjective")?.value || "").trim() === objective) { form?.reset(); clearDraft(); }
    await load();
    if (state?.missions.some((m) => m.id === missionId)) removeSubmission(row.id); // real card replaces submitting card
    // Server confirmed the mission: Send/queue unlock NOW (finally
    // below). Planning wait (up to 14x5s) + run (up to ~65s) continue
    // in the background — they used to lock Send for minutes, making
    // queueing a second task via Send unreachable.
    void (async () => {
      let mission = state?.missions.find((m) => m.id === missionId) || r.mission;
      for (let i = 0; mission?.submission?.state === "planning" && i < 14; i++) {
        await new Promise((res) => setTimeout(res, 5000)); await load().catch(() => {});
        mission = state?.missions.find((m) => m.id === missionId) || mission;
      }
      if (mission?.status === "queued" && mission?.submission?.state !== "planning") await runMissionById(missionId);
      else if (mission?.status === "queued") toast(`Planning is taking a little longer — “${mission?.title || row.title}” will continue on its own. No action needed.`);
      else if (["blocked", "failed"].includes(mission?.status)) await requeueAndRun(missionId);
      else toast(`Task added — “${mission?.title || row.title}” (${mission?.status || "queued"}).`);
      removeSubmission(row.id); // real card now carries the outcome
      await load().catch(() => {});
    })().catch((e) => toast(e.message || "Your task was saved but could not start — open its card to run it.", true));
  } catch (e) {
    // Timeout/network reconcile first: server may have saved/planned/run
    // the task after the browser gave up. A found card is NOT a failure
    // and must not invite a duplicate Retry.
    let loadErr = null;
    await load().catch((err) => { loadErr = err; });
    // Match ONLY by mission id / idempotency key. Matching any recent
    // same-objective mission claimed an older identical task as this
    // send's success and silently dropped a legitimate repeat.
    const found = state?.missions.find((m) => (missionId && m.id === missionId) || m.idempotencyKey === row.id);
    if (found) {
      removeSubmission(row.id);
      toast(`Task saved — “${found.title}” is ${found.status} and will continue on its own. No retry needed.`);
    } else {
      // Visible forever until Retry/Dismiss — never a vanishing toast only.
      const authNote = (e.status === 401 || loadErr?.status === 401)
        ? " Your session expired — log in again, then Retry." : "";
      upsertSubmission({ ...row, state: "error", missionId,
        error: `${e.message || "Your task could not be sent."}${authNote}${e.requestId ? ` (request ${e.requestId})` : ""}` });
      toast(e.message || "Your task was not sent — see the card below.", true);
    }
  } finally {
    if (btn) { delete btn.dataset.busy; btn.disabled = false; btn.removeAttribute?.("aria-busy"); btn.textContent = btn.dataset.label || "Send"; }
    updateStatusLine();
  }
}
const missionFormEl = $("#missionForm");
if (missionFormEl) missionFormEl.onsubmit = (e) => { e.preventDefault(); submitObjective(null); };
// Logout/expiry: clear in-memory submission cards + queued sends too,
// not just localStorage, so nothing re-renders for the next login.
document.addEventListener("wais:logout", () => {
  localSubmissions = [];
  while (submitQueue.length) submitQueue.shift().settle();
  clearDraft();
  const el = $("#missionObjective"); if (el) el.value = "";
  updateDraftCount();
});

export { clearDraft, draftFactory, localSubmissions, removeSubmission, restoreDraft, saveDraft,
  submissionCardsHtml, submitObjective, upsertSubmission };
