// Service-request execution (split from backend.js; backend.js re-exports).
import { err, now, findService } from "./services.js";
import { transitionRequest, zeroModelResponse } from "./requests.js";
// Execute: spawn the helper's child mission and run it (injected runner).
// Quota: 1 request = 1 mission on the HELPER lane; a repair/auto-recovery
// second request is recorded as the exception, never hidden. Zero-model
// handlers run deterministically at quota 0.
export async function executeServiceRequest(engine, id, { runMission, env = process.env, fetchImpl } = {}) {
  const store = engine.store;
  let req = store.get("serviceRequests", id);
  if (!req) throw err(404, "request_not_found", "service request not found");
  if (["done", "blocked"].includes(req.status))
    throw err(409, "already_terminal", `service request is already ${req.status} — file a new request to retry`);
  if (req.status === "requested") req = transitionRequest(store, id, "accepted", {}, "auto-accepted on execute");
  const parent = req.parentMissionId ? store.get("missions", req.parentMissionId) : null;
  const service = findService(req.toFactory, req.serviceId);
  let child = req.childMissionId ? store.get("missions", req.childMissionId) : null;
  if (!child) {
    const inputLines = Object.entries(req.input || {}).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n");
    const created = engine.createMission({
      factory: req.toFactory, kind: "team-service",
      title: `Team: ${req.fromFactory} needs ${req.serviceId}`.slice(0, 200),
      objective: (req.need || inputLines || service.description).slice(0, 4000),
      context: [`Service ${req.qualifiedId} for ${req.fromFactory} via Main Office (team bus).`,
        parent ? `Parent mission: "${parent.title}" (${parent.factory}) — objective: ${parent.objective}` : "No parent mission.",
        `Input contract values:\n${inputLines}`,
        `Output contract required: ${(service.output?.required || []).join(", ")}`].join("\n"),
      projectId: req.projectId, clientId: req.clientId,
      parentMissionId: req.parentMissionId, rootMissionId: req.rootMissionId,
      serviceRequestId: req.id, teamDepth: req.depth, teamService: req.qualifiedId,
      idempotencyKey: `team:${req.id}`,
    });
    child = created.mission;
    req = store.update("serviceRequests", id, { childMissionId: child.id });
    store.log("team.childMission", { requestId: id, childMissionId: child.id, toFactory: req.toFactory, lane: child.lane });
  }
  // Crash-window heal: if a previous execute finished the child mission but
  // the process froze before transitioning THIS request, re-executing must
  // finalize from the child's evidence instead of claiming a finished
  // mission (409 / "not claimable" forever). Applies to both handlers.
  if (["verify", "done"].includes(child.status) && child.evidence && req.status !== "done") {
    const ledger = engine.quotaEntriesFor(child.id);
    const quota = (service.handler || req.handler) === "zero-model"
      ? { lane: child.lane, requests: 0, units: 0, repairException: false, zeroModel: true }
      : { lane: child.lane, requests: child.requestCount || 0, units: ledger.length,
          repairException: (child.requestCount || 0) > 1,
          ...(child.autoRecovery ? { autoRecovery: child.autoRecovery } : {}) };
    const response = { summary: child.evidence.summary || "", artifacts: child.evidence.artifacts || [],
      evidence: child.evidence.evidence || [], risks: child.evidence.risks || [],
      output: null, childStatus: child.status, completedAt: now(), via: "child-mission (finalized on re-execute)" };
    const done = transitionRequest(store, id, "done", { response, quota },
      `${req.toFactory} helped ${req.fromFactory}: ${response.summary.slice(0, 160)}`);
    return { request: done, mission: child, quota };
  }
  if ((service.handler || req.handler) === "zero-model") {
    const workerId = `main-office:${Math.random().toString(36).slice(2, 10)}`;
    const claimed = engine.claimMission(child.id, workerId);
    if (!claimed) throw err(409, "child_not_claimable", `child mission is ${child.status} — cannot execute now`);
    const response = { ...zeroModelResponse(engine, req), completedAt: now(), via: "zero-model-handler" };
    const evidence = { status: "done", mock: false, zeroModel: true, summary: response.summary,
      artifacts: response.artifacts, evidence: response.evidence, risks: [], next: "none", skills_applied: [] };
    engine.completeToVerify(child.id, workerId, evidence, claimed.lease?.token);
    engine.verifyMission(child.id, { pass: true, notes: "zero-model deterministic handler — verified by code, quota 0" });
    const done = transitionRequest(store, id, "done",
      { response, quota: { lane: child.lane, requests: 0, units: 0, repairException: false, zeroModel: true } },
      "zero-model handler completed, quota 0");
    return { request: done, mission: store.get("missions", child.id), quota: done.quota };
  }
  if (typeof runMission !== "function")
    throw err(500, "runner_not_injected", "execute requires injected runMission from the composition root");
  const workerId = `main-office:${Math.random().toString(36).slice(2, 10)}`;
  const claimed = engine.claimMission(child.id, workerId);
  if (!claimed) {
    const cur = store.get("missions", child.id);
    return { request: req, mission: cur, note: `child mission is ${cur.status} — not claimable right now (sole-writer lock or already running)` };
  }
  const r = await runMission(engine, claimed, { workerId, env, fetchImpl });
  const after = store.get("missions", child.id);
  const ledger = engine.quotaEntriesFor(child.id);
  const quota = { lane: child.lane, requests: after.requestCount || 0, units: ledger.length,
    repairException: (after.requestCount || 0) > 1,
    ...(after.autoRecovery ? { autoRecovery: after.autoRecovery } : {}) };
  if (["verify", "done"].includes(after.status) && after.evidence) {
    const response = { summary: after.evidence.summary || "", artifacts: after.evidence.artifacts || [],
      evidence: after.evidence.evidence || [], risks: after.evidence.risks || [],
      output: null, childStatus: after.status, completedAt: now(), via: "child-mission" };
    const done = transitionRequest(store, id, "done", { response, quota },
      `${req.toFactory} helped ${req.fromFactory}: ${response.summary.slice(0, 160)}`);
    return { request: done, mission: after, quota, run: { ok: r.ok, reason: r.reason || null } };
  }
  if (["blocked", "failed"].includes(after.status)) {
    const blocked = transitionRequest(store, id, "blocked",
      { blockedReason: after.blockedReason || r.detail || r.reason || "child mission blocked", quota },
      after.blockedReason || r.reason || "child mission blocked");
    return { request: blocked, mission: after, quota, run: { ok: false, reason: r.reason || null, detail: r.detail || null } };
  }
  // Still running (Antigravity sandbox): request stays accepted, honestly.
  const updated = store.update("serviceRequests", id, { quota,
    history: [...(req.history || []), { at: now(), status: "accepted", note: `child mission ${after.status} — helper still working, poll the mission` }] });
  return { request: updated, mission: after, quota, run: { ok: r.ok, reason: r.reason || null, detail: r.detail || null } };
}
