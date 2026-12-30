// Team Bus — tests (run via package.json test glob modules/team-bus/test.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../storage/backend.js";
import { Engine } from "../missions/backend.js";
import { runMission, buildContextPack } from "../workers/backend.js";
import { FACTORIES } from "../factories/registry.js";
import { teamServices, servicesForFactory, routeService, createServiceRequest,
  acceptServiceRequest, completeServiceRequest, blockServiceRequest,
  executeServiceRequest, teamStatus, missionTimeline, MAX_TEAM_DEPTH } from "./backend.js";
import { renderTeamStatus } from "./ui.js";

const mockEnv = { BEAST_MOCK: "1" };
const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };
const parentMission = (engine, factory = "code") =>
  engine.createMission({ factory, title: "Parent task", objective: "ship it" }).mission;

test("team-bus: catalogue = 2 services per factory, contracts present", () => {
  assert.equal(teamServices().length, 20);
  for (const f of FACTORIES) {
    const svcs = servicesForFactory(f.slug);
    assert.equal(svcs.length, 2, f.slug);
    for (const s of svcs) {
      assert.ok(s.input.required.length && s.output.required.length, s.qualifiedId);
      assert.ok(s.keywords.length && s.description.length > 10, s.qualifiedId);
    }
  }
  assert.deepEqual(servicesForFactory("code").map((s) => s.id), ["implement-fix", "trace-defect"]);
  assert.equal(servicesForFactory("main-office")[0].handler, "zero-model");
});

test("team-bus: deterministic routing explicit + keyword, ambiguous 400", () => {
  assert.equal(routeService({ serviceId: "research.verify-facts" }).service.factory, "research");
  assert.equal(routeService({ need: "please verify facts with sources" }).service.qualifiedId, "research.verify-facts");
  assert.throws(() => routeService({ need: "help me with something" }),
    (e) => e.statusCode === 400 && e.code === "routing_no_match");
  // "test plan" (qa) vs "caption plan" share no keyword; craft a tie:
  // "security review" + "test plan" both score 2.
  assert.throws(() => routeService({ need: "security review and test plan" }),
    (e) => e.statusCode === 400 && e.code === "routing_ambiguous" && e.candidates.length >= 2
      && /signaling-only/.test(e.modelFallback));
});

test("team-bus: lifecycle requested->accepted->done, block, illegal moves 409", () => {
  const { engine } = fresh();
  const parent = parentMission(engine);
  const { request } = createServiceRequest(engine,
    { missionId: parent.id, serviceId: "research.verify-facts", need: "Is the claim true?" });
  assert.equal(request.status, "requested");
  assert.equal(request.fromFactory, "code"); assert.equal(request.toFactory, "research");
  assert.equal(request.depth, 1); assert.equal(request.rootMissionId, parent.id);
  assert.throws(() => completeServiceRequest(engine, request.id, { summary: "x" }), /cannot move/);
  acceptServiceRequest(engine, request.id);
  const done = completeServiceRequest(engine, request.id, { summary: "Verified true", evidence: ["source"] });
  assert.equal(done.request.status, "done");
  assert.equal(done.request.response.summary, "Verified true");
  assert.throws(() => acceptServiceRequest(engine, request.id), (e) => e.statusCode === 409);
  const second = createServiceRequest(engine,
    { missionId: parent.id, serviceId: "qa.test-plan", need: "plan tests" }).request;
  assert.equal(blockServiceRequest(engine, second.id, "no capacity").request.status, "blocked");
});

test("team-bus: execute spawns child mission, quota 1 on helper lane, response in context pack", async () => {
  const { store, engine } = fresh();
  const parent = parentMission(engine);
  const { request } = createServiceRequest(engine,
    { missionId: parent.id, serviceId: "research.verify-facts", need: "Verify the launch date" });
  const r = await executeServiceRequest(engine, request.id, { runMission, env: mockEnv });
  assert.equal(r.request.status, "done");
  assert.equal(r.mission.factory, "research");
  assert.equal(r.mission.parentMissionId, parent.id);
  assert.equal(r.mission.rootMissionId, parent.id);
  assert.equal(r.mission.serviceRequestId, request.id);
  assert.equal(r.mission.requestCount, 1);
  assert.deepEqual([r.quota.lane, r.quota.requests, r.quota.units, r.quota.repairException],
    ["workhorse", 1, 1, false]);
  assert.equal(engine.quotaEntriesFor(r.mission.id).length, 1);
  const pack = buildContextPack(store, store.get("missions", parent.id), mockEnv);
  assert.equal(pack.teamResponses.length, 1);
  assert.match(pack.teamContext, /research\/verify-facts/);
  await assert.rejects(() => executeServiceRequest(engine, request.id, { runMission, env: mockEnv }),
    (e) => e.code === "already_terminal");
});

test("team-bus: zero-model Main Office handler, quota 0", async () => {
  const { engine } = fresh();
  const parent = parentMission(engine, "qa");
  const { request } = createServiceRequest(engine,
    { missionId: parent.id, serviceId: "main-office.collect-reports", need: "team status please" });
  const r = await executeServiceRequest(engine, request.id, { runMission, env: mockEnv });
  assert.equal(r.request.status, "done");
  assert.equal(r.quota.requests, 0); assert.equal(r.quota.zeroModel, true);
  assert.equal(r.mission.status, "done"); assert.equal(r.mission.requestCount, 0);
  assert.equal(engine.quotaEntriesFor(r.mission.id).length, 0);
});

test("team-bus: deadlock — self_loop, cycle, max_depth all 409", async () => {
  const { store, engine } = fresh();
  const parent = parentMission(engine);
  assert.throws(() => createServiceRequest(engine,
    { missionId: parent.id, serviceId: "code.implement-fix", need: "fix it" }),
    (e) => e.statusCode === 409 && e.code === "self_loop");
  // Active edge code->research, then research asks code in same root: cycle.
  createServiceRequest(engine, { missionId: parent.id, serviceId: "research.verify-facts", need: "check" });
  const researchMission = engine.createMission({ factory: "research", title: "R", objective: "r",
    parentMissionId: parent.id, rootMissionId: parent.id, teamDepth: 1 }).mission;
  assert.throws(() => createServiceRequest(engine,
    { missionId: researchMission.id, serviceId: "code.implement-fix", need: "fix" }),
    (e) => e.statusCode === 409 && e.code === "cycle_deadlock");
  // Depth: chain to MAX_TEAM_DEPTH, next request refused.
  let cur = engine.createMission({ factory: "architect", title: "Root", objective: "x" }).mission;
  const chain = ["research", "design", "video", "study"];
  for (let i = 0; i < MAX_TEAM_DEPTH; i++) {
    const svc = servicesForFactory(chain[i])[0];
    const req = createServiceRequest(engine, { missionId: cur.id, serviceId: svc.qualifiedId, need: "help" }).request;
    assert.equal(req.depth, i + 1);
    cur = engine.createMission({ factory: chain[i], title: `L${i}`, objective: "x",
      parentMissionId: cur.id, rootMissionId: req.rootMissionId, teamDepth: req.depth }).mission;
  }
  assert.throws(() => createServiceRequest(engine,
    { missionId: cur.id, serviceId: "qa.test-plan", need: "deeper" }),
    (e) => e.statusCode === 409 && e.code === "max_depth");
  assert.ok(store.all("serviceRequests").length >= 5);
});

test("team-bus: status states + timeline who helped whom", async () => {
  const { store, engine } = fresh();
  const parent = parentMission(engine);
  const { request } = createServiceRequest(engine,
    { missionId: parent.id, serviceId: "security.security-review", need: "review auth" });
  let status = teamStatus(store);
  assert.equal(status.length, 10);
  assert.equal(status.find((f) => f.slug === "code").counts.waitingOnTeam, 1);
  assert.equal(status.find((f) => f.slug === "security").counts.helping, 1);
  assert.ok(renderTeamStatus(status).includes("team-factory"));
  await executeServiceRequest(engine, request.id, { runMission, env: mockEnv });
  const tl = missionTimeline(store, parent.id);
  assert.equal(tl.rootMissionId, parent.id);
  assert.equal(tl.missions.length, 2);
  assert.equal(tl.serviceRequests[0].status, "done");
  assert.ok(tl.events.some((e) => e.type === "team.done" && e.toFactory === "security"));
  status = teamStatus(store);
  assert.ok(status.every((f) => ["working", "waiting", "blocked", "idle"].includes(f.state)));
});

test("team-bus: HTTP endpoints + per-factory request-service + state shape", async () => {
  const { createApp } = await import("../../src/server.js");
  const store = new Store(null);
  const { server } = createApp({ store, env: { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" } });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body, key = "k") => {
    const res = await fetch(base + path, { method, headers: { "x-access-key": key, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  try {
    assert.equal((await call("GET", "/api/team/services", null, "wrong")).status, 401, "login required: wrong key refused");
    const services = await call("GET", "/api/team/services");
    assert.equal(services.json.services.length, 20);
    const parent = await call("POST", "/api/missions", { factory: "code", title: "Build", objective: "ship" });
    const created = await call("POST", "/api/team/requests",
      { missionId: parent.json.mission.id, need: "please verify facts with sources" });
    assert.equal(created.status, 201);
    assert.equal(created.json.request.toFactory, "research");
    const executed = await call("POST", `/api/team/requests/${created.json.request.id}/execute`, {});
    assert.equal(executed.json.request.status, "done");
    assert.equal(executed.json.quota.requests, 1);
    const perFactory = await call("GET", "/api/factories/qa/services");
    assert.deepEqual(perFactory.json.services.map((s) => s.id), ["test-plan", "regression-check"]);
    const ask = await call("POST", "/api/factories/code/request-service",
      { serviceId: "qa.test-plan", need: "test plan for checkout", missionId: parent.json.mission.id });
    assert.equal(ask.status, 201); assert.equal(ask.json.request.status, "done");
    const cycle = await call("POST", "/api/factories/code/request-service",
      { serviceId: "code.trace-defect", need: "debug", missionId: parent.json.mission.id });
    assert.equal(cycle.status, 409); assert.equal(cycle.json.code, "self_loop");
    const tl = await call("GET", `/api/missions/${parent.json.mission.id}/timeline`);
    assert.ok(tl.json.events.length >= 3);
    const state = await call("GET", "/api/state");
    assert.equal(state.json.teamStatus.length, 10);
    assert.equal(state.json.teamServices.length, 20);
    assert.ok(state.json.serviceRequests.length >= 2);
    const teamStatusRes = await call("GET", "/api/team/status");
    assert.equal(teamStatusRes.json.teamStatus.length, 10);
  } finally { server.close(); }
});
