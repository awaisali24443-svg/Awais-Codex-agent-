// Server-side supervisor tick (split from src/server.js).
import { isLeaseExpired, isPlanningMission, isStalePlanning, recoveryEligible } from "../../modules/missions/backend.js";
import { runOrchestration } from "../../modules/orchestration/backend.js";
import { redactSecrets } from "../../modules/security/backend.js";
import { redactDbError } from "../../modules/storage/backend.js";
import { archiveStaleRoots, selectSupervisorCandidate } from "../../modules/supervisor/backend.js";
import { ensureStudioProjectsForFinishedRoots, isStudioLinkedRoot } from "../../modules/pipeline/projects.js";
import { runMission, runNext } from "../../modules/workers/backend.js";
import { isServerless } from "./http-helpers.js";

const MAX_TIMER_MS = 2_147_483_647; // setTimeout overflow ceiling
const clampMs = (v, fallback, min = 0) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_TIMER_MS, Math.max(min, n)) : fallback;
};

export function createSupervisor(ctx) {
  const { store, env, fetchImpl, engine, broadcast, planMission, planningInFlight,
    storageStatus, storageProbe, noteStorageError, noteStorageOk } = ctx;
  // Server-side supervisor tick (Railway long-lived process): planning,
  // orchestration resume and stale sandbox polling continue with NO open
  // tab. One window at a time; fresh roots first; stale roots archived
  // (superseded, data preserved) so old work cannot fill the claim cap.
  let supervisorTimer = null, supervisorTickInFlight = null, supervisorFailures = 0;
  let supervisorStarted = false, supervisorStopped = false;
  let drainTimer = null, drainWindows = 0, drainFailures = 0, drainLastKey = null;
  // A window that outlives its deadline keeps running underneath (the
  // work cannot be cancelled safely); remember its mission so archiving
  // and candidate selection never treat it as dead while it is live.
  const windowInFlight = new Set();
  // Per-candidate failure cooldown: a candidate whose window keeps
  // failing (ok:false / throw / timeout) must not re-execute — and
  // re-spend quota — on every ~5s tick or every submit-kicked tick.
  const candidateCooldown = new Map(); // missionId -> { failures, nextAt }

  const supervisorEnabled = () => !isServerless(env) && env.BEAST_SUPERVISOR !== "off";
  const supervisorRunning = () => supervisorEnabled() && supervisorStarted && !supervisorStopped;
  const tickEveryMs = () => clampMs(env.BEAST_SUPERVISOR_TICK_MS, 15000, 1000);
  // Window deadline: orchestration already caps itself (240s long-lived /
  // 52s serverless) and planning ~55s, but a hung plan/run/poll with no
  // module timeout must not starve every other mission forever.
  const windowDeadlineMs = () => clampMs(env.BEAST_SUPERVISOR_WINDOW_MS,
    isServerless(env) ? 58_000 : 300_000, 1000);
  const backoffMs = (failures) => Math.min(60_000, tickEveryMs() * (2 ** Math.min(failures, 4)));

  async function flushOrError() {
    try { await store.flush?.(); return null; }
    catch (e) { noteStorageError?.(e); return e; }
  }
  const storageWait = (archived, candidate, error) => ({ ok: false, archived,
    candidate: candidate ? { id: candidate.mission.id, reason: candidate.reason } : null,
    reason: "storage_wait", degraded: true, ready: storageStatus().ready,
    nextProbeAt: storageStatus().nextProbeAt,
    error: redactDbError(error, env.DATABASE_URL) });

  async function executeMissionWindow(missionId) {
    let mission = store.get("missions", missionId);
    if (!mission) return { ok: false, reason: "mission_not_found" };
    // Never resurrect archived/terminal work (archiving may have landed
    // between candidate selection and this window).
    if (mission.archivedAt || ["superseded", "done", "verify"].includes(mission.status))
      return { ok: true, reason: "nothing_due", mission };
    if (isPlanningMission(mission)) {
      if (!isStalePlanning(mission) && planningInFlight.has(mission.id))
        return { ok: true, reason: "planning_in_progress", mission };
      const planned = await planMission(mission, { requestedFactory: mission.factory,
        objective: typeof mission.objective === "string" ? mission.objective : "",
        context: typeof mission.context === "string" ? mission.context : "" });
      if (planned?.storageWait) return { ok: true, reason: "storage_wait", mission: planned.mission };
      if (planned?.inFlight) return { ok: true, reason: "planning_in_progress", mission: planned.mission };
      if (!planned?.mission) return { ok: false, reason: "planning_failed", mission };
      if (planned.error || planned.deleted)
        return { ok: false, reason: "planning_failed", mission: planned.mission, error: planned.error || null };
      // Re-read: the mission may have been archived/deleted while planning.
      mission = store.get("missions", missionId) || planned.mission;
      if (mission.archivedAt || ["superseded", "done", "verify"].includes(mission.status))
        return { ok: true, reason: "nothing_due", mission };
    }
    if (mission.plan?.steps?.length >= 3 && (!mission.projectId || isStudioLinkedRoot(store, mission))
      && mission.orchestration?.state !== "done"
      && ["queued", "running", "blocked"].includes(mission.status)) {
      // Blocked is stable (Phase0): server auto-resume only for due waits
      // (gate repair / nextResumeAt reached); terminal blocks wait for
      // the owner's manual Run instead of looping every tick.
      const orch = mission.orchestration;
      const gateRepairDue = orch?.steps?.some((st) => st.gateRepair && ["pending", "running"].includes(st.status));
      const waitDue = orch?.nextResumeAt && Date.parse(orch.nextResumeAt) <= Date.now();
      if ((mission.status === "blocked" || orch?.state === "blocked") && !gateRepairDue && !waitDue)
        return { ok: true, reason: "blocked_stable", mission };
      return runOrchestration(engine, mission.id, { runMission, env, fetchImpl, deadlineMs: isServerless(env) ? 52000 : 240000 });
    }
    if (["blocked", "failed"].includes(mission.status) && recoveryEligible(mission))
      mission = engine.requeueMission(mission.id, {}) || mission;
    if (mission.status === "queued" || isLeaseExpired(mission))
      return runNext(engine, { missionId: mission.id, env, fetchImpl });
    return { ok: true, reason: "nothing_due", mission };
  }

  // Run one window under a deadline. On timeout the tick reports failure
  // (so scheduling backs off and other candidates get a turn); the
  // underlying work is fenced by planningInFlight / engine.inFlight /
  // orchestration in-flight guards and by windowInFlight above, so the
  // next tick cannot double-run or archive the same mission.
  async function executeWindowWithDeadline(missionId) {
    const deadlineMs = windowDeadlineMs();
    windowInFlight.add(missionId);
    const work = Promise.resolve()
      .then(() => executeMissionWindow(missionId))
      .catch((e) => ({ ok: false, reason: "window_error",
        error: redactSecrets(String(e?.message || e)).slice(0, 300) }))
      .finally(() => windowInFlight.delete(missionId));
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, reason: "window_timeout",
        error: `supervisor window exceeded ${deadlineMs}ms; underlying work continues fenced, next tick backs off` }),
        deadlineMs);
      timer.unref?.();
    });
    try { return await Promise.race([work, timeout]); }
    finally { clearTimeout(timer); }
  }

  async function supervisorTick({ now = Date.now() } = {}) {
    if (supervisorTickInFlight) return supervisorTickInFlight;
    supervisorTickInFlight = (async () => {
      // Cold-unreachable with no snapshot: respect probe backoff instead
      // of letting every tick hammer Postgres. No archive/claim/spend
      // on state we have not loaded.
      const st0 = storageStatus();
      if (!st0.ready && !storageProbe.inFlight && Date.now() < storageProbe.nextProbeAt)
        return { ok: true, archived: [], candidate: null, reason: "storage_wait",
          degraded: true, ready: false, nextProbeAt: st0.nextProbeAt, error: st0.error };
      let refreshError = null;
      await store.refresh?.().catch((e) => { refreshError = e; noteStorageError(e); });
      if (!refreshError && store.kind === "postgres" && !store.degraded) noteStorageOk();
      if (store.degraded || refreshError) {
        // Circuit open: probe only. Do not archive, claim children, plan,
        // or spend quota on non-durable state; leases stay resumable and
        // the next tick after recovery continues automatically.
        const flushError = await flushOrError();
        const st = storageStatus();
        return { ok: true, archived: [], candidate: null, reason: "storage_wait",
          degraded: true, ready: st.ready,
          nextProbeAt: st.nextProbeAt,
          error: refreshError ? redactDbError(refreshError, env.DATABASE_URL)
            : flushError ? redactDbError(flushError, env.DATABASE_URL)
            : (store.degradedReason || st.error) };
      }
      // Live work this process owns: engine runs, in-progress planning,
      // and timed-out-but-still-running windows. None of it is archivable
      // or re-selectable.
      const inFlight = new Set([...(engine.inFlight || []), ...(planningInFlight || []), ...windowInFlight]);
      const archived = archiveStaleRoots(store, { now, inFlight });
      // Studio-project heal (integration-4): GET /api/state used to run
      // this on every poll and was made read-only (bugfix3-09); the tick
      // adopts it. Bounded + idempotent (verify/done roots with evidence
      // and no project link, cap 20/tick); runs only on durable,
      // non-degraded state (above) and its writes ride this tick's flush.
      let studioProjects = [];
      try { studioProjects = ensureStudioProjectsForFinishedRoots(store).map((p) => p.id); }
      catch (e) { console.error("supervisor studio-project heal failed:", redactSecrets(String(e?.message || e))); }
      // Skip candidates in failure cooldown so one failing mission
      // neither re-spends every tick nor blocks the queue behind it.
      const cooled = new Set([...candidateCooldown.entries()]
        .filter(([, c]) => c.nextAt > now).map(([id]) => id));
      const missions = store.all("missions");
      const candidate = selectSupervisorCandidate(
        cooled.size ? missions.filter((m) => !cooled.has(m.id)) : missions,
        { now, inFlight });
      if (!candidate) {
        if (archived.length || studioProjects.length) {
          const flushError = await flushOrError();
          if (flushError) return storageWait(archived, null, flushError);
          broadcast("supervisor", { missionId: null,
            reason: archived.length ? "archived_stale_roots" : "studio_projects_linked",
            archived, studioProjects });
        }
        if (cooled.size) {
          const nextAt = Math.min(...[...candidateCooldown.values()].map((c) => c.nextAt));
          return { ok: true, archived, studioProjects, candidate: null, reason: "failure_backoff", nextRetryAt: nextAt };
        }
        return { ok: true, archived, studioProjects, candidate: null };
      }
      // Cap tick wait: a hung window must not block the supervisor loop
      // (archive/finalize of stale roots) for its whole deadline.
      const waitMs = Math.max(1000, Math.floor(Number(env.BEAST_SUPERVISOR_TICK_WAIT_MS) || 10000));
      let tickTimer;
      const result = await Promise.race([
        executeWindowWithDeadline(candidate.mission.id),
        new Promise((resolve) => { tickTimer = setTimeout(() => resolve({ ok: true, reason: "window_running" }), waitMs); }),
      ]).finally(() => clearTimeout(tickTimer));
      // Persistence failure is not success: surface storage_wait and do
      // not broadcast a completed window that may not be durable.
      const flushError = await flushOrError();
      if (flushError) return { ...storageWait(archived, candidate, flushError), result };
      const ok = result?.ok !== false;
      if (ok) candidateCooldown.delete(candidate.mission.id);
      else {
        const failures = (candidateCooldown.get(candidate.mission.id)?.failures || 0) + 1;
        candidateCooldown.set(candidate.mission.id,
          { failures, nextAt: Date.now() + backoffMs(failures) });
      }
      broadcast("supervisor", { missionId: candidate.mission.id, reason: candidate.reason, archived, studioProjects });
      return { ok, archived, studioProjects, candidate: { id: candidate.mission.id, reason: candidate.reason }, result };
    })();
    try {
      const r = await supervisorTickInFlight;
      maybeDrain(r);
      return r;
    } finally { supervisorTickInFlight = null; }
  }

  // Async-submit stranding guard: routes ack 202 "the supervisor will
  // plan/run this" and kick ONE tick. When the timer loop is not running
  // (BEAST_SUPERVISOR=off, serverless, or boot has not started it), that
  // single window used to be the end — the mission sat queued behind a
  // success response. Chain bounded continuation ticks until no due
  // candidate remains, backing off on failure, so the ack stays true.
  // An explicit stopSupervisor() (shutdown) never drains.
  function maybeDrain(r) {
    if (supervisorRunning() || supervisorStopped || drainTimer) return;
    const reason = r?.result?.reason || r?.reason;
    // storage_wait / failure_backoff are waits, not endings: without a
    // timer loop nobody would retry after storage recovers or the
    // cooldown expires, so drain retries them (bounded, backed off).
    const waiting = ["storage_wait", "failure_backoff"].includes(reason);
    // planning_in_progress: this process is planning; when it lands the
    // mission still needs a window to run, so poll again shortly.
    const planningWait = reason === "planning_in_progress";
    // blocked_stable/nothing_due ends THIS candidate, not the queue:
    // keep draining while other candidates are due, but stop when the
    // same candidate returns the same terminal reason twice (no
    // progress possible without an external event).
    const key = r?.candidate ? `${r.candidate.id}:${reason}` : null;
    const noProgress = key && key === drainLastKey
      && ["blocked_stable", "nothing_due"].includes(reason);
    drainLastKey = key;
    const terminal = (!r?.candidate && !waiting && !planningWait) || noProgress;
    if (terminal) { drainWindows = 0; drainFailures = 0; drainLastKey = null; return; }
    if (r.ok === false || waiting) drainFailures++; else drainFailures = 0;
    if (++drainWindows > 50 || drainFailures > 5) { drainWindows = 0; drainFailures = 0; return; }
    const delay = planningWait ? 2000
      : reason === "failure_backoff" && r.nextRetryAt
      ? Math.max(250, Math.min(60000, r.nextRetryAt - Date.now()))
      : (r.ok === false || waiting) ? backoffMs(drainFailures) : 250;
    drainTimer = setTimeout(() => {
      drainTimer = null;
      supervisorTick().catch((e) =>
        console.error("supervisor drain tick failed:", redactSecrets(String(e?.message || e))));
    }, Math.min(MAX_TIMER_MS, delay));
    drainTimer.unref?.();
  }

  function startSupervisor() {
    if (supervisorTimer || supervisorRunning() || !supervisorEnabled()) return null;
    supervisorStopped = false;
    supervisorStarted = true;
    const everyMs = tickEveryMs();
    const schedule = (delayMs) => {
      if (supervisorStopped || !supervisorEnabled()) return;
      supervisorTimer = setTimeout(async () => {
        supervisorTimer = null;
        let delay = everyMs;
        try {
          const r = await supervisorTick();
          if (r?.reason === "storage_wait" || r?.ok === false) {
            supervisorFailures++;
            const probeAt = Math.max(store.nextProbeAt || 0, storageProbe.nextProbeAt || 0);
            const probeDelay = probeAt ? probeAt - Date.now() : 0;
            delay = Math.max(everyMs, Math.min(60000, probeDelay || backoffMs(supervisorFailures)));
            if (r?.reason === "failure_backoff" && r.nextRetryAt)
              delay = Math.max(everyMs, Math.min(60000, r.nextRetryAt - Date.now()));
          } else supervisorFailures = 0;
        } catch (e) {
          supervisorFailures++;
          console.error("supervisor tick failed:", redactSecrets(String(e?.message || e)));
          delay = backoffMs(supervisorFailures);
        }
        // stopSupervisor() during an in-flight tick must stick: never
        // resurrect the timer after shutdown.
        if (!supervisorStopped && supervisorEnabled()) schedule(delay);
      }, Math.min(MAX_TIMER_MS, Math.max(0, delayMs)));
      supervisorTimer.unref?.();
    };
    schedule(0); // immediate first tick, then adaptive single-flight loop
    return supervisorTimer;
  }
  function stopSupervisor() {
    supervisorStopped = true;
    supervisorStarted = false;
    if (supervisorTimer) clearTimeout(supervisorTimer);
    supervisorTimer = null;
    if (drainTimer) clearTimeout(drainTimer);
    drainTimer = null;
    drainWindows = 0; drainFailures = 0; drainLastKey = null;
  }
  return { executeMissionWindow, supervisorTick, startSupervisor, stopSupervisor,
    supervisorEnabled, supervisorRunning };
}
