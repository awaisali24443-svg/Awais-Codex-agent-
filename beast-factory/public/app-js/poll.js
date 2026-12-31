// WAIS Studio — state polling cadence, wake-up refresh, stuck-team auto-resume.
import { state } from "./state.js";
import { api, toast } from "./api.js";
import { load, setRenderDeferredForFocus } from "./load.js";
import { leaseExpired } from "./missions.js";
import { noteRec } from "./voice.js";

// State polling cadence: fast only while something is running/verify.
function pollDelayMs(st) {
  const ms = st?.missions || [];
  return ms.some((m) => m.liveThinking?.live) ? 2000
    : ms.some((m) => m.submission?.state === "planning") ? 3000
    : ms.some((m) => m.status === "running") ? 2500
    : ms.some((m) => m.status === "verify") ? 15000 : 60000;
}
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
  // Editable only: BUTTON focus after every tap deferred polls forever (F7).
  const editing = inRerendered && (["INPUT", "TEXTAREA", "SELECT"].includes(ae.tagName) || ae.isContentEditable);
  setRenderDeferredForFocus(Boolean(editing));
  // Still fetch: load() notes waiting only on real fresh data, clears on 304.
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

// Leaving the edited card refreshes at once (no 60s idle-poll warning).
document.addEventListener("focusout", () => {
  setTimeout(() => {
    const ae = document.activeElement;
    const editing = ae?.closest?.("#board, #projects, #agentKeys, #previewModal")
      && (["INPUT", "TEXTAREA", "SELECT"].includes(ae.tagName) || ae.isContentEditable);
    if (!editing && state) { setRenderDeferredForFocus(false); schedulePoll(0); }
  }, 0);
});

export { maybeAutoResume, pollDelayMs, schedulePoll };
