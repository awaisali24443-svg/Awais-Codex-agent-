// Server-side supervisor tick (split from src/server.js).
import { isLeaseExpired, isPlanningMission, isStalePlanning, recoveryEligible } from "../../modules/missions/backend.js";
import { runOrchestration } from "../../modules/orchestration/backend.js";
import { redactSecrets } from "../../modules/security/backend.js";
import { redactDbError } from "../../modules/storage/backend.js";
import { archiveStaleRoots, selectSupervisorCandidate } from "../../modules/supervisor/backend.js";
import { runMission, runNext } from "../../modules/workers/backend.js";
import { isServerless } from "./http-helpers.js";

export function createSupervisor(ctx) {
  const { store, env, fetchImpl, engine, broadcast, planMission, planningInFlight,
    storageStatus, storageProbe, noteStorageError, noteStorageOk } = ctx;
  // Server-side supervisor tick (Railway long-lived process): planning,
  // orchestration resume and stale sandbox polling continue with NO open
  // tab. One window at a time; fresh roots first; stale roots archived
  // (superseded, data preserved) so old work cannot fill the claim cap.
  let supervisorTimer = null, supervisorTickInFlight = null, supervisorFailures = 0;
  async function executeMissionWindow(missionId) {
    let mission = store.get("missions", missionId);
    if (!mission) return { ok: false, reason: "mission_not_found" };
    if (isPlanningMission(mission)) {
      if (!isStalePlanning(mission) && planningInFlight.has(mission.id))
        return { ok: true, reason: "planning_in_progress", mission };
      const planned = await planMission(mission, { requestedFactory: mission.factory,
        objective: mission.objective, context: mission.context || "" });
      if (planned.storageWait) return { ok: true, reason: "storage_wait", mission: planned.mission };
      mission = planned.mission;
    }
    if (mission.plan?.steps?.length >= 3 && !mission.projectId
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
      mission = engine.requeueMission(mission.id, {});
    if (mission.status === "queued" || isLeaseExpired(mission))
      return runNext(engine, { missionId: mission.id, env, fetchImpl });
    return { ok: true, reason: "nothing_due", mission };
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
        await store.flush?.().catch(() => {});
        const st = storageStatus();
        return { ok: true, archived: [], candidate: null, reason: "storage_wait",
          degraded: true, ready: st.ready,
          nextProbeAt: st.nextProbeAt,
          error: refreshError ? redactDbError(refreshError, env.DATABASE_URL) : (store.degradedReason || st.error) };
      }
      const archived = archiveStaleRoots(store, { now, inFlight: engine.inFlight });
      const candidate = selectSupervisorCandidate(store.all("missions"), { now, inFlight: engine.inFlight });
      if (!candidate) { if (archived.length) await store.flush?.().catch(() => {}); return { ok: true, archived, candidate: null }; }
      const result = await executeMissionWindow(candidate.mission.id);
      await store.flush?.().catch(() => {});
      broadcast("supervisor", { missionId: candidate.mission.id, reason: candidate.reason, archived });
      return { ok: result?.ok !== false, archived, candidate: { id: candidate.mission.id, reason: candidate.reason }, result };
    })();
    try { return await supervisorTickInFlight; }
    finally { supervisorTickInFlight = null; }
  }
  function startSupervisor() {
    if (supervisorTimer || isServerless(env) || env.BEAST_SUPERVISOR === "off") return null;
    const everyMs = Math.max(1000, Math.floor(Number(env.BEAST_SUPERVISOR_TICK_MS) || 5000));
    const schedule = (delayMs) => {
      supervisorTimer = setTimeout(async () => {
        supervisorTimer = null;
        let delay = everyMs;
        try {
          const r = await supervisorTick();
          if (r?.reason === "storage_wait") {
            supervisorFailures++;
            const probeAt = Math.max(store.nextProbeAt || 0, storageProbe.nextProbeAt || 0);
            const probeDelay = probeAt ? probeAt - Date.now() : 0;
            delay = Math.max(everyMs, Math.min(60000, probeDelay || Math.min(60000, everyMs * (2 ** Math.min(supervisorFailures, 4)))));
          } else supervisorFailures = 0;
        } catch (e) {
          supervisorFailures++;
          console.error("supervisor tick failed:", redactSecrets(e.message));
          delay = Math.min(60000, everyMs * (2 ** Math.min(supervisorFailures, 4)));
        }
        if (!isServerless(env) && env.BEAST_SUPERVISOR !== "off") schedule(delay);
      }, Math.max(0, delayMs));
      supervisorTimer.unref?.();
    };
    schedule(0); // immediate first tick, then adaptive single-flight loop
    return supervisorTimer;
  }
  function stopSupervisor() { if (supervisorTimer) clearTimeout(supervisorTimer); supervisorTimer = null; }
  return { executeMissionWindow, supervisorTick, startSupervisor, stopSupervisor };
}
