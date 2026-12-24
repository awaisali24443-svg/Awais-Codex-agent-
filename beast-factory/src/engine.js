// Phase 1 — mission engine: deterministic state machine, leased idempotent
// queue, checkpoint/resume, quota-lane scheduler with hard caps.
import { LANES, factoryBySlug } from "./config.js";
import { validateModelChoice } from "./models.js";
import { today } from "./db.js";

export const STATUSES = ["queued", "running", "verify", "done", "blocked", "failed"];
const TRANSITIONS = { queued: ["running", "blocked"], running: ["verify", "queued", "blocked", "failed"], verify: ["done", "queued", "failed"], blocked: ["queued"], failed: ["queued"], done: [] };
export const canTransition = (from, to) => (TRANSITIONS[from] || []).includes(to);

export class Engine {
  constructor(store) { this.store = store; }

  // ---- quota -------------------------------------------------------------
  quotaUsed(lane, day = today()) {
    return this.store.all("quotaLedger", (q) => q.lane === lane && q.day === day && q.status !== "released")
      .reduce((s, q) => s + q.units, 0);
  }
  quotaMeters() {
    return Object.entries(LANES).map(([lane, cfg]) => ({ lane, label: cfg.label, models: cfg.models, budget: cfg.budgetPerDay, used: this.quotaUsed(lane), remaining: cfg.budgetPerDay - this.quotaUsed(lane) }));
  }
  preflight(lane, units = 1) {
    if (!LANES[lane]) return { ok: false, reason: `unknown lane ${lane}` };
    const remaining = LANES[lane].budgetPerDay - this.quotaUsed(lane);
    return remaining >= units ? { ok: true, remaining } : { ok: false, reason: `quota cap: ${lane} lane has ${remaining}/${LANES[lane].budgetPerDay} left today`, remaining };
  }
  // ONE REQUEST PER COMPLETE TASK: one quota-ledger entry per model request.
  // A normal mission = exactly 1 entry. The single repair round is the only
  // exception and creates a 2nd entry explicitly labelled with its reason.
  // Crash-resume reuses the still-unspent reservation, so a crash before the
  // model call never double-spends.
  reserveQuota(mission, { reason = "mission", lane = mission.lane, modelId = null, model = null } = {}) {
    const entries = this.store.all("quotaLedger", (q) => q.missionId === mission.id && q.status !== "released");
    const unspent = entries.find((q) => q.status === "reserved");
    if (unspent) return { ok: true, entry: unspent, reused: true, requestNumber: unspent.requestNumber };
    const requestNumber = entries.length + 1;
    if (requestNumber > 2) return { ok: false, reason: "request cap: a mission gets 1 request + 1 repair request, no more" };
    const pf = this.preflight(lane, mission.estimate); // selected model's lane budget
    if (!pf.ok) return pf;
    const entry = this.store.insert("quotaLedger", {
      missionId: mission.id, lane, modelId, model, units: mission.estimate, day: today(),
      status: "reserved", requestNumber, reason: requestNumber === 1 ? "mission" : reason,
      idempotencyKey: `quota:${mission.id}:req${requestNumber}`,
    });
    return { ok: true, entry, reused: false, requestNumber };
  }
  spendQuota(mission) {
    const e = this.store.all("quotaLedger", (q) => q.missionId === mission.id && q.status === "reserved")[0];
    if (e) this.store.update("quotaLedger", e.id, { status: "spent" });
    return e;
  }
  // Called exactly once per model request actually made (mock = simulated).
  recordRequest(missionId, { mock = false, model = null, modelId = null, lane = null, reason = "mission", skills = [] } = {}) {
    const m = this.store.get("missions", missionId);
    const requestCount = (m.requestCount || 0) + 1;
    const requests = [...(m.requests || []), { n: requestCount, at: new Date().toISOString(), mock, model, modelId, lane, reason, skills }];
    const updated = this.store.update("missions", missionId, { requestCount, requests });
    this.store.log("mission.request", { missionId, requestCount, mock, model, modelId, lane, reason, skills });
    return updated;
  }
  quotaEntriesFor(missionId) {
    return this.store.all("quotaLedger", (q) => q.missionId === missionId && q.status !== "released");
  }

  // ---- missions ----------------------------------------------------------
  createMission({ clientId = null, projectId = null, factory, title, objective, context = "", estimate = 1, idempotencyKey = null, kind = "task", modelId = null }) {
    const f = factoryBySlug(factory);
    if (!f) throw new Error(`unknown factory: ${factory}`);
    if (!title?.trim() || !objective?.trim()) throw new Error("title and objective are required");
    modelId = validateModelChoice(modelId); // allowlist: unknown/non-callable rejected
    const key = idempotencyKey || `${factory}:${title.trim().toLowerCase()}:${projectId || clientId || "personal"}`;
    const dup = this.store.all("missions", (m) => m.idempotencyKey === key)[0];
    if (dup) return { mission: dup, deduplicated: true };
    // Tenancy: a mission's project must belong to its client.
    if (projectId) {
      const p = this.store.get("projects", projectId);
      if (!p) throw new Error("project not found");
      if (clientId && p.clientId !== clientId) throw new Error("tenancy violation: project belongs to another client");
      clientId = p.clientId;
    }
    const mission = this.store.insert("missions", {
      clientId, projectId, factory, kind, title: title.trim(), objective: objective.trim(), context,
      status: "queued", lane: f.lane, estimate, idempotencyKey: key,
      lease: null, attempts: 0, checkpoint: null, evidence: null, result: null, blockedReason: null,
      requestCount: 0, requests: [], skillsApplied: null, injectedSkills: [], modelId, resolvedModelId: null, modelSource: null, voiceNotes: [],
    });
    this.store.log("mission.created", { missionId: mission.id, factory, lane: f.lane, estimate, modelId });
    return { mission, deduplicated: false };
  }

  transition(mission, to, patch = {}) {
    if (!canTransition(mission.status, to)) throw new Error(`illegal transition ${mission.status} -> ${to}`);
    const m = this.store.update("missions", mission.id, { status: to, ...patch });
    this.store.log("mission.transition", { missionId: mission.id, from: mission.status, to });
    return m;
  }

  claimNext(workerId, { factory = null, leaseMs = 120000 } = {}) {
    const now = Date.now();
    const candidates = this.store.all("missions", (m) =>
      (!factory || m.factory === factory) &&
      (m.status === "queued" || (m.status === "running" && m.lease && m.lease.expiresAt < now)));
    // Code Factory is sole writer: never two running code missions per project.
    for (const m of candidates) {
      if (m.factory === "code" && m.projectId) {
        const other = this.store.all("missions", (x) => x.id !== m.id && x.factory === "code" && x.projectId === m.projectId && x.status === "running" && x.lease?.expiresAt >= now)[0];
        if (other) continue;
      }
      const resumed = m.status === "running";
      const claimed = this.store.update("missions", m.id, {
        status: "running", attempts: m.attempts + 1,
        lease: { owner: workerId, expiresAt: now + leaseMs, heartbeatAt: now },
      });
      this.store.log(resumed ? "mission.resumed" : "mission.claimed", { missionId: m.id, workerId, checkpointStage: m.checkpoint?.stage || null });
      return claimed;
    }
    return null;
  }
  heartbeat(missionId, workerId, leaseMs = 120000) {
    const m = this.store.get("missions", missionId);
    if (!m || m.lease?.owner !== workerId) throw new Error("lease not held by this worker");
    return this.store.update("missions", missionId, { lease: { owner: workerId, expiresAt: Date.now() + leaseMs, heartbeatAt: Date.now() } });
  }
  checkpoint(missionId, stage, data = {}) {
    const cp = this.store.insert("checkpoints", { missionId, stage, data });
    this.store.update("missions", missionId, { checkpoint: { stage, data, at: cp.createdAt } });
    this.store.log("mission.checkpoint", { missionId, stage });
    return cp;
  }
  completeToVerify(missionId, workerId, evidence) {
    const m = this.store.get("missions", missionId);
    if (m.lease?.owner !== workerId) throw new Error("lease not held by this worker");
    const done = this.transition(m, "verify", { evidence, lease: null, skillsApplied: evidence.skills_applied || null });
    this.store.log("mission.skills_applied", { missionId, skills: (evidence.skills_applied || []).map((x) => x.skill), requestCount: m.requestCount || 0 });
    return done;
  }
  verifyMission(missionId, verdict) { // verdict: {pass:boolean, notes}
    const m = this.store.get("missions", missionId);
    if (m.status !== "verify") throw new Error("mission is not in verify");
    if (verdict.pass) return this.transition(m, "done", { result: { verifiedAt: new Date().toISOString(), notes: verdict.notes || "" } });
    if (m.attempts >= 2) return this.transition(m, "failed", { blockedReason: `verification failed twice: ${verdict.notes || ""}` });
    return this.transition(m, "queued", { blockedReason: `repair round: ${verdict.notes || ""}` }); // one repair round only
  }
  blockMission(missionId, reason) {
    const m = this.store.get("missions", missionId);
    return this.transition(m, "blocked", { blockedReason: reason, lease: null });
  }
}
