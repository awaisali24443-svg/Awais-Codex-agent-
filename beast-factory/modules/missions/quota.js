// Engine quota layer: lane/model budgets, reserve/dispatch/spend, request
// recording, cross-instance quota arbitration. Chain: EngineQuota (this)
// -> EngineLease (lease.js) -> Engine (engine.js).
import { LANES } from "../../src/config.js";
import { modelById } from "../models/backend.js";
import { today } from "../storage/backend.js";
import { AUTONOMY_CAPS, appendMissionEvent, estimateTokens, estimateCostUsd, dailyCostCapUsd, costLedgerToday, taskCostCapUsd, costLedgerForTask } from "../reliability/backend.js";
import { PROVIDER_RETRY_CAP, WORKER_REPAIR_CAP } from "./transitions.js";

export class EngineQuota {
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
  // When the caller names its request (entryId/requestNumber) ONLY that
  // reservation moves — never the first reserved row, which may belong
  // to a different (repair/fallback) request. A stale runner (fence
  // mismatch) dispatches/spends nothing and gets null.
  dispatchQuota(mission, { workerId = null, token = null, requestNumber = null, entryId = null } = {}) {
    if ((workerId != null || token != null) && !this.leaseFenceOk(mission.id, { workerId, token })) return null;
    const rows = this.store.all("quotaLedger", (q) => q.missionId === mission.id && ["reserved", "dispatched"].includes(q.status));
    const e = entryId ? rows.find((q) => q.id === entryId)
      : requestNumber ? rows.find((q) => q.requestNumber === requestNumber)
      : rows.find((q) => q.status === "reserved");
    // reserveQuota reuses a still-dispatched entry on crash-resume /
    // fallback; re-dispatching that named entry is idempotent, not a
    // lost lease. (Returning null here wedged the provider ladder as
    // claim_lost for the legitimate owner.) Fence check above is the
    // ownership gate; an unnamed dispatch still only moves reserved.
    if (e && e.status === "reserved") this.store.update("quotaLedger", e.id, { status: "dispatched", phase: "dispatched", dispatchedAt: new Date().toISOString() });
    return e || null;
  }
  spendQuota(mission, phase = "confirmed", { workerId = null, token = null, requestNumber = null, entryId = null } = {}) {
    if ((workerId != null || token != null) && !this.leaseFenceOk(mission.id, { workerId, token })) return null;
    const rows = this.store.all("quotaLedger", (q) => q.missionId === mission.id && ["reserved", "dispatched"].includes(q.status));
    let e = entryId ? rows.find((q) => q.id === entryId)
      : requestNumber ? rows.find((q) => q.requestNumber === requestNumber) : rows[0];
    // Ledger/requestCount divergence (legacy or pre-ledger requests):
    // the caller names the request that just ran, but its row carries a
    // different number. If exactly one row is dispatched, that IS the
    // call that just finished — spend it instead of leaving it
    // dispatched to be silently reused for the next call.
    if (!e && !entryId && requestNumber) {
      const dispatched = rows.filter((q) => q.status === "dispatched");
      if (dispatched.length === 1) e = dispatched[0];
    }
    if (e) this.store.update("quotaLedger", e.id, { status: "spent", phase });
    return e || null;
  }
  // Called exactly once per model request actually made (mock = simulated).
  recordRequest(missionId, { mock = false, model = null, modelId = null, lane = null, reason = "mission", skills = [], requestNumber = null, workerId = null, token = null } = {}) {
    if ((workerId != null || token != null) && !this.leaseFenceOk(missionId, { workerId, token })) return null; // stale runner records nothing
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
}
