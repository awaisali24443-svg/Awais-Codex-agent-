// Factory + team-bus routes (split from src/server.js).
import { collectReports } from "../../modules/factories/main-office/backend.js";
import { handleFactoryRoute } from "../../modules/factories/routers.js";
import { skillsForFactory } from "../../modules/skills/backend.js";
import { runMission, runNext } from "../../modules/workers/backend.js";
import * as teamBus from "../../modules/team-bus/backend.js";
import { claimIdempotency, confirmIdempotency, completeIdempotency, failIdempotency, withIdempotencyHeartbeat }
  from "../../modules/reliability/backend.js";

// Per-request execute lock (quota race): two concurrent execute calls
// for the same service request on this instance must not both spawn/run
// the helper mission. Cross-instance, the child mission's
// idempotencyKey (team:<id>) + claim lease are the guard; when the
// caller supplies an Idempotency-Key, the confirm gate below is.
const executeInFlight = new Set();

const badField = (name) => {
  const e = new Error(`${name} must be a string`); e.statusCode = 400; e.code = "bad_field"; return e;
};
// Whitelist at the route boundary (H2): never spread the raw body into
// createServiceRequest — id/status/quota/childMissionId/history/trigger
// (the autonomous-trigger marker) and friends are server-owned.
function teamCreateInput(b) {
  const out = {};
  for (const k of ["missionId", "parentMissionId", "fromFactory", "requesterFactory",
    "need", "objective", "title", "serviceId", "service", "toFactory", "helperFactory", "projectId"]) {
    if (b[k] == null) continue;
    if (typeof b[k] !== "string") throw badField(k);
    out[k] = b[k].slice(0, k === "need" || k === "objective" ? 4000 : 200);
  }
  if (b.input != null) {
    if (typeof b.input !== "object" || Array.isArray(b.input)) {
      const e = new Error("input must be an object"); e.statusCode = 400; e.code = "bad_field"; throw e;
    }
    out.input = b.input;
  }
  return out;
}

export async function handleFactoriesTeamRoutes(ctx, req, res, url, path) {
  const { store, env, fetchImpl, engine, broadcast, stripLeaseTokens, json, body } = ctx;
  // Idempotency helper (M8/M9 pattern): claim + cross-instance confirm
  // before the side effect; complete on success, FAIL the claim on any
  // throw so a same-key retry re-runs instead of sticking pending.
  // Returns { replay } when a stored result should be answered as-is.
  async function claim(req, b, scope, payload) {
    const key = req.headers?.["idempotency-key"] || b?.idempotencyKey;
    const idem = claimIdempotency(store, { key, scope, payload });
    if (idem.replay) return { replay: idem.result };
    const confirmed = await confirmIdempotency(store, idem);
    if (confirmed.replay) return { replay: confirmed.result };
    return { record: confirmed.record };
  }
  if (path.startsWith("/api/factories/")) {
    const b = req.method === "POST" ? await body(req) : {};
    let idem = null;
    if (req.method === "POST") {
      const { idempotencyKey, ...payload } = b;
      idem = await claim(req, b, `factory:${path}`, payload);
      if (idem.replay) return json(res, idem.replay.status ?? 200,
        { ...idem.replay.body, idempotentReplay: true });
    }
    try {
      const r = await withIdempotencyHeartbeat(store, idem, () =>
        handleFactoryRoute(req.method, path, b,
          { engine, store, runNext, runMission, env, fetchImpl, skillsFor: skillsForFactory, collectReports, team: teamBus }));
      if (r) {
        broadcast("factory", { path, status: r.status });
        const safeBody = stripLeaseTokens(r.body);
        // A >=400 factory result is a failure: fail the claim so the
        // same key can retry instead of replaying/sticking (M8).
        if (idem?.record) {
          if (r.status < 400) completeIdempotency(store, idem.record, { status: r.status, body: safeBody });
          else failIdempotency(store, idem.record, new Error(safeBody?.error || `factory route ${r.status}`));
        }
        return json(res, r.status, safeBody);
      }
      if (idem?.record) failIdempotency(store, idem.record, new Error("unknown factory route"));
      return json(res, 404, { error: "unknown factory route" });
    } catch (e) {
      if (idem?.record) failIdempotency(store, idem.record, e);
      throw e;
    }
  }
  const teamKnown = path === "/api/team/services" || path === "/api/team/status" || path === "/api/team/requests";
  const teamMatch = path.match(/^\/api\/team\/requests\/([\w-]+)\/(accept|complete|block|execute)$/);
  const timelineMatch = path.match(/^\/api\/missions\/([\w-]+)\/timeline$/);
  if ((teamKnown || timelineMatch) && req.method !== "GET" && !(path === "/api/team/requests" && req.method === "POST"))
    return json(res, 405, { error: "method not allowed" },
      { allow: path === "/api/team/requests" ? "GET, POST" : "GET" });
  if (teamMatch && req.method !== "POST")
    return json(res, 405, { error: "method not allowed" }, { allow: "POST" });
  if (path === "/api/team/services" && req.method === "GET")
    return json(res, 200, { services: teamBus.teamServices(), maxDepth: teamBus.MAX_TEAM_DEPTH });
  if (path === "/api/team/status" && req.method === "GET")
    return json(res, 200, { teamStatus: teamBus.teamStatus(store) });
  if (path === "/api/team/requests" && req.method === "GET")
    return json(res, 200, { serviceRequests: stripLeaseTokens(teamBus.listServiceRequests(store,
      { factory: url.searchParams.get("factory"), status: url.searchParams.get("status") })) });
  if (path === "/api/team/requests" && req.method === "POST") {
    const b = await body(req);
    const input = teamCreateInput(b);
    const execute = b.execute === true;
    // Create and execute are separate claims: if execute fails after
    // the request exists, failing a combined claim would let a retry
    // create a DUPLICATE request. The create claim completes with the
    // request; the execute claim fails independently and a same-key
    // retry resumes execution on the same request.
    const idem = await claim(req, b, "team:create", input);
    let request;
    if (idem.replay) {
      request = idem.replay.request;
      if (!execute) return json(res, 201, { request, idempotentReplay: true });
    } else {
      try {
        ({ request } = teamBus.createServiceRequest(engine, input));
      } catch (e) { failIdempotency(store, idem.record, e); throw e; }
      broadcast("team", { requestId: request.id, status: request.status });
      completeIdempotency(store, idem.record, { request: stripLeaseTokens(request) });
      if (!execute) return json(res, 201, stripLeaseTokens({ request }));
    }
    const key = req.headers?.["idempotency-key"] || b.idempotencyKey;
    const execIdem = await claim(req, key ? { idempotencyKey: `${key}:execute` } : {},
      `team:execute:${request.id}`, {});
    if (execIdem.replay) return json(res, 201, { ...execIdem.replay, idempotentReplay: true });
    try {
      const r = await withIdempotencyHeartbeat(store, execIdem, () =>
        executeLocked(engine, request.id, { runMission, env, fetchImpl }));
      const safe = stripLeaseTokens(r);
      completeIdempotency(store, execIdem.record, safe);
      return json(res, 201, safe);
    } catch (e) { failIdempotency(store, execIdem.record, e); throw e; }
  }
  if (teamMatch && req.method === "POST") {
    const b = await body(req);
    const [, id, action] = teamMatch;
    const { idempotencyKey, ...payload } = b;
    const idem = await claim(req, b, `team:${action}:${id}`, payload);
    if (idem.replay) return json(res, 200, { ...idem.replay, idempotentReplay: true });
    try {
      // Idempotent transitions (L8): repeating accept/complete/block on
      // a request already in that state answers the current record
      // instead of 409 — a retried tap is not an illegal transition.
      const cur = store.get("serviceRequests", id);
      const target = { accept: "accepted", complete: "done", block: "blocked" }[action];
      let r;
      if (cur && target && cur.status === target) r = { request: cur, idempotentReplay: true };
      else if (action === "accept") r = teamBus.acceptServiceRequest(engine, id);
      else if (action === "complete") r = teamBus.completeServiceRequest(engine, id,
        { summary: typeof b.summary === "string" ? b.summary : undefined,
          output: b.output && typeof b.output === "object" && !Array.isArray(b.output) ? b.output : undefined,
          artifacts: Array.isArray(b.artifacts) ? b.artifacts : undefined,
          evidence: Array.isArray(b.evidence) ? b.evidence : undefined,
          response: b.response && typeof b.response === "object" ? { summary: b.response.summary } : undefined });
      else if (action === "block") r = teamBus.blockServiceRequest(engine, id,
        typeof b.reason === "string" ? b.reason : "");
      else r = await withIdempotencyHeartbeat(store, idem, () =>
        executeLocked(engine, id, { runMission, env, fetchImpl }));
      broadcast("team", { requestId: id, action });
      const safe = stripLeaseTokens(r);
      completeIdempotency(store, idem.record, safe);
      return json(res, 200, safe);
    } catch (e) { failIdempotency(store, idem.record, e); throw e; }
  }
  if (timelineMatch && req.method === "GET")
    return json(res, 200, stripLeaseTokens(teamBus.missionTimeline(store, timelineMatch[1])));
}

async function executeLocked(engine, id, opts) {
  if (executeInFlight.has(id)) {
    const e = new Error("service request execution already in flight — wait for it to finish, do not retry yet");
    e.statusCode = 409; e.code = "idempotency_in_flight"; throw e;
  }
  executeInFlight.add(id);
  try { return await teamBus.executeServiceRequest(engine, id, opts); }
  finally { executeInFlight.delete(id); }
}
