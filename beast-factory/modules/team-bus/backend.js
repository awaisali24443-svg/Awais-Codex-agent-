// Team Bus — workers as a team, connected through Main Office only.
// A factory that needs help files a service request; Main Office routes it
// (explicit service or deterministic keywords), the helper factory runs a
// child mission (one request = one mission, helper lane), and the completed
// response feeds the requester's next context pack (evidence module).
// Factories never import each other — 0 cross-factory imports, asserted in
// factory tests; this module reads only factory DATA via the registry.
import { FACTORIES, factoryBySlug } from "../factories/registry.js";
import { MAX_TEAM_DEPTH, SERVICE_REQUEST_CAP } from "./data.js";
export { MAX_TEAM_DEPTH, SERVICE_REQUEST_CAP };

const err = (statusCode, code, message, extra = {}) => {
  const e = new Error(message); e.statusCode = statusCode; e.code = code; Object.assign(e, extra); return e;
};
const now = () => new Date().toISOString();
const text = (v, max) => typeof v === "string" ? v.trim().slice(0, max) : "";

// ---- service catalogue (owned by each factory's data.js) -----------------
export function teamServices() {
  return FACTORIES.flatMap((f) => (f.services || []).map((s) => ({
    ...s, factory: f.slug, factoryName: f.name, lane: f.lane,
    qualifiedId: `${f.slug}.${s.id}`,
  })));
}
export function servicesForFactory(slug) {
  const f = factoryBySlug(slug);
  if (!f) throw err(404, "unknown_factory", `unknown factory: ${slug}`);
  return (f.services || []).map((s) => ({ ...s, factory: f.slug, factoryName: f.name, lane: f.lane, qualifiedId: `${f.slug}.${s.id}` }));
}
export function findService(toFactory, serviceId) {
  return servicesForFactory(toFactory).find((s) => s.id === serviceId) || null;
}

// Deterministic routing: explicit service wins; otherwise keyword score.
// Tie at the top = routing_ambiguous (400) with candidates — model fallback
// is SIGNALING only (honest: no hidden model call spends quota here).
export function routeService({ serviceId = null, service = null, toFactory = null, need = "" } = {}) {
  const explicit = text(serviceId || service, 120);
  if (explicit) {
    let slug = toFactory, id = explicit;
    if (explicit.includes(".")) { const [a, ...rest] = explicit.split("."); slug = slug || a; id = rest.join("."); }
    if (slug) {
      const found = findService(slug, id);
      if (!found) throw err(400, "unknown_service", `unknown service: ${slug}.${id}`);
      return { service: found, routing: "explicit" };
    }
    const matches = teamServices().filter((s) => s.id === id);
    if (matches.length === 1) return { service: matches[0], routing: "explicit" };
    if (matches.length > 1) throw err(400, "routing_ambiguous", `service "${id}" exists in multiple factories — name the factory`, { candidates: matches.map((s) => s.qualifiedId), modelFallback: "signaling-only: no model call was made" });
    throw err(400, "unknown_service", `unknown service: ${id}`);
  }
  const hay = ` ${String(need || "").toLowerCase()} `;
  if (!hay.trim()) throw err(400, "routing_no_match", "name a service (serviceId) or describe the need for keyword routing");
  const scored = teamServices()
    .filter((s) => !toFactory || s.factory === toFactory)
    .map((s) => ({ s, score: (s.keywords || []).reduce((n, k) => n + (hay.includes(k.toLowerCase()) ? k.split(" ").length : 0), 0) }))
    .filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  if (!scored.length) throw err(400, "routing_no_match", "no factory service matched that need — pick from GET /api/team/services", { modelFallback: "signaling-only: no model call was made" });
  if (scored[1] && scored[1].score === scored[0].score)
    throw err(400, "routing_ambiguous", "need matches multiple services equally — name the service explicitly", {
      candidates: scored.filter((x) => x.score === scored[0].score).map((x) => x.s.qualifiedId),
      modelFallback: "signaling-only: no model call was made" });
  return { service: scored[0].s, routing: "keyword", score: scored[0].score };
}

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

function transitionRequest(store, id, to, patch = {}, note = "") {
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
function zeroModelResponse(engine, req) {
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

// ---- status + timeline ------------------------------------------------------
export function teamStatus(store) {
  const missions = store.all("missions");
  const requests = store.data.serviceRequests || [];
  return FACTORIES.map((f) => {
    const mine = missions.filter((m) => m.factory === f.slug);
    const incoming = requests.filter((r) => r.toFactory === f.slug && ["requested", "accepted"].includes(r.status));
    const outgoing = requests.filter((r) => r.fromFactory === f.slug && ["requested", "accepted"].includes(r.status));
    const counts = {
      working: mine.filter((m) => m.status === "running").length,
      queued: mine.filter((m) => m.status === "queued").length,
      verify: mine.filter((m) => m.status === "verify").length,
      blocked: mine.filter((m) => ["blocked", "failed"].includes(m.status)).length
        + requests.filter((r) => r.toFactory === f.slug && r.status === "blocked").length,
      waitingOnTeam: outgoing.length, helping: incoming.length,
      done: mine.filter((m) => m.status === "done").length,
    };
    const state = counts.working ? "working" : counts.blocked ? "blocked"
      : (counts.waitingOnTeam || counts.queued || counts.helping) ? "waiting" : "idle";
    return { slug: f.slug, name: f.name, lane: f.lane, icon: f.icon, state, counts,
      services: (f.services || []).map((s) => s.id) };
  });
}
export function missionTimeline(store, missionId) {
  const root = store.get("missions", missionId);
  if (!root) throw err(404, "mission_not_found", "mission not found");
  const rootId = root.rootMissionId || root.id;
  const missions = store.all("missions", (m) => m.id === rootId || m.rootMissionId === rootId || m.id === missionId);
  const ids = new Set(missions.map((m) => m.id));
  const requests = (store.data.serviceRequests || []).filter((r) =>
    r.rootMissionId === rootId || ids.has(r.parentMissionId) || ids.has(r.childMissionId));
  const events = [];
  for (const m of missions) events.push({ at: m.createdAt, type: "mission.created", missionId: m.id,
    factory: m.factory, title: m.title, status: m.status, teamDepth: m.teamDepth || 0 });
  for (const r of requests) for (const h of r.history || [])
    events.push({ at: h.at, type: `team.${h.status}`, requestId: r.id, fromFactory: r.fromFactory,
      toFactory: r.toFactory, serviceId: r.serviceId, note: h.note });
  for (const e of store.all("runLog", (x) => ids.has(x.missionId) || requests.some((r) => r.id === x.requestId)))
    events.push({ at: e.at, type: e.type, missionId: e.missionId || null, requestId: e.requestId || null });
  events.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  // Strip lease token + voice audio dataUrl: timeline is a read view, the
  // claim token and raw audio never leave through it.
  const { lease, voiceNotes, ...rootPub } = root;
  const missionPub = { ...rootPub,
    lease: lease ? { owner: lease.owner, fence: lease.fence, expiresAt: lease.expiresAt, heartbeatAt: lease.heartbeatAt } : null,
    voiceNotes: (voiceNotes || []).map(({ dataUrl, ...n }) => ({ ...n, hasAudio: Boolean(dataUrl) })) };
  return { rootMissionId: rootId, mission: missionPub,
    missions: missions.map((m) => ({ id: m.id, factory: m.factory, title: m.title, status: m.status,
      parentMissionId: m.parentMissionId || null, serviceRequestId: m.serviceRequestId || null,
      teamDepth: m.teamDepth || 0, requestCount: m.requestCount || 0 })),
    serviceRequests: requests, events };
}
export const listServiceRequests = (store, { factory = null, status = null } = {}) =>
  (store.data.serviceRequests || []).filter((r) =>
    (!factory || r.fromFactory === factory || r.toFactory === factory) && (!status || r.status === status));
