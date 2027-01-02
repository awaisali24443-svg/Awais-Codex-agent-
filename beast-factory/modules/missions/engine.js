// Engine: mission creation/dedupe, transitions, verify/block/requeue.
// Quota methods in quota.js, lease/claim methods in lease.js (class chain).
import { factoryBySlug } from "../../src/config.js";
import { validateModelChoice } from "../models/backend.js";
import { redactSecrets } from "../security/backend.js";
import { AUTONOMY_CAPS, appendMissionEvent, estimateTokens } from "../reliability/backend.js";
import { EngineLease } from "./lease.js";
import { STRUCTURED_KINDS, PROVIDER_RETRY_CAP, WORKER_REPAIR_CAP, canTransition, providerRetryDelayMs, nextProviderRetryModel, recoveryEligible, providerRetryWaiting, isWorkerBlocked, workerRepairEligible } from "./transitions.js";

// Tenant scope for mission dedupe (bugfix 2026-12-31, HIGH cross-client
// leak): an idempotency key only dedupes inside ONE tenant. A project
// mission scopes to its project (which tenancy-checks to exactly one
// client, so two projects of the same client never share a key either);
// a client mission with no project scopes to the client; everything else
// is the owner's personal scope. Computed from clientId/projectId — not
// from the stored idempotencyScope field — so legacy missions inserted
// before that field existed scope correctly too. Exported so call sites
// that pre-check dedupe outside this module (HTTP route, storage merge)
// can apply the identical scoping instead of matching the raw key
// globally.
export function missionDedupeScope({ clientId = null, projectId = null } = {}) {
  if (projectId) return `project:${projectId}`;
  if (clientId) return `client:${clientId}`;
  return "personal";
}
export function sameMissionDedupeScope(a, b) {
  return missionDedupeScope(a || {}) === missionDedupeScope(b || {});
}

export class Engine extends EngineLease {
  constructor(store) { super(); this.store = store; this.inFlight = new Set(); this.onTransition = null; } // missions this process is running right now; onTransition(mission, to) optional hook (WhatsApp notifications), set by server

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
    // Tenancy BEFORE dedupe (was after: a colliding idempotency key
    // returned another client's mission and never reached this check).
    // A mission's project must belong to its client; resolving clientId
    // from the project here also fixes the dedupe scope below.
    if (projectId) {
      const p = this.store.get("projects", projectId);
      if (!p) throw new Error("project not found");
      if (clientId && p.clientId !== clientId) throw new Error("tenancy violation: project belongs to another client");
      clientId = p.clientId;
    }
    const scope = missionDedupeScope({ clientId, projectId });
    const key = idempotencyKey || `${factory}:${title.trim().toLowerCase()}:${objective.trim().toLowerCase()}:${projectId || clientId || "personal"}`;
    // Prefer an ACTIVE duplicate over the oldest record: after a finished
    // mission is legitimately resubmitted (fresh mission, same key), a
    // third submission must find that fresh queued mission — picking the
    // oldest (done) record created a duplicate every resubmission.
    // The key match is tenant-scoped: the same explicit key under a
    // different client/project (or personal) is a different mission,
    // never a duplicate of — or a leak of — the other tenant's mission.
    // The stored key stays verbatim (pipeline/regen/frontend lookups
    // match on it); scoping lives in this comparison + idempotencyScope.
    const dups = this.store.all("missions", (m) => m.idempotencyKey === key && missionDedupeScope(m) === scope)
      .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.id).localeCompare(String(b.id)));
    const dup = dups.find((m) => ["queued", "running", "verify"].includes(m.status)) || dups[dups.length - 1];
    // Project missions dedupe forever (pipeline re-runs must not recreate
    // them). Personal missions dedupe only while active — re-adding the
    // same task after it finished/blocked creates a fresh mission.
    if (dup && (projectId || idempotencyKey || ["queued", "running", "verify"].includes(dup.status)))
      return { mission: dup, deduplicated: true };
    const mission = this.store.insert("missions", {
      clientId, projectId, factory, kind, title: title.trim(), objective: objective.trim(), context,
      status: "queued", statusAt: new Date().toISOString(), lane: f.lane, estimate, idempotencyKey: key, idempotencyScope: scope,
      // Explicit/project keys dedupe forever; a derived personal key only
      // dedupes while active (legit resubmit after done/blocked). The
      // merge/confirm dedupe needs to tell the two apart.
      idempotencyExplicit: Boolean(idempotencyKey || projectId),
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

  // Cross-instance dedupe gate (audit P1): createMission is synchronous,
  // so two instances can each insert the same key before either write
  // lands. Before acting on a freshly created mission (running it,
  // spending quota), the caller awaits this: flush our insert, refresh,
  // then verify we are the deterministic survivor (earliest createdAt,
  // then id) for the key. A losing duplicate is superseded, never run.
  // Returns null when storage is degraded (not durable: act on nothing).
  async confirmMissionDedupe(missionId) {
    // A flush/refresh throw is the same not-durable state as degraded:
    // return null so callers pause as storage_wait (202) instead of
    // leaking a raw 503 for a task that is safely saved locally.
    try { await this.store.flush?.(); } catch { return null; }
    if (this.store.degraded) return null;
    try { await this.store.refresh?.(true); } catch { return null; }
    if (this.store.degraded) return null;
    const mine = this.store.get("missions", missionId);
    if (!mine) return null;
    // No key = nothing to dedupe against (a null key must never group
    // unrelated keyless missions together and supersede them).
    if (!mine.idempotencyKey)
      return { mission: mine, deduplicated: false, confirmed: mine.status !== "superseded" };
    // Tenant-scoped like createMission: another client/project holding
    // the same explicit key is not in this group, so it can neither
    // become the survivor returned to this caller nor be superseded by
    // (or supersede) this tenant's mission.
    const scope = missionDedupeScope(mine);
    const group = this.store.all("missions", (m) => m.idempotencyKey === mine.idempotencyKey && missionDedupeScope(m) === scope)
      .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")) || String(a.id).localeCompare(String(b.id)));
    const active = group.filter((m) => ["queued", "running", "verify"].includes(m.status));
    let survivor = null, victims = [];
    if (active.length > 1) { survivor = active[0];
      const t0 = Date.parse(survivor.createdAt || "") || 0;
      victims = active.slice(1).filter((m) => Math.abs((Date.parse(m.createdAt || "") || 0) - t0) <= 5 * 60e3);
      if (!victims.length) survivor = null; }
    else if (group.some((m) => m.idempotencyExplicit) && group.length > 1) {
      survivor = group.find((m) => m.status !== "superseded") || group[0];
      victims = group.filter((m) => m.id !== survivor.id
        && ["queued", "running", "verify", "blocked", "failed"].includes(m.status));
    }
    if (!survivor) return { mission: mine, deduplicated: false, confirmed: mine.status !== "superseded" };
    for (const v of victims)
      this.store.update("missions", v.id, { status: "superseded", lease: null,
        supersededBy: survivor.id, supersededAt: new Date().toISOString(),
        supersededReason: "duplicate idempotencyKey: earliest mission survives (cross-instance dedupe)" });
    const confirmed = survivor.id === mine.id && mine.status !== "superseded";
    return { mission: this.store.get("missions", survivor.id), deduplicated: !confirmed, confirmed };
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
  blockMission(missionId, reason, { providerFailure = null, workerBlocked = null, now = Date.now(), random = Math.random, workerId = null, token = null } = {}) {
    const m = this.store.get("missions", missionId);
    if (!m) throw new Error("mission not found");
    // Stale runner blocks nothing (audit P1): a runner that lost the
    // lease must not block the new owner's mission. No-op + audit log;
    // callers naming no fence (supervisor root, tests) are unchanged.
    if ((workerId != null || token != null) && !this.leaseFenceOk(missionId, { workerId, token })) {
      this.store.log("mission.blockRefusedStaleRunner", { missionId, workerId });
      return m;
    }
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
