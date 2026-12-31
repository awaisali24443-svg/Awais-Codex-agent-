// Engine lease layer: lease fence, claim/heartbeat/confirm, checkpoint,
// complete-to-verify. Extends EngineQuota; Engine (engine.js) extends this.
import { randomUUID } from "node:crypto";
import { AUTONOMY_CAPS } from "../reliability/backend.js";
import { EngineQuota } from "./quota.js";
import { isPlanningMission, isLeaseLive, runningWorkCount } from "./transitions.js";

export class EngineLease extends EngineQuota {
  // Lease fence for runner side effects (audit P1): a caller that names
  // its worker/token must still hold that exact lease on a running
  // mission. Naming the worker without the token is not enough when the
  // lease carries one. Callers naming neither keep the legacy behaviour
  // (supervisor/tests); every worker path names both.
  leaseFenceOk(missionId, { workerId = null, token = null } = {}) {
    const m = this.store.get("missions", missionId);
    if (!m) return false;
    if (workerId == null && token == null) return true;
    return m.status === "running"
      && (workerId == null || m.lease?.owner === workerId)
      && (token == null ? !m.lease?.token : m.lease?.token === token);
  }
  claimNext(workerId, { factory = null, projectId = null, leaseMs = 120000 } = {}) {
    const now = Date.now();
    // Bounded parallelism (research: cap 3): never run more than
    // maxParallel missions at once, quota/document conflicts multiply.
    const running = runningWorkCount(this.store.all("missions"), now);
    if (running >= AUTONOMY_CAPS.maxParallel) return null;
    const candidates = this.store.all("missions", (m) =>
      (!factory || m.factory === factory) &&
      (!projectId || m.projectId === projectId) &&
      !this.inFlight.has(m.id) &&
      !isPlanningMission(m) && // never run unplanned; stale planning is replanned first (server)
      (m.status === "queued" || (m.status === "running" && !isLeaseLive(m, now))))
      // Fresh-task isolation: newest queued work first; old stuck/expired
      // cards cannot monopolize every auto-resume window.
      .sort((a, b) => (a.status === b.status ? 0 : a.status === "queued" ? -1 : 1)
        || Math.floor(Date.parse(b.createdAt || 0) / 300000) - Math.floor(Date.parse(a.createdAt || 0) / 300000)
        || String(a.createdAt || "").localeCompare(String(b.createdAt || ""))); // fresh bucket first, FIFO inside it
    // Code Factory is sole writer: never two running code missions per project.
    for (const m of candidates) {
      if (m.factory === "code" && m.projectId) {
        const other = this.store.all("missions", (x) => x.id !== m.id && x.factory === "code" && x.projectId === m.projectId && isLeaseLive(x, now))[0];
        if (other) continue;
      }
      const resumed = m.status === "running";
      const claimed = this.store.update("missions", m.id, {
        status: "running", statusAt: new Date(now).toISOString(), attempts: m.attempts + 1,
        lease: { owner: workerId, token: randomUUID(), fence: m.attempts + 1, claimedAt: now, expiresAt: now + leaseMs, heartbeatAt: now },
      });
      this.store.log(resumed ? "mission.resumed" : "mission.claimed", { missionId: m.id, workerId, checkpointStage: m.checkpoint?.stage || null });
      return claimed;
    }
    return null;
  }
  // Claim one specific queued mission (team-bus child execution must run
  // THAT mission, not whatever is next in the helper factory queue).
  claimMission(missionId, workerId = "main-office", { leaseMs = 120000, ignoreParallelCap = false } = {}) {
    const now = Date.now();
    const m = this.store.get("missions", missionId);
    if (!m) throw new Error("mission not found");
    if (this.inFlight.has(m.id)) return null;
    // A child must not be starved by its own supervisor root lease: the
    // root is coordination, not model work (live Task 1: Design child
    // could not claim while root+stale roots filled the cap). Other
    // roots/children still count toward the studio cap.
    const runningOthers = runningWorkCount(this.store.all("missions"), now,
      new Set([m.id, m.parentMissionId, m.rootMissionId].filter(Boolean)));
    if (!ignoreParallelCap && runningOthers >= AUTONOMY_CAPS.maxParallel) return null;
    if (isPlanningMission(m)) return null; // plan-first, never unplanned
    if (!(m.status === "queued" || (m.status === "running" && !isLeaseLive(m, now)))) return null;
    if (m.factory === "code" && m.projectId) {
      const other = this.store.all("missions", (x) => x.id !== m.id && x.factory === "code" && x.projectId === m.projectId && isLeaseLive(x, now))[0];
      if (other) return null;
    }
    const resumed = m.status === "running";
    const claimed = this.store.update("missions", m.id, {
      status: "running", statusAt: new Date(now).toISOString(), attempts: m.attempts + 1,
      lease: { owner: workerId, token: randomUUID(), fence: m.attempts + 1, claimedAt: now, expiresAt: now + leaseMs, heartbeatAt: now },
    });
    this.store.log(resumed ? "mission.resumed" : "mission.claimed", { missionId: m.id, workerId, checkpointStage: m.checkpoint?.stage || null });
    return claimed;
  }
  heartbeat(missionId, workerId, leaseMs = 120000, token = null) {
    const m = this.store.get("missions", missionId);
    if (!m || m.lease?.owner !== workerId) throw new Error("lease not held by this worker");
    // Token is mandatory when the lease carries one: a heartbeat naming
    // only the (guessable/reused) worker id must not extend another
    // claim's lease (audit P1).
    if (m.lease?.token && token !== m.lease.token) throw new Error("lease fence mismatch: claim was taken over");
    if (token && m.lease?.token !== token) throw new Error("lease fence mismatch: claim was taken over");
    return this.store.update("missions", missionId, { lease: { ...m.lease, expiresAt: Date.now() + leaseMs, heartbeatAt: Date.now() } });
  }
  // BF-01 gate: persist our claim, reload latest, verify token still ours.
  // Returns fresh mission, or null if another instance won the claim.
  async confirmClaim(missionId, token) {
    if (!token) {
      // A snapshot with no token cannot confirm a lease that HAS one:
      // that is exactly a stale runner whose claim was taken over.
      const m = this.store.get("missions", missionId);
      return m && !m.lease?.token ? m : null;
    }
    await this.store.flush();
    if (this.store.degraded) return null; // claim not durable: spend nothing
    await this.store.refresh(true);
    if (this.store.degraded) return null;
    const m = this.store.get("missions", missionId);
    return m && m.status === "running" && m.lease?.token === token ? m : null;
  }
  checkpoint(missionId, stage, data = {}, { workerId = null, token = null } = {}) {
    // Stale runner checkpoints nothing (audit P1); null tells the caller
    // to abort before spending.
    if ((workerId != null || token != null) && !this.leaseFenceOk(missionId, { workerId, token })) return null;
    const cp = this.store.insert("checkpoints", { missionId, stage, data });
    this.store.update("missions", missionId, { checkpoint: { stage, data, at: cp.createdAt } });
    this.store.log("mission.checkpoint", { missionId, stage });
    return cp;
  }
  completeToVerify(missionId, workerId, evidence, token = null) {
    const m = this.store.get("missions", missionId);
    if (!m) throw new Error("mission not found");
    if (m.lease?.owner !== workerId) throw new Error("lease not held by this worker");
    if (m.lease?.token && token !== m.lease.token) throw new Error("lease fence mismatch: claim was taken over");
    if (token && m.lease?.token !== token) throw new Error("lease fence mismatch: claim was taken over");
    const done = this.transition(m, "verify", { evidence, lease: null, providerFailure: null, nextRetryAt: null, skillsApplied: evidence.skills_applied || null });
    this.store.log("mission.skills_applied", { missionId, skills: (evidence.skills_applied || []).map((x) => x.skill), requestCount: m.requestCount || 0 });
    return done;
  }
}
