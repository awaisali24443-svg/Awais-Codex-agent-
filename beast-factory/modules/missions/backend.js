// Phase 1 — mission engine: deterministic state machine, leased idempotent
// queue, checkpoint/resume, quota-lane scheduler with hard caps.
import { LANES, factoryBySlug } from "../../src/config.js";
import { validateModelChoice, modelById } from "../models/backend.js";
import { today } from "../storage/backend.js";
import { randomUUID } from "node:crypto";
// BF-01: every runner gets a unique worker id by default; a claim carries
// a random token + fence (attempt number). After flush+refresh the token
// is re-checked before any model call — a lost cross-instance claim
// aborts instead of double-spending.
export const uniqueWorkerId = (base = "main-office") => `${base}:${randomUUID().slice(0, 8)}`;

export const STATUSES = ["queued", "running", "verify", "done", "blocked", "failed"];
// Provider-side failure (no model output was produced): 503 / UNAVAILABLE /
// high demand / overloaded / timeout. Single source of truth for recovery
// eligibility — UI, pipeline and requeue all use this, never ad-hoc regexes
// per card (2026-12-27 live bug: Security 503 had no recovery button while
// Architect timeout did, because the card regex + requestCount<2 +
// effectiveModel!==flash-lite conditions each hid it).
export const PROVIDER_FAILURE_RE = /Gemini API 503\b|\b503\b[^\n]*(high demand|unavailable|overloaded)|high demand|\bUNAVAILABLE\b|overloaded|timed out|timeout/i;
export const isProviderFailure = (reason) => PROVIDER_FAILURE_RE.test(String(reason || ""));
// A blocked/failed mission may use ONE manual provider-recovery requeue
// (switch to 3.5 Flash Lite) even after the normal 1+repair requests were
// both spent on provider failures with no output. Once that recovery run
// is spent (providerRecovery.usedAt + requestCount>=3) it is gone — no
// fourth request, ever.
export function recoveryEligible(m) {
  if (!m || !["blocked", "failed"].includes(m.status)) return false;
  if (!isProviderFailure(m.blockedReason)) return false;
  if ((m.requestCount || 0) >= 3) return false;
  if (m.providerRecovery?.usedAt && (m.requestCount || 0) >= 3) return false;
  return true;
}
const TRANSITIONS = { queued: ["running", "blocked"], running: ["verify", "queued", "blocked", "failed"], verify: ["done", "queued", "failed"], blocked: ["queued"], failed: ["queued"], done: [] };
export const canTransition = (from, to) => (TRANSITIONS[from] || []).includes(to);

export class Engine {
  constructor(store) { this.store = store; this.inFlight = new Set(); this.onTransition = null; } // missions this process is running right now; onTransition(mission, to) optional hook (WhatsApp notifications), set by server

  // ---- quota -------------------------------------------------------------
  quotaUsed(lane, day = today()) {
    const seen = new Set();
    return this.store.all("quotaLedger", (q) => q.lane === lane && q.day === day && q.status !== "released")
      .filter((q) => { const k = q.idempotencyKey || q.id; if (seen.has(k)) return false; seen.add(k); return true; })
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
  reserveQuota(mission, { reason = "mission", lane = mission.lane, modelId = null, model = null, modelRpd = null } = {}) {
    // BF-02: unique (mission, requestNumber) — duplicate rows from a
    // concurrent merge count once; cap check + insert are one synchronous
    // mutation, and merge dedupes by idempotencyKey across instances.
    const seen = new Set();
    const entries = this.store.all("quotaLedger", (q) => q.missionId === mission.id && q.status !== "released")
      .filter((q) => { const k = q.idempotencyKey || `req${q.requestNumber}`; if (seen.has(k)) return false; seen.add(k); return true; });
    const unspent = entries.find((q) => ["reserved", "dispatched"].includes(q.status));
    if (unspent) return { ok: true, entry: unspent, reused: true, requestNumber: unspent.requestNumber };
    const requestNumber = entries.length + 1;
    const freshMission = this.store.get("missions", mission.id) || mission;
    const providerRecoveryRun = requestNumber === 3 && Boolean(freshMission.providerRecovery?.approvedAt);
    if (requestNumber > 2 && !providerRecoveryRun) return { ok: false, reason: "request cap: a mission gets 1 request + 1 repair request (+1 provider-failure recovery only), no more" };
    const pf = this.preflight(lane, 1); // selected model's lane budget; one request = one unit
    if (!pf.ok) return pf;
    // Per-model daily cap: the lane budget is the rotation total (e.g. Brain
    // 100 = 5 models x 20). One model must not burn past its own RPD.
    if (modelId && modelRpd) {
      const seenM = new Set();
      const usedToday = this.store.all("quotaLedger", (q) => (q.modelId === modelId || (model && q.model === model)) && q.day === today() && q.status !== "released")
        .filter((q) => { const k = q.idempotencyKey || q.id; if (seenM.has(k)) return false; seenM.add(k); return true; }).length; // same API model under two catalogue ids shares one RPD; duplicates count once
      if (usedToday >= modelRpd) return { ok: false, reason: `model quota cap: ${modelId} already used ${usedToday}/${modelRpd} requests today — switch model or wait for tomorrow` };
    }
    const entry = this.store.insert("quotaLedger", {
      missionId: mission.id, lane, modelId, model, modelRpd: modelRpd || null, units: 1, day: today(),
      status: "reserved", phase: "reserved", requestNumber, reason: requestNumber === 1 ? "mission" : reason,
      idempotencyKey: `quota:${mission.id}:req${requestNumber}`,
    });
    return { ok: true, entry, reused: false, requestNumber };
  }
  // reserved -> dispatched (call about to go out) -> spent/confirmed.
  // A crash in dispatched reuses the same entry, never a second request.
  dispatchQuota(mission) {
    const e = this.store.all("quotaLedger", (q) => q.missionId === mission.id && q.status === "reserved")[0];
    if (e) this.store.update("quotaLedger", e.id, { status: "dispatched", phase: "dispatched", dispatchedAt: new Date().toISOString() });
    return e;
  }
  spendQuota(mission, phase = "confirmed") {
    const e = this.store.all("quotaLedger", (q) => q.missionId === mission.id && ["reserved", "dispatched"].includes(q.status))[0];
    if (e) this.store.update("quotaLedger", e.id, { status: "spent", phase });
    return e;
  }
  // Called exactly once per model request actually made (mock = simulated).
  recordRequest(missionId, { mock = false, model = null, modelId = null, lane = null, reason = "mission", skills = [], requestNumber = null } = {}) {
    const m = this.store.get("missions", missionId);
    // Idempotent per quota requestNumber: crash-resume re-recording the
    // same reserved request must not inflate count past the 2-cap.
    if (requestNumber && (m.requests || []).some((r) => r.n === requestNumber)) return m;
    const requestCount = requestNumber || (m.requestCount || 0) + 1;
    const providerRecoveryRun = requestCount === 3 && Boolean(m.providerRecovery?.approvedAt);
    if (requestCount > 2 && !providerRecoveryRun) { const e = new Error("request cap reached (1 request + 1 repair already spent)"); e.statusCode = 429; throw e; }
    const requests = [...(m.requests || []), { n: requestCount, at: new Date().toISOString(), mock, model, modelId, lane, reason, skills }];
    const updated = this.store.update("missions", missionId, { requestCount, requests });
    this.store.log("mission.request", { missionId, requestCount, mock, model, modelId, lane, reason, skills });
    return updated;
  }
  quotaEntriesFor(missionId) {
    return this.store.all("quotaLedger", (q) => q.missionId === missionId && q.status !== "released");
  }

  // ---- missions ----------------------------------------------------------
  createMission({ clientId = null, projectId = null, factory, title, objective, context = "", idempotencyKey = null, kind = "task", modelId = null, parentMissionId = null, rootMissionId = null, serviceRequestId = null, teamDepth = 0, teamService = null }) {
    const f = factoryBySlug(factory);
    if (!f) throw new Error(`unknown factory: ${factory}`);
    if (typeof title !== "string" || !title.trim()) throw new Error("title is required");
    if (typeof objective !== "string" || !objective.trim()) throw new Error("objective is required");
    if (title.trim().length > 200) throw new Error("title too long (max 200 characters)");
    if (objective.trim().length > 4000) throw new Error("objective too long (max 4000 characters)");
    if (context == null) context = ""; // JSON clients commonly send null for "no context"
    if (typeof context !== "string") throw new Error("context must be text");
    if (context.length > 20000) throw new Error("context too long (max 20000 characters)");
    if (!["task", "change-request", "regression", "team-service"].includes(kind)) throw new Error(`unknown mission kind: ${kind}`);
    if (idempotencyKey != null && (typeof idempotencyKey !== "string" || idempotencyKey.length > 200)) throw new Error("bad idempotencyKey");
    // estimate is NOT client-controlled: one request = one quota unit.
    // (A client-sent estimate of 0/-50 previously bypassed quota entirely.)
    const estimate = 1;
    modelId = validateModelChoice(modelId); // allowlist: unknown/non-callable rejected
    const key = idempotencyKey || `${factory}:${title.trim().toLowerCase()}:${objective.trim().toLowerCase()}:${projectId || clientId || "personal"}`;
    const dup = this.store.all("missions", (m) => m.idempotencyKey === key)[0];
    // Project missions dedupe forever (pipeline re-runs must not recreate
    // them). Personal missions dedupe only while active — re-adding the
    // same task after it finished/blocked creates a fresh mission.
    if (dup && (projectId || idempotencyKey || ["queued", "running", "verify"].includes(dup.status)))
      return { mission: dup, deduplicated: true };
    // Tenancy: a mission's project must belong to its client.
    if (projectId) {
      const p = this.store.get("projects", projectId);
      if (!p) throw new Error("project not found");
      if (clientId && p.clientId !== clientId) throw new Error("tenancy violation: project belongs to another client");
      clientId = p.clientId;
    }
    const mission = this.store.insert("missions", {
      clientId, projectId, factory, kind, title: title.trim(), objective: objective.trim(), context,
      status: "queued", statusAt: new Date().toISOString(), lane: f.lane, estimate, idempotencyKey: key,
      lease: null, attempts: 0, checkpoint: null, evidence: null, result: null, blockedReason: null,
      requestCount: 0, requests: [], skillsApplied: null, injectedSkills: [], modelId, resolvedModelId: null, modelSource: null, voiceNotes: [], antigravity: null,
      parentMissionId, rootMissionId: rootMissionId || parentMissionId || null, serviceRequestId, teamDepth, teamService,
    });
    this.store.log("mission.created", { missionId: mission.id, factory, lane: f.lane, estimate, modelId });
    return { mission, deduplicated: false };
  }

  transition(mission, to, patch = {}) {
    if (!canTransition(mission.status, to)) throw new Error(`illegal transition ${mission.status} -> ${to}`);
    const from = mission.status; // capture BEFORE update: store.update mutates the same object, so reading mission.status afterwards logged from===to
    const m = this.store.update("missions", mission.id, { status: to, statusAt: new Date().toISOString(), ...patch });
    this.store.log("mission.transition", { missionId: mission.id, from, to });
    // Notification hook (WhatsApp done/blocked): fire-and-forget here; the
    // server tracks the promise and awaits it before answering, so a
    // serverless freeze cannot silently drop the send. Hook errors never
    // break the transition itself.
    if (this.onTransition) { try { this.onTransition(m, to); } catch {} }
    return m;
  }

  claimNext(workerId, { factory = null, projectId = null, leaseMs = 120000 } = {}) {
    const now = Date.now();
    const candidates = this.store.all("missions", (m) =>
      (!factory || m.factory === factory) &&
      (!projectId || m.projectId === projectId) &&
      !this.inFlight.has(m.id) &&
      (m.status === "queued" || (m.status === "running" && (!m.lease || m.lease.expiresAt < now))));
    // Code Factory is sole writer: never two running code missions per project.
    for (const m of candidates) {
      if (m.factory === "code" && m.projectId) {
        const other = this.store.all("missions", (x) => x.id !== m.id && x.factory === "code" && x.projectId === m.projectId && x.status === "running" && x.lease?.expiresAt >= now)[0];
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
  claimMission(missionId, workerId = "main-office", { leaseMs = 120000 } = {}) {
    const now = Date.now();
    const m = this.store.get("missions", missionId);
    if (!m) throw new Error("mission not found");
    if (this.inFlight.has(m.id)) return null;
    if (!(m.status === "queued" || (m.status === "running" && (!m.lease || m.lease.expiresAt < now)))) return null;
    if (m.factory === "code" && m.projectId) {
      const other = this.store.all("missions", (x) => x.id !== m.id && x.factory === "code" && x.projectId === m.projectId && x.status === "running" && x.lease?.expiresAt >= now)[0];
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
  heartbeat(missionId, workerId, leaseMs = 120000) {
    const m = this.store.get("missions", missionId);
    if (!m || m.lease?.owner !== workerId) throw new Error("lease not held by this worker");
    return this.store.update("missions", missionId, { lease: { ...m.lease, expiresAt: Date.now() + leaseMs, heartbeatAt: Date.now() } });
  }
  // BF-01 gate: persist our claim, reload latest, verify token still ours.
  // Returns fresh mission, or null if another instance won the claim.
  async confirmClaim(missionId, token) {
    if (!token) return this.store.get("missions", missionId);
    await this.store.flush();
    await this.store.refresh();
    const m = this.store.get("missions", missionId);
    return m && m.status === "running" && m.lease?.token === token ? m : null;
  }
  // BF-02 gate: after reserve, persist+reload and arbitrate. Concurrent
  // instances may both reserve the last lane/model unit locally; merged
  // order (createdAt, then id) deterministically keeps earliest within
  // cap and releases the excess BEFORE any model call. Whole-document
  // storage cannot make this a DB transaction — this gate + merge
  // dedupe is the strongest honest arbitration without per-table rows.
  async confirmQuota(mission, entryId) {
    await this.store.flush();
    await this.store.refresh();
    const seen = new Set();
    const rows = this.store.all("quotaLedger", (q) => q.status !== "released")
      .filter((q) => { const k = q.idempotencyKey || q.id; if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => ((b.status === "spent") - (a.status === "spent")) || String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.id).localeCompare(String(b.id))); // spent first, then earliest reserve
    const entry = rows.find((q) => q.id === entryId) ||
      rows.find((q) => q.missionId === mission.id && ["reserved", "dispatched"].includes(q.status));
    if (!entry) return null;
    const laneRows = rows.filter((q) => q.lane === entry.lane && q.day === entry.day);
    const laneCap = LANES[entry.lane]?.budgetPerDay;
    const release = (why) => { this.store.update("quotaLedger", entry.id, { status: "released", phase: "released", releaseReason: why }); return null; };
    if (laneCap && laneRows.indexOf(entry) >= laneCap)
      return release("quota arbitration: concurrent reserve exceeded lane cap");
    // Per-model RPD arbitration: lane cap alone lets two instances both
    // take a model's last daily unit (e.g. Helium 20th). Same API model
    // under two catalogue ids shares one RPD, matching reserveQuota.
    const modelCap = entry.modelRpd || modelById(entry.modelId)?.rpd || null;
    if (modelCap && (entry.modelId || entry.model)) {
      const modelRows = rows.filter((q) => q.day === entry.day &&
        ((entry.modelId && q.modelId === entry.modelId) || (entry.model && q.model === entry.model)));
      if (modelRows.indexOf(entry) >= modelCap)
        return release(`quota arbitration: concurrent reserve exceeded per-model RPD cap (${entry.modelId || entry.model} ${modelCap}/day)`);
    }
    return entry;
  }
  checkpoint(missionId, stage, data = {}) {
    const cp = this.store.insert("checkpoints", { missionId, stage, data });
    this.store.update("missions", missionId, { checkpoint: { stage, data, at: cp.createdAt } });
    this.store.log("mission.checkpoint", { missionId, stage });
    return cp;
  }
  completeToVerify(missionId, workerId, evidence, token = null) {
    const m = this.store.get("missions", missionId);
    if (!m) throw new Error("mission not found");
    if (m.lease?.owner !== workerId) throw new Error("lease not held by this worker");
    if (token && m.lease?.token !== token) throw new Error("lease fence mismatch: claim was taken over");
    const done = this.transition(m, "verify", { evidence, lease: null, skillsApplied: evidence.skills_applied || null });
    this.store.log("mission.skills_applied", { missionId, skills: (evidence.skills_applied || []).map((x) => x.skill), requestCount: m.requestCount || 0 });
    return done;
  }
  verifyMission(missionId, verdict) { // verdict: {pass:boolean, notes?:string}
    // Strict verdict shape: a missing/non-boolean pass must NEVER silently
    // become a reject -> repair queue (live defect 2026-12-24). Validate
    // before touching the mission so a bad call leaves it unchanged.
    if (!verdict || typeof verdict.pass !== "boolean")
      throw new Error("pass must be a boolean: true to verify & close, false to send back for repair");
    if (verdict.notes != null && typeof verdict.notes !== "string")
      throw new Error("notes must be a string when provided");
    const m = this.store.get("missions", missionId);
    if (!m) throw new Error("mission not found");
    if (m.status !== "verify") throw new Error("mission is not in verify");
    if (verdict.pass) return this.transition(m, "done", { result: { verifiedAt: new Date().toISOString(), notes: verdict.notes || "" } });
    // Repair round is spent by REQUESTS, not attempts: a crash-resume
    // increments attempts without a new request and must not eat the repair.
    if ((m.requestCount || 0) >= 2) return this.transition(m, "failed", { blockedReason: `verification failed after repair round: ${verdict.notes || ""}` });
    return this.transition(m, "queued", { blockedReason: `repair round: ${verdict.notes || ""}`, antigravity: null }); // one repair round only; fresh interaction if Antigravity
  }
  blockMission(missionId, reason) {
    const m = this.store.get("missions", missionId);
    if (!m) throw new Error("mission not found");
    return this.transition(m, "blocked", { blockedReason: reason, lease: null });
  }
  // Real-user retry: a blocked/failed mission (no key then, quota then,
  // model error then) can be queued again once the cause is fixed.
  // Normal cap: 1 request + 1 repair. ONE exception (2026-12-27): when the
  // spent requests died on provider failure (503/timeout/overloaded, no
  // output — e.g. brain 503 then Flash Lite auto-recovery 503), a manual
  // "Switch to 3.5 Flash Lite & requeue" is allowed as a single recorded
  // provider-recovery run (request 3). Project/progress are preserved —
  // same mission, same projectId. Switching itself spends NO quota.
  requeueMission(missionId, { modelId = null } = {}) {
    const m = this.store.get("missions", missionId);
    if (!m) throw new Error("mission not found");
    if (!["blocked", "failed"].includes(m.status)) throw new Error(`only blocked/failed missions can be requeued (this one is ${m.status})`);
    const switchTo = modelId == null ? null : validateModelChoice(modelId); // allowlist
    const providerRecovery = (m.requestCount || 0) >= 2 && recoveryEligible(m);
    if ((m.requestCount || 0) >= 2 && !providerRecovery) { const e = new Error("request cap reached (1 request + 1 repair already spent) — add a new mission instead"); e.statusCode = 429; throw e; }
    const patch = { lastBlockedReason: m.blockedReason, blockedReason: null, lease: null, antigravity: null };
    if (providerRecovery) {
      // Recovery run always lands on Flash Lite unless caller chose a model.
      const target = switchTo || "flash-lite-3-5";
      patch.modelId = target; patch.resolvedModelId = target; patch.modelSource = "provider-recovery";
      patch.providerRecovery = { approvedAt: new Date().toISOString(), usedAt: new Date().toISOString(),
        fromRequestCount: m.requestCount || 0, cause: String(m.blockedReason || "").slice(0, 200), modelId: target };
    } else if (switchTo) { patch.modelId = switchTo; patch.resolvedModelId = switchTo; patch.modelSource = "recovery-switch"; }
    const r = this.transition(m, "queued", patch);
    this.store.log("mission.requeued", { missionId, was: m.blockedReason, modelId: patch.modelId || switchTo, providerRecovery });
    return r;
  }
}
