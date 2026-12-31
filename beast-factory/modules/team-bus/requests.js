// Service-request lifecycle (split from backend.js; backend.js re-exports).
import { factoryBySlug } from "../factories/registry.js";
import { MAX_TEAM_DEPTH, SERVICE_REQUEST_CAP } from "./data.js";
import { err, now, text, routeService } from "./services.js";
import { teamStatus } from "./status.js";

// ---- request lifecycle ----------------------------------------------------
function trimServiceRequests(store) {
  const all = store.data.serviceRequests || [];
  if (all.length <= SERVICE_REQUEST_CAP) return;
  // Cap 300: oldest terminal first; active requests are last to go.
  const terminal = all.filter((r) => ["done", "blocked"].includes(r.status));
  const active = all.filter((r) => !["done", "blocked"].includes(r.status));
  store.data.serviceRequests = [...terminal, ...active].slice(-SERVICE_REQUEST_CAP)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  store.save();
}
function ancestorFactories(store, mission) {
  const chain = []; let cur = mission, guard = 0;
  while (cur?.parentMissionId && guard++ < 50) {
    cur = store.get("missions", cur.parentMissionId);
    if (cur) chain.push(cur.factory);
  }
  return chain;
}

export function createServiceRequest(engine, input = {}) {
  const store = engine.store;
  const parent = input.missionId || input.parentMissionId
    ? store.get("missions", input.missionId || input.parentMissionId) : null;
  if ((input.missionId || input.parentMissionId) && !parent) throw err(404, "mission_not_found", "parent mission not found");
  const fromFactory = text(input.fromFactory || input.requesterFactory || parent?.factory, 60);
  if (!factoryBySlug(fromFactory)) throw err(400, "unknown_factory", `unknown requester factory: ${fromFactory || "(missing)"}`);
  if (parent && parent.factory !== fromFactory)
    throw err(400, "requester_mismatch", `parent mission belongs to ${parent.factory}, not ${fromFactory}`);
  const need = text(input.need || input.objective || input.title, 4000);
  const { service, routing } = routeService({
    serviceId: input.serviceId, service: input.service,
    toFactory: input.toFactory || input.helperFactory || null, need });
  const toFactory = service.factory;
  // Deadlock protection (409): self loop, cycle, max depth.
  if (toFactory === fromFactory)
    throw err(409, "self_loop", `${fromFactory} cannot request its own service ${service.id} — a factory does its own work or asks a teammate`);
  const depth = (parent?.teamDepth || 0) + 1;
  if (depth > MAX_TEAM_DEPTH)
    throw err(409, "max_depth", `team depth ${depth} exceeds MAX_TEAM_DEPTH ${MAX_TEAM_DEPTH} — Main Office must re-plan instead of nesting deeper`);
  if (parent && ancestorFactories(store, parent).includes(toFactory))
    throw err(409, "cycle_deadlock", `${toFactory} is already waiting upstream in this chain — asking it again would deadlock the team`);
  const rootMissionId = parent ? (parent.rootMissionId || parent.id) : null;
  // Cycle scope = ONE mission chain (same root). Parentless requests are
  // independent filings — their children run standalone, so applying the
  // cycle check globally (the old behaviour) false-blocked unrelated pairs
  // like main-office→code followed by an unrelated code→main-office ask.
  const active = rootMissionId
    ? store.all("serviceRequests", (r) => ["requested", "accepted"].includes(r.status) && r.rootMissionId === rootMissionId)
    : [];
  // Active edge to->from plus new from->to in the same root = cycle.
  if (active.some((r) => r.fromFactory === toFactory && r.toFactory === fromFactory))
    throw err(409, "cycle_deadlock", `${toFactory} already has an open request to ${fromFactory} in this chain — completing that first avoids deadlock`);
  // Input contract: required fields, need text fills the first one.
  const svcInput = (input.input && typeof input.input === "object" && !Array.isArray(input.input)) ? { ...input.input } : {};
  if (JSON.stringify(svcInput).length > 8000)
    throw err(400, "service_input_invalid", "service input too large (max 8000 characters total)");
  const required = service.input?.required || [];
  if (need && required[0] && svcInput[required[0]] == null) svcInput[required[0]] = need;
  const missing = required.filter((k) => svcInput[k] == null || (typeof svcInput[k] === "string" && !svcInput[k].trim()));
  if (missing.length) throw err(400, "service_input_invalid", `service ${service.qualifiedId} needs input: ${missing.join(", ")}`, { missing });
  const helper = factoryBySlug(toFactory);
  const req = store.insert("serviceRequests", {
    fromFactory, toFactory, serviceId: service.id, qualifiedId: service.qualifiedId,
    routing, need, input: svcInput, outputContract: service.output || null,
    handler: service.handler || "model",
    parentMissionId: parent?.id || null, rootMissionId,
    projectId: parent?.projectId || input.projectId || null,
    clientId: parent?.clientId || null,
    depth, status: "requested", childMissionId: null, response: null,
    // trigger: "manual" (API/UI) or the one bounded autonomous trigger
    // "auto-evidence-validation" (workers finishEvidence) — recorded so
    // auto-filed requests are never mistaken for human filings.
    trigger: text(input.trigger, 60) || "manual",
    blockedReason: null, quota: { lane: helper.lane, requests: 0, units: 0, repairException: false },
    history: [{ at: now(), status: "requested", note: `${fromFactory} asked ${toFactory} for ${service.id} via Main Office (${routing} routing${input.trigger ? `, trigger ${text(input.trigger, 60)}` : ""})` }],
  });
  trimServiceRequests(store);
  store.log("team.requested", { requestId: req.id, fromFactory, toFactory, serviceId: service.id, routing, depth, parentMissionId: req.parentMissionId });
  return { request: store.get("serviceRequests", req.id) || req };
}

export function transitionRequest(store, id, to, patch = {}, note = "") {
  const r = store.get("serviceRequests", id);
  if (!r) throw err(404, "request_not_found", "service request not found");
  const allowed = { requested: ["accepted", "blocked"], accepted: ["done", "blocked"], done: [], blocked: [] };
  if (!allowed[r.status]?.includes(to))
    throw err(409, "illegal_transition", `service request is ${r.status} — cannot move to ${to}`);
  const updated = store.update("serviceRequests", id, { status: to, ...patch,
    history: [...(r.history || []), { at: now(), status: to, note }] });
  store.log(`team.${to}`, { requestId: id, fromFactory: r.fromFactory, toFactory: r.toFactory, serviceId: r.serviceId, note });
  return updated;
}
export const acceptServiceRequest = (engine, id) =>
  ({ request: transitionRequest(engine.store, id, "accepted", {}, "Main Office routed it; helper accepted") });
export function blockServiceRequest(engine, id, reason = "") {
  const r = transitionRequest(engine.store, id, "blocked",
    { blockedReason: text(reason, 500) || "blocked without a stated reason" }, text(reason, 500));
  return { request: r };
}
export function completeServiceRequest(engine, id, body = {}) {
  const store = engine.store;
  const r = store.get("serviceRequests", id);
  if (!r) throw err(404, "request_not_found", "service request not found");
  const output = (body.output && typeof body.output === "object" && !Array.isArray(body.output)) ? body.output : null;
  const summary = text(body.summary || body.response?.summary || output?.summary, 4000);
  if (!summary && !output) throw err(400, "response_required", "complete needs a summary or output object — evidence, not empty claims");
  const required = r.outputContract?.required || [];
  if (output) {
    const missing = required.filter((k) => output[k] == null || (typeof output[k] === "string" && !output[k].trim()));
    if (missing.length && !summary) throw err(400, "service_output_invalid", `output missing: ${missing.join(", ")}`, { missing });
  }
  if (output && JSON.stringify(output).length > 8000)
    throw err(400, "service_output_invalid", "output too large (max 8000 characters total)");
  const capStrings = (list) => (Array.isArray(list) ? list : [])
    .filter((x) => typeof x === "string").map((x) => x.slice(0, 500)).slice(0, 20);
  const response = { summary: summary || `${r.toFactory} completed ${r.serviceId}`,
    artifacts: capStrings(body.artifacts),
    evidence: capStrings(body.evidence),
    output, completedAt: now(), via: "manual-complete" };
  return { request: transitionRequest(store, id, "done", { response }, response.summary.slice(0, 200)) };
}

// Zero-model handlers: deterministic Main Office services, quota 0.
export function zeroModelResponse(engine, req) {
  const store = engine.store;
  if (req.serviceId === "collect-reports") {
    const status = teamStatus(store);
    return { summary: `Team status collected: ${status.map((f) => `${f.slug}=${f.state}`).join(", ")}`,
      artifacts: [], evidence: [`${store.all("missions").length} missions, ${store.all("serviceRequests").length} service requests in store`],
      output: { summary: "collected", factories: Object.fromEntries(status.map((f) => [f.slug, f.state])) } };
  }
  // triage-brief: deterministic keyword route suggestion, no model call.
  try {
    const { service } = routeService({ need: String(req.input.brief || req.need || "") });
    return { summary: `Brief triaged to ${service.qualifiedId} (${service.factoryName})`,
      artifacts: [], evidence: [`keyword routing matched ${service.qualifiedId}`],
      output: { factory: service.factory, objective: String(req.input.brief || req.need || "").slice(0, 500), missing: "" } };
  } catch (e) {
    return { summary: `Brief needs Awais/Main Office clarification: ${e.message}`,
      artifacts: [], evidence: [`routing returned ${e.code || "no match"}`],
      output: { factory: "main-office", objective: String(req.input.brief || req.need || "").slice(0, 500), missing: e.message } };
  }
}
