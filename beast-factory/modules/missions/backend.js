// Phase 1 — mission engine: deterministic state machine, leased idempotent
// queue, checkpoint/resume, quota-lane scheduler with hard caps.
import { LANES, factoryBySlug } from "../../src/config.js";
import { validateModelChoice, modelById } from "../models/backend.js";
import { today } from "../storage/backend.js";
import { randomUUID } from "node:crypto";
import { redactSecrets } from "../security/backend.js";
import { AUTONOMY_CAPS, appendMissionEvent, estimateTokens, estimateCostUsd, dailyCostCapUsd, costLedgerToday, taskCostCapUsd, costLedgerForTask } from "../reliability/backend.js";
export { AUTONOMY_CAPS };
// BF-01: every runner gets a unique worker id by default; a claim carries
// a random token + fence (attempt number). After flush+refresh the token
// is re-checked before any model call — a lost cross-instance claim
// aborts instead of double-spending.
export const uniqueWorkerId = (base = "main-office") => `${base}:${randomUUID().slice(0, 8)}`;

export const STATUSES = ["queued", "running", "verify", "done", "blocked", "failed", "superseded"];
// Provider-side failure (no model output was produced): 503 / UNAVAILABLE /
// high demand / overloaded / timeout. Single source of truth for recovery
// eligibility — UI, pipeline and requeue all use this, never ad-hoc regexes
// per card (2026-12-27 live bug: Security 503 had no recovery button while
// Architect timeout did, because the card regex + requestCount<2 +
// effectiveModel!==flash-lite conditions each hid it).
export const PROVIDER_FAILURE_RE = /Gemini API 503\b|\b503\b[^\n]*(high demand|unavailable|overloaded)|high demand|\bUNAVAILABLE\b|overloaded|timed out|timeout/i;
export const isProviderFailure = (reason) => PROVIDER_FAILURE_RE.test(String(reason || ""));
export const isProductionEnv = (env = process.env) => env.VERCEL === "1" || env.NODE_ENV === "production";
// Bounded provider-retry ladder (2026-12-27 live: Security Flash Lite 503'd
// again on request 3 and had NO path left). Structured provider failures
// only (503 / 429-short / timeout, no output): rotate alternate models,
// exponential backoff 1m -> 3m -> 8m + jitter, HARD cap 6 total requests.
// Never infinite, never for verify-rejects or other non-provider failures.
// Basis: Google AI Studio troubleshooting — exponential backoff + jitter
// for transient errors only (https://aistudio.google.com/docs/troubleshooting).
export const PROVIDER_RETRY_CAP = 6;
export const PROVIDER_RETRY_MODELS = ["flash-lite-3-5", "flash-lite-3-1", "gemma-4-31b"];
export const PROVIDER_RETRY_BACKOFF_MS = [5_000, 15_000, 45_000]; // 503 rotation inside 20m window; ladder cap unchanged // Phase0: 1/3/8m backoff + window pauses read as a 60m stall; bounded ladder cap unchanged
export function providerRetryDelayMs(providerRetryCount = 1, random = Math.random) {
  const base = PROVIDER_RETRY_BACKOFF_MS[Math.min(Math.max(providerRetryCount - 1, 0), PROVIDER_RETRY_BACKOFF_MS.length - 1)];
  return base + Math.floor(random() * 15_000); // jitter 0-15s
}
export function nextProviderRetryModel(lastModelId) {
  const i = PROVIDER_RETRY_MODELS.indexOf(lastModelId);
  return i < 0 ? PROVIDER_RETRY_MODELS[0] : PROVIDER_RETRY_MODELS[(i + 1) % PROVIDER_RETRY_MODELS.length];
}
const STRUCTURED_KINDS = ["503", "timeout", "429-short", "429", "429-perday", "input-limit"];
export const isVerifyReject = (m) => Boolean(m?.verifyRejectedAt)
  || /^verification failed/i.test(String(m?.blockedReason || ""))
  || /^repair round:/i.test(String(m?.blockedReason || ""));
// Eligibility is STRUCTURED first: workers set mission.providerFailure only
// on the provider-error path. Legacy missions (pre-flag) fall back to the
// blockedReason text — but a verify-reject note containing "503" must NEVER
// grant recovery. Legacy missions already at request 3+ (live Security
// mission, 2026-12-27) enter the ladder only on the exact system-generated
// provider prefix "model request failed: Gemini API 503/429" — user text
// cannot forge that blockedReason (verify-rejects are excluded above and
// carry a different prefix). 429 model errors at cap are eligible for the
// first recovery; only 429-short continues up the ladder. PerDay quota
// never retries. Backoff: past the first recovery, eligible only once
// now >= nextRetryAt.
export function recoveryEligible(m, { now = Date.now() } = {}) {
  if (!m || !["blocked", "failed"].includes(m.status)) return false;
  const rc = m.requestCount || 0;
  if (rc >= PROVIDER_RETRY_CAP) return false;
  if (isVerifyReject(m)) return false;
  const pf = m.providerFailure;
  let structured = Boolean(pf && STRUCTURED_KINDS.includes(pf.kind));
  // Round-3: a 429/input-limit on one builder must rotate to a different
  // fallback within the same bounded ladder; it is not a manual-Reclaim
  // dead end at request 3. PerDay still never retries the SAME model:
  // requeue/provider routing switches model, and the hard cap remains.
  const legacyReason = String(m.blockedReason || "");
  const legacy429 = /Gemini API 429\b/.test(legacyReason) && !/PerDay|per[- ]day/i.test(legacyReason);
  const legacyExactProvider = /^model request failed: Gemini API (503|429)\b/.test(legacyReason)
    && !/PerDay|per[- ]day/i.test(legacyReason);
  const legacy = legacyExactProvider || (rc < 3 && (isProviderFailure(legacyReason) || legacy429));
  if (!structured && !legacy) return false;
  if (rc >= 2 && m.nextRetryAt && now < Date.parse(m.nextRetryAt)) return false; // visible queue/backoff
  return true;
}
// True when a structured provider block is simply waiting out its backoff
// (pipeline reports "waiting: provider retry at ..." instead of dead-end).
export function providerRetryWaiting(m, { now = Date.now() } = {}) {
  if (!m || !["blocked", "failed"].includes(m.status)) return false;
  if ((m.requestCount || 0) < 3 || (m.requestCount || 0) >= PROVIDER_RETRY_CAP) return false;
  if (!m.providerFailure || !STRUCTURED_KINDS.includes(m.providerFailure.kind)) return false;
  if (m.providerFailure.kind === "429") return false;
  return Boolean(m.nextRetryAt && now < Date.parse(m.nextRetryAt));
}
// Worker-BLOCKED repair (2026-12-27 live P1: Deploy worker returned
// status=blocked claiming approval was awaited when the gate was already
// approved; no button, pipeline looped). Distinct from provider ladder:
// the model DID produce output, so repair = corrected context (blocker
// reason + recorded gate state) and a bounded re-run. Hard cap 2 repair
// rounds; never fake-verify, never infinite. Research basis: approval is
// workflow state, escalation after failure thresholds with history
// attached (STRATEGY-A-TO-Z.md hardening round 2).
export const WORKER_REPAIR_CAP = 2;
export const isWorkerBlocked = (m) => Boolean(m && ["blocked","failed"].includes(m.status)
  && (m.workerBlocked || /^worker reported blocked:/i.test(String(m.blockedReason || ""))));
export function workerRepairEligible(m) {
  if (!isWorkerBlocked(m) || isVerifyReject(m)) return false;
  return (m.workerRepairCount || 0) < WORKER_REPAIR_CAP;
}
// verify -> superseded: a duplicate awaiting verify beside a verified
// (done) same-stage mission is stale, not in flight (2026-12-27 live
// 6/7). Running has no superseded edge: in-flight work is never cut.
// Planning/lease resume helpers (audit P0-4): a mission still being planned
// (submission.state=planning, no plan) must never be claimed/run unplanned;
// stale planning (>65s: planner function died) is replanned by the server
// before run. A running mission whose lease expired is reclaimable.
export const PLANNING_STALE_MS = 65_000; // 55s planner window + 10s grace; 90s made 3 dead windows ~5min
export const isPlanningMission = (m) => m?.submission?.state === "planning" && !m?.plan;
export const isStalePlanning = (m, now = Date.now()) => isPlanningMission(m)
  && now - (Date.parse(m.submission?.at || "") || 0) >= PLANNING_STALE_MS;
export const LEASE_HEARTBEAT_STALE_MS = 75_000;
export const isLeaseLive = (m, now = Date.now()) => {
  const heartbeatAt = Number(m?.lease?.heartbeatAt || m?.lease?.claimedAt || 0);
  return Boolean(m?.status === "running" && m.lease && Number(m.lease.expiresAt) >= now
    && (!heartbeatAt || heartbeatAt >= now - LEASE_HEARTBEAT_STALE_MS));
};
export const isLeaseExpired = (m, now = Date.now()) => m?.status === "running" && !isLeaseLive(m, now);
// Supervisor roots coordinate; they spend no model call. Counting their
// leases toward the worker parallel cap let old stuck roots starve a
// fresh task's children (round-2 rerun). Actual worker/child missions
// still count, so the studio cap remains a real model-work cap.
export const isCoordinationRoot = (m) => Boolean(m && !m.parentMissionId
  && (m.orchestration?.steps?.length || String(m.lease?.owner || "").startsWith("main-office:orchestrator")));
export const runningWorkCount = (missions, now = Date.now(), excludeIds = new Set()) => {
  const archivedRoots = new Set(missions.filter((m) => m.archivedAt).map((m) => m.id));
  return missions.filter((m) => {
    if (excludeIds.has(m.id) || isCoordinationRoot(m) || m.archivedAt) return false;
    if (archivedRoots.has(m.rootMissionId) || archivedRoots.has(m.parentMissionId)) return false;
    // A sandbox interaction is remote work already paid for; locally it
    // is only a cheap poll (no model call, no quota). Counting poll
    // leases toward the model-work cap let three old sandbox polls
    // block a fresh task's step-3 child claim indefinitely.
    if (m.antigravity?.interactionId) return false;
    return isLeaseLive(m, now);
  }).length;
};
const TRANSITIONS = { queued: ["running", "blocked", "superseded"], running: ["verify", "queued", "blocked", "failed"], verify: ["done", "queued", "failed", "superseded"], blocked: ["queued", "superseded"], failed: ["queued", "superseded"], done: [], superseded: [] };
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
  modelQuotaUsed(modelId, model = null, day = today()) {
    const seen = new Set();
    return this.store.all("quotaLedger", (q) => (q.modelId === modelId || (model && q.model === model)) && q.day === day && q.status !== "released")
      .filter((q) => { const k = q.idempotencyKey || q.id; if (seen.has(k)) return false; seen.add(k); return true; }).length;
  }
  // True when this model/lane can still take one request today.
  quotaRoomFor(selected) {
    if (!selected) return false;
    if (!this.preflight(selected.lane, 1).ok) return false;
    if (selected.rpd && this.modelQuotaUsed(selected.modelId, selected.apiModel) >= selected.rpd) return false;
    return true;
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
    const providerRecoveryRun = requestNumber <= PROVIDER_RETRY_CAP && Boolean(freshMission.providerRecovery?.approvedAt)
      && (freshMission.providerRecovery.approvedForRequest === requestNumber
        || (requestNumber === 3 && !freshMission.providerRecovery.approvedForRequest));
    const workerRepairRun = Boolean(freshMission.workerRepair?.approvedAt)
      && freshMission.workerRepair.approvedForRequest === requestNumber
      && (freshMission.workerRepairCount || 0) <= WORKER_REPAIR_CAP;
    if (requestNumber > 2 && !providerRecoveryRun && !workerRepairRun) return { ok: false, reason: `request cap: a mission gets 1 request + 1 repair request (+ bounded provider-retry ladder to ${PROVIDER_RETRY_CAP} total for structured provider failures, + ${WORKER_REPAIR_CAP} recorded worker-blocked repair rounds), no more` };
    // Autonomy cap enforced, not just named: hard ceiling on model calls
    // per mission whatever path (ladder/repair/reclaim) asks for one more.
    if (requestNumber > AUTONOMY_CAPS.maxModelCalls)
      return { ok: false, reason: `autonomy cap: maxModelCalls=${AUTONOMY_CAPS.maxModelCalls} per mission reached — no model call made` };
    const pf = this.preflight(lane, 1); // selected model's lane budget; one request = one unit
    if (!pf.ok) return pf;
    // Cost ledger hard cap: enforced against the non-zero planning estimate
    // (estimateCostUsd) including THIS call's projected estimate, so the
    // cap trips before overspend instead of never (old $0 ledger).
    const estTokens = estimateTokens(`${freshMission.objective || ""} ${freshMission.context || ""}`) + 2000; // + output allowance
    const estCostUsd = estimateCostUsd(estTokens);
    // Per-task hard cap (always on, Rule 8): root + children combined,
    // checked with THIS call's estimate before any model call is made.
    const taskCap = taskCostCapUsd();
    const taskSpent = costLedgerForTask(this.store, freshMission).estCostUsd;
    if (taskSpent + estCostUsd > taskCap)
      return { ok: false, reason: `task cost cap: estimated $${taskSpent} on this task + $${estCostUsd} for this call would exceed WAIS_TASK_COST_CAP_USD=$${taskCap} — no model call made` };
    const costCap = dailyCostCapUsd();
    if (costCap != null && costLedgerToday(this.store, today()).estCostUsd + estCostUsd > costCap)
      return { ok: false, reason: `cost cap: estimated $${costLedgerToday(this.store, today()).estCostUsd} today + $${estCostUsd} for this call would exceed WAIS_DAILY_COST_CAP_USD=$${costCap} — no model call made` };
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
      estTokens, estCostUsd, // planning estimate (see estimateCostUsd), not billing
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
    const providerRecoveryRun = requestCount <= PROVIDER_RETRY_CAP && Boolean(m.providerRecovery?.approvedAt)
      && (m.providerRecovery.approvedForRequest === requestCount
        || (requestCount === 3 && !m.providerRecovery.approvedForRequest));
    const workerRepairRun = Boolean(m.workerRepair?.approvedAt)
      && m.workerRepair.approvedForRequest === requestCount
      && (m.workerRepairCount || 0) <= WORKER_REPAIR_CAP;
    if (requestCount > AUTONOMY_CAPS.maxModelCalls) { const e = new Error(`autonomy cap: maxModelCalls=${AUTONOMY_CAPS.maxModelCalls} per mission reached`); e.statusCode = 429; throw e; }
    if (requestCount > 2 && !providerRecoveryRun && !workerRepairRun) { const e = new Error("request cap reached (1 request + 1 repair already spent; provider-retry ladder / worker-blocked repair need a recorded approval)"); e.statusCode = 429; throw e; }
    const requests = [...(m.requests || []), { n: requestCount, at: new Date().toISOString(), mock, model, modelId, lane, reason, skills }];
    const updated = this.store.update("missions", missionId, { requestCount, requests });
    this.store.log("mission.request", { missionId, requestCount, mock, model, modelId, lane, reason, skills });
    appendMissionEvent(this.store, missionId, "model_request", { requestCount, mock, modelId, lane, reason });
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
    for (const [name, v] of [["clientId", clientId], ["projectId", projectId], ["parentMissionId", parentMissionId], ["rootMissionId", rootMissionId], ["serviceRequestId", serviceRequestId], ["teamService", teamService]])
      if (v != null && (typeof v !== "string" || v.length > 200)) throw new Error(`bad ${name}`);
    if (!Number.isInteger(teamDepth) || teamDepth < 0 || teamDepth > 10) throw new Error("bad teamDepth");
    // estimate is NOT client-controlled: one request = one quota unit.
    // (A client-sent estimate of 0/-50 previously bypassed quota entirely.)
    const estimate = 1;
    modelId = validateModelChoice(modelId); // allowlist: unknown/non-callable rejected
    const key = idempotencyKey || `${factory}:${title.trim().toLowerCase()}:${objective.trim().toLowerCase()}:${projectId || clientId || "personal"}`;
    // Prefer an ACTIVE duplicate over the oldest record: after a finished
    // mission is legitimately resubmitted (fresh mission, same key), a
    // third submission must find that fresh queued mission — picking the
    // oldest (done) record created a duplicate every resubmission.
    const dups = this.store.all("missions", (m) => m.idempotencyKey === key);
    const dup = dups.find((m) => ["queued", "running", "verify"].includes(m.status)) || dups[dups.length - 1];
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
      requestCount: 0, requests: [], providerFailure: null, workerBlocked: null, workerRepairCount: 0, workerRepair: null, providerRetryCount: 0, nextRetryAt: null, verifyRejectedAt: null, skillsApplied: null, injectedSkills: [], modelId, resolvedModelId: null, modelSource: null, voiceNotes: [], antigravity: null,
      parentMissionId, rootMissionId: rootMissionId || parentMissionId || null, serviceRequestId, teamDepth, teamService,
      // Bounded autonomy (research P0-2): server-set caps, never client-set.
      budget: { ...AUTONOMY_CAPS, estTokens: estimateTokens(objective + context) },
      evaluatorIters: 0,
    });
    this.store.log("mission.created", { missionId: mission.id, factory, lane: f.lane, estimate, modelId });
    appendMissionEvent(this.store, mission.id, "created", { factory, lane: f.lane, modelId });
    return { mission, deduplicated: false };
  }

  transition(mission, to, patch = {}) {
    if (!canTransition(mission.status, to)) throw new Error(`illegal transition ${mission.status} -> ${to}`);
    // Hardening 2: blockedReason is provider/user text stored + shown +
    // notified — secret shapes never reach storage (single choke point
    // covers blockMission, verify-reject, provider ladder).
    if (typeof patch.blockedReason === "string") patch = { ...patch, blockedReason: redactSecrets(patch.blockedReason) };
    const from = mission.status; // capture BEFORE update: store.update mutates the same object, so reading mission.status afterwards logged from===to
    const m = this.store.update("missions", mission.id, { status: to, statusAt: new Date().toISOString(), ...patch });
    this.store.log("mission.transition", { missionId: mission.id, from, to });
    appendMissionEvent(this.store, mission.id, "transition", { from, to });
    // Notification hook (WhatsApp done/blocked): fire-and-forget here; the
    // server tracks the promise and awaits it before answering, so a
    // serverless freeze cannot silently drop the send. Hook errors never
    // break the transition itself.
    if (this.onTransition) { try { this.onTransition(m, to); } catch {} }
    return m;
  }

  // Mark a stale duplicate pipeline mission superseded by the verified
  // same-stage mission (2026-12-27 live: objective wording change made
  // planning create a 2nd Deploy task; repair verified the original and
  // the duplicate stayed queued, project stuck at 6/7). Recorded, never
  // deleted, terminal — counts exclude it, UI notes it honestly.
  supersedeMission(missionId, { byMissionId = null, reason = "" } = {}) {
    const m = this.store.get("missions", missionId);
    if (!m) throw new Error("mission not found");
    if (m.status === "superseded") return m;
    const out = this.transition(m, "superseded", {
      supersededBy: byMissionId, supersededAt: new Date().toISOString(),
      supersededReason: String(reason || "duplicate of verified same-stage mission").slice(0, 500),
      lease: null, nextRetryAt: null,
    });
    this.store.log("mission.superseded", { missionId, byMissionId });
    return out;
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
    if (token && m.lease?.token !== token) throw new Error("lease fence mismatch: claim was taken over");
    return this.store.update("missions", missionId, { lease: { ...m.lease, expiresAt: Date.now() + leaseMs, heartbeatAt: Date.now() } });
  }
  // BF-01 gate: persist our claim, reload latest, verify token still ours.
  // Returns fresh mission, or null if another instance won the claim.
  async confirmClaim(missionId, token) {
    if (!token) return this.store.get("missions", missionId);
    await this.store.flush();
    if (this.store.degraded) return null; // claim not durable: spend nothing
    await this.store.refresh(true);
    if (this.store.degraded) return null;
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
    if (this.store.degraded) return null; // quota reserve not durable
    await this.store.refresh(true);
    if (this.store.degraded) return null;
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
    const done = this.transition(m, "verify", { evidence, lease: null, providerFailure: null, nextRetryAt: null, skillsApplied: evidence.skills_applied || null });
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
    if (verdict.pass) {
      const done = this.transition(m, "done", { providerFailure: null, nextRetryAt: null, result: { verifiedAt: new Date().toISOString(), notes: verdict.notes || "" } });
      // Artifact registry status follows the mission (was stuck "verify").
      for (const a of this.store.all("artifacts", (x) => x.missionId === missionId && x.status === "verify"))
        this.store.update("artifacts", a.id, { status: "verified" });
      return done;
    }
    // Repair round is spent by REQUESTS, not attempts: a crash-resume
    // increments attempts without a new request and must not eat the repair.
    // A verify-reject is NEVER a provider failure, even if the notes
    // mention 503: clear the structured flag and stamp the reject.
    const rejectPatch = { providerFailure: null, nextRetryAt: null, verifyRejectedAt: new Date().toISOString(), evaluatorIters: (m.evaluatorIters || 0) + 1 };
    if ((m.requestCount || 0) >= 2 || rejectPatch.evaluatorIters >= AUTONOMY_CAPS.evaluatorIters) return this.transition(m, "failed", { ...rejectPatch, blockedReason: `verification failed after repair round (evaluator iters ${rejectPatch.evaluatorIters}/${AUTONOMY_CAPS.evaluatorIters}): ${verdict.notes || ""}` });
    return this.transition(m, "queued", { ...rejectPatch, blockedReason: `repair round: ${verdict.notes || ""}`, antigravity: null }); // one repair round only; fresh interaction if Antigravity
  }
  // opts.providerFailure ({kind:"503"|"timeout"|"429-short"|"429", ...}) is
  // set ONLY by the workers' provider-error path. Every other block clears
  // it, so a stale flag can never grant recovery for a non-provider block.
  // Backoff nextRetryAt is stamped when the ladder is past first recovery
  // (requestCount>=3) and cap remains; injectable clock/random for tests.
  blockMission(missionId, reason, { providerFailure = null, workerBlocked = null, now = Date.now(), random = Math.random } = {}) {
    const m = this.store.get("missions", missionId);
    if (!m) throw new Error("mission not found");
    const rc = m.requestCount || 0;
    const pf = providerFailure && STRUCTURED_KINDS.includes(providerFailure.kind)
      ? { ...providerFailure, at: new Date(now).toISOString(), requestCount: rc } : null;
    const retryDelayMs = pf?.retryDelaySec ? Math.min(900000, Math.max(5000, pf.retryDelaySec * 1000)) : null;
    const nextRetryAt = pf && rc >= 2 && rc < PROVIDER_RETRY_CAP
      && (rc >= 3 || ["429", "429-short", "429-perday", "input-limit"].includes(pf.kind))
      ? new Date(now + (retryDelayMs || providerRetryDelayMs(Math.max(m.providerRetryCount || 1, 1), random))).toISOString() : null;
    return this.transition(m, "blocked", { blockedReason: reason, lease: null,
      providerFailure: pf, nextRetryAt, workerBlocked: workerBlocked || null,
      // A NEW provider/worker block supersedes an old verify-reject stamp:
      // otherwise recoveryEligible/workerRepairEligible stay false forever
      // (verify-reject -> repair run -> 503 had no recovery path).
      ...((pf || workerBlocked) ? { verifyRejectedAt: null } : {}),
      ...(pf ? { lastProviderFailure: pf } : {}) });
  }
  // Real-user retry: a blocked/failed mission (no key then, quota then,
  // model error then) can be queued again once the cause is fixed.
  // Normal cap: 1 request + 1 repair. ONE exception (2026-12-27): when the
  // spent requests died on provider failure (503/timeout/overloaded, no
  // output — e.g. brain 503 then Flash Lite auto-recovery 503), a manual
  // provider-recovery requeue is allowed, then the bounded ladder
  // (rotation + backoff, cap 6 total). Project/progress are preserved —
  // same mission, same projectId. Switching itself spends NO quota.
  requeueMission(missionId, { modelId = null, now = Date.now(), workerRepair = false, repairContext = "" } = {}) {
    const m = this.store.get("missions", missionId);
    if (!m) throw new Error("mission not found");
    if (!["blocked", "failed"].includes(m.status)) throw new Error(`only blocked/failed missions can be requeued (this one is ${m.status})`);
    const switchTo = modelId == null ? null : validateModelChoice(modelId); // allowlist
    const rc = m.requestCount || 0;
    const providerRecovery = rc >= 2 && recoveryEligible(m, { now });
    const workerRepairRun = workerRepair && workerRepairEligible(m);
    if (workerRepair && isWorkerBlocked(m) && !workerRepairRun) {
      const e = new Error(`worker-blocked repair cap reached (${WORKER_REPAIR_CAP} repair rounds spent) — a human decision or a new mission is needed, no more automatic repair`);
      e.statusCode = 429; e.code = "worker_repair_cap"; throw e;
    }
    if (rc >= 2 && !providerRecovery && !workerRepairRun) {
      if (providerRetryWaiting(m, { now })) {
        const e = new Error(`provider retry waiting: backoff until ${m.nextRetryAt} (retry ${m.providerRetryCount || 0}, cap ${PROVIDER_RETRY_CAP} total requests) — requeue after that time`);
        e.statusCode = 429; e.code = "provider_retry_backoff"; e.nextRetryAt = m.nextRetryAt; throw e;
      }
      const e = new Error(`request cap reached (1 request + 1 repair already spent${rc >= PROVIDER_RETRY_CAP ? `; provider-retry ladder cap ${PROVIDER_RETRY_CAP} reached` : ""}) — add a new mission instead`);
      e.statusCode = 429; throw e;
    }
    const patch = { lastBlockedReason: m.blockedReason, blockedReason: null, lease: null, antigravity: null,
      providerFailure: null, nextRetryAt: null, workerBlocked: null };
    if (workerRepairRun) {
      const round = (m.workerRepairCount || 0) + 1;
      patch.workerRepairCount = round;
      patch.workerRepair = { approvedAt: new Date(now).toISOString(), approvedForRequest: rc + 1, round,
        cap: WORKER_REPAIR_CAP, cause: String(m.blockedReason || "").slice(0, 500) };
      // Corrected context rides on the mission itself so the next context
      // pack (and any crash-resume) carries blocker + gate state.
      const note = String(repairContext || "").slice(0, 4000);
      if (note) patch.context = `${m.context || ""}\n\nWORKER-BLOCKED REPAIR ROUND ${round}/${WORKER_REPAIR_CAP} — previous blocker: ${String(m.blockedReason || "").slice(0, 500)}\n${note}`.slice(-20000);
    }
    if (providerRecovery) {
      // Ladder rotation wins over a caller-passed model: alternate models
      // (3.5 Flash Lite -> 3.1 Flash Lite -> Gemma 4 31B -> back) so a
      // model-specific 503 streak is not retried on the same model.
      const lastModelId = m.requests?.at(-1)?.modelId || m.resolvedModelId || m.modelId || null;
      const target = nextProviderRetryModel(lastModelId);
      const providerRetryCount = (m.providerRetryCount || 0) + 1;
      patch.modelId = target; patch.resolvedModelId = target; patch.modelSource = "provider-recovery";
      patch.providerRetryCount = providerRetryCount;
      patch.providerRecovery = { approvedAt: new Date(now).toISOString(), usedAt: new Date(now).toISOString(),
        approvedForRequest: rc + 1, providerRetryCount, rotationFrom: lastModelId,
        fromRequestCount: rc, cause: String(m.blockedReason || "").slice(0, 200), modelId: target };
    } else if (switchTo) { patch.modelId = switchTo; patch.resolvedModelId = switchTo; patch.modelSource = "recovery-switch"; }
    const r = this.transition(m, "queued", patch);
    this.store.log("mission.requeued", { missionId, was: m.blockedReason, modelId: patch.modelId || switchTo, providerRecovery, workerRepair: workerRepairRun, workerRepairRound: patch.workerRepairCount ?? m.workerRepairCount ?? 0,
      providerRetryCount: patch.providerRetryCount ?? m.providerRetryCount ?? 0 });
    return r;
  }
}
