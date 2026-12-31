// WAIS Studio — composer: submission cards, draft preservation, submit queue.
import { $, DRAFT_KEY, esc, state } from "./state.js";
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
let draftFactory = null;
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
$("#missionObjective").addEventListener("input", saveDraft);
$("#missionObjective").addEventListener("keydown", (e) => {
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
  if (!objective) { toast("Write the task first.", true); return; }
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
    toast(`Queued — “${row.title}” will send right after the current task finishes.`);
    return promise;
  }
  return runSubmit(entry);
}
async function runSubmit(entry) {
  submitInFlight = entry;
  try { await submitObjectiveInner(entry.row); }
  catch (e) { toast(e.message || "Submission failed — see the error card below.", true); }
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
    // Clear the composer ONLY if it still holds this objective: a Retry
    // of an old error card (or a slow send) must not wipe a different
    // draft typed meanwhile, in the textarea or in saved-draft storage.
    if (String($("#missionObjective")?.value || "").trim() === objective) { form?.reset(); clearDraft(); }
    await load();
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

export { clearDraft, draftFactory, localSubmissions, removeSubmission, restoreDraft, saveDraft,
  submissionCardsHtml, submitObjective, upsertSubmission };
