// Factory + team-bus routes (split from src/server.js).
import { collectReports } from "../../modules/factories/main-office/backend.js";
import { handleFactoryRoute } from "../../modules/factories/routers.js";
import { skillsForFactory } from "../../modules/skills/backend.js";
import { runMission, runNext } from "../../modules/workers/backend.js";
import * as teamBus from "../../modules/team-bus/backend.js";

export async function handleFactoriesTeamRoutes(ctx, req, res, url, path) {
  const { store, env, fetchImpl, engine, broadcast, stripLeaseTokens, json, body } = ctx;
  if (path.startsWith("/api/factories/")) {
    const b = req.method === "POST" ? await body(req) : {};
    const r = await handleFactoryRoute(req.method, path, b,
      { engine, store, runNext, runMission, env, fetchImpl, skillsFor: skillsForFactory, collectReports, team: teamBus });
    if (r) { broadcast("factory", { path, status: r.status }); return json(res, r.status, stripLeaseTokens(r.body)); }
    return json(res, 404, { error: "unknown factory route" });
  }
  if (path === "/api/team/services" && req.method === "GET")
    return json(res, 200, { services: teamBus.teamServices(), maxDepth: teamBus.MAX_TEAM_DEPTH });
  if (path === "/api/team/status" && req.method === "GET")
    return json(res, 200, { teamStatus: teamBus.teamStatus(store) });
  if (path === "/api/team/requests" && req.method === "GET")
    return json(res, 200, { serviceRequests: teamBus.listServiceRequests(store,
      { factory: url.searchParams.get("factory"), status: url.searchParams.get("status") }) });
  if (path === "/api/team/requests" && req.method === "POST") {
    const b = await body(req);
    const { request } = teamBus.createServiceRequest(engine, b);
    broadcast("team", { requestId: request.id, status: request.status });
    if (b.execute === true) {
      const r = await teamBus.executeServiceRequest(engine, request.id, { runMission, env, fetchImpl });
      return json(res, 201, stripLeaseTokens(r));
    }
    return json(res, 201, { request });
  }
  const teamMatch = path.match(/^\/api\/team\/requests\/([\w-]+)\/(accept|complete|block|execute)$/);
  if (teamMatch && req.method === "POST") {
    const b = await body(req);
    const [, id, action] = teamMatch;
    const r = action === "accept" ? teamBus.acceptServiceRequest(engine, id)
      : action === "complete" ? teamBus.completeServiceRequest(engine, id, b)
      : action === "block" ? teamBus.blockServiceRequest(engine, id, b.reason || "")
      : await teamBus.executeServiceRequest(engine, id, { runMission, env, fetchImpl });
    broadcast("team", { requestId: id, action });
    return json(res, 200, stripLeaseTokens(r));
  }
  const timelineMatch = path.match(/^\/api\/missions\/([\w-]+)\/timeline$/);
  if (timelineMatch && req.method === "GET")
    return json(res, 200, teamBus.missionTimeline(store, timelineMatch[1]));
}
