// Backend audit 2026-12-30: submission/planner/orchestration/QA/preview/
// export/deploy/GitHub/quota/persistence/error-path regressions.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine, recoveryEligible } from "../modules/missions/backend.js";
import { validatePlan, buildPlannerPrompt } from "../modules/planner/backend.js";
import { FACTORIES } from "../src/config.js";
import { claimIdempotency, completeIdempotency } from "../modules/reliability/backend.js";
import { registerArtifact, buildUpstreamArtifacts, formatUpstreamContext } from "../modules/evidence/backend.js";
import { exportBundle, artifactVersions } from "../modules/preview-deploy/backend.js";
import { createClientProject, approveGate, planMissions, createChangeRequest, pushGateMissing } from "../modules/pipeline/backend.js";
import { assertPushableFile, scanForSecrets, createGitHubClient } from "../modules/github/backend.js";
import { requiresApproval, preStepHook } from "../modules/orchestration/gaps.js";
import { buildDag, approveOrchestrationStep, handoffContext, runOrchestration } from "../modules/orchestration/backend.js";
import { pollAntigravityMission } from "../modules/workers/backend.js";
import { createApp } from "../src/server.js";

const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };

test("audit30 submission: resubmit after done, third submit dedupes to fresh mission", () => {
  const { store, engine } = fresh();
  const m1 = engine.createMission({ factory: "code", title: "T", objective: "Build x" }).mission;
  store.update("missions", m1.id, { status: "done" });
  const m2 = engine.createMission({ factory: "code", title: "T", objective: "Build x" });
  const m3 = engine.createMission({ factory: "code", title: "T", objective: "Build x" });
  assert.equal(m2.deduplicated, false);
  assert.equal(m3.deduplicated, true);
  assert.equal(m3.mission.id, m2.mission.id);
  assert.equal(store.all("missions").length, 2);
});

test("audit30 planner: dependsOn remapped after filtering invalid steps", () => {
  const plan = validatePlan({ summary: "s", steps: [
    { title: "", owner: "research", detail: "" },
    { title: "A", owner: "research", detail: "do a", dependsOn: [] },
    { title: "B", owner: "code", detail: "build app artifact", dependsOn: [2] },
    { title: "C", owner: "qa", detail: "check", dependsOn: [3] },
  ] }, { objective: "research thing", factories: FACTORIES, skills: [] });
  assert.deepEqual(plan.steps.map((s) => [s.n, s.dependsOn]), [[1, []], [2, [1]], [3, [2]]]);
  assert.match(buildPlannerPrompt({ objective: "x", context: "Urdu only, Rs prices", factories: FACTORIES }),
    /USER CONTEXT.*Urdu only/);
});

test("audit30 idempotency: stale pending reclaimed, long keys do not collide", () => {
  const { store } = fresh();
  const c = claimIdempotency(store, { key: "k", scope: "run-next", payload: {} });
  store.data.idempotencyKeys[0].createdAt = new Date(Date.now() - 3600_000).toISOString();
  const again = claimIdempotency(store, { key: "k", scope: "run-next", payload: {} });
  assert.equal(again.claimed, true);
  completeIdempotency(store, again.record, { ok: true });
  const longA = "x".repeat(250) + "A", longB = "x".repeat(250) + "B";
  claimIdempotency(store, { key: longA, scope: "s", payload: {} });
  assert.equal(claimIdempotency(store, { key: longB, scope: "s", payload: {} }).claimed, true);
  void c;
});

test("audit30 artifacts: manual bundle exports body, lineage scoped by project, dedupe identical", () => {
  const { store } = fresh();
  const a1 = registerArtifact(store, { name: "index.html", content: "<html><body>one</body></html>", projectId: "p1" });
  const a2 = registerArtifact(store, { name: "index.html", content: "<html><body>two</body></html>", projectId: "p2" });
  assert.equal(a2.version, 1);
  assert.deepEqual(artifactVersions(store, a1).map((v) => v.id), [a1.id]);
  const manual = registerArtifact(store, { name: "page.html", content: "<html><body>manual</body></html>" });
  const bundle = exportBundle(store, { artifactId: manual.id });
  assert.ok(bundle.files.some((f) => f.name === "page.html"));
  const again = registerArtifact(store, { name: "page.html", content: "<html><body>manual</body></html>" });
  assert.equal(again.id, manual.id);
});

test("audit30 pipeline: spec gate needs verified spec; change/regression do not satisfy stages", () => {
  const { store, engine } = fresh();
  const { project } = createClientProject(store, { clientName: "C", projectName: "P", intake: { features: ["Billing", "Billing"] } });
  store.update("projects", project.id, { stage: "spec" });
  assert.throws(() => approveGate(store, project.id, "spec"), /verified done/);
  const planned = planMissions(engine, store.get("projects", project.id));
  assert.equal(planned.filter((m) => m.factory === "code").length, 1, "duplicate feature planned once");
  const { store: s2, engine: e2 } = fresh();
  const p2 = createClientProject(s2, { clientName: "C", projectName: "P2", intake: { features: ["Billing"] } }).project;
  const cr = createChangeRequest(e2, { projectId: p2.id, kind: "feature", detail: "add export" });
  s2.update("missions", cr.missions[1].id, { status: "done" }); // regression QA
  assert.ok(pushGateMissing(s2, p2.id).some((m) => m.startsWith("qa not verified")));
  const ms = planMissions(e2, s2.get("projects", p2.id));
  assert.equal(ms.find((m) => m.factory === "architect").kind, "task");
  assert.equal(ms.find((m) => m.factory === "qa").kind, "task");
});

test("audit30 github: .env refused, DB-url secret scanned, commit validates before blobs", async () => {
  assert.throws(() => assertPushableFile(".env", "DATABASE_URL=postgres://u:p@host/db"), /refused push path/);
  assert.equal(assertPushableFile(".env.example", "DATABASE_URL=postgres://user:pass@host/db"), ".env.example");
  assert.equal(scanForSecrets("url=postgres://u:secretpw@host/db"), "database url with credentials");
  let calls = 0;
  const gh = createGitHubClient({ env: { GITHUB_TOKEN: "t".repeat(20) },
    fetchImpl: async () => { calls++; throw new Error("no call expected"); } });
  await assert.rejects(() => gh.commitFiles("o", "r", { branch: "wais/x", files: [
    { path: "a.txt", content: "ok" }, { path: "a.txt", content: "dup" }] }), /duplicate file path/);
  assert.equal(calls, 0);
});

test("audit30 orchestration: hook/approval false positives, done-step approve refused, DAG gate fields, handoff bodies", () => {
  assert.equal(requiresApproval({ owner: "code", title: "Build page", detail: "production-ready, publish-ready copy" }), false);
  assert.equal(requiresApproval({ owner: "deploy", title: "Deploy to production", detail: "publish" }), true);
  assert.equal(preStepHook({ owner: "qa", title: "Verify deploy checklist", detail: "check deploy plan" }).ok, true);
  assert.equal(preStepHook({ owner: "code", title: "Deploy to production", detail: "" }).ok, false);
  const dag = buildDag({ steps: [
    { title: "A", owner: "research", detail: "d" },
    { title: "B", owner: "code", detail: "d" },
    { title: "C", owner: "main-office", detail: "d" }] }, "build app");
  const qa = dag.find((s) => s.gate === "qa");
  assert.deepEqual(qa.fileGlobs, []); assert.equal(qa.requiresApproval, false);
  const { store, engine } = fresh();
  const root = engine.createMission({ factory: "code", title: "R", objective: "Build app" }).mission;
  store.update("missions", root.id, { orchestration: { state: "done",
    steps: [{ n: 1, owner: "code", title: "x", status: "done", requiresApproval: true, approved: false }] } });
  assert.equal(approveOrchestrationStep(engine, root.id, 1, "reject").ok, false);
  assert.equal(store.get("missions", root.id).orchestration.steps[0].status, "done");
  const ctx = handoffContext({ objective: "build" },
    { n: 2, owner: "qa", title: "check", detail: "d", check: "c", dependsOn: [1], gate: "qa" },
    [{ n: 1, owner: "code", title: "build", status: "done", summary: "built", artifacts: ["index.html"],
       artifactBodies: [{ name: "index.html", content: "<html><body>REALBODY</body></html>" }] }]);
  assert.match(ctx, /REALBODY/);
});

test("audit30 orchestration: concurrent supervisor refused, effort budget blocks", async () => {
  const { store, engine } = fresh();
  const root = engine.createMission({ factory: "code", title: "Build app", objective: "Build a website app" }).mission;
  store.update("missions", root.id, { plan: { summary: "p", steps: [
    { n: 1, title: "Scope", owner: "main-office", detail: "scope", check: "c", dependsOn: [] },
    { n: 2, title: "Build artifact", owner: "code", detail: "build index.html artifact", check: "c", dependsOn: [1] },
    { n: 3, title: "QA check", owner: "qa", detail: "check", check: "c", dependsOn: [2] }] } });
  let calls = 0;
  const slowRun = async (eng, child) => { calls++; await new Promise((r) => setTimeout(r, 25));
    eng.completeToVerify(child.id, child.lease.owner,
      { status: "done", summary: "done work here", artifacts: [{ name: "index.html", content: "<html><head><title>t</title></head><body><h1>Shop</h1><p>Welcome to the shop page with real content.</p></body></html>" }], evidence: ["ok"], risks: [], next: "none", skills_applied: [] },
      child.lease.token);
    return { ok: true }; };
  const [r1, r2] = await Promise.all([
    runOrchestration(engine, root.id, { runMission: slowRun, env: {} }),
    runOrchestration(engine, root.id, { runMission: slowRun, env: {} })]);
  assert.ok([r1, r2].some((r) => r.reason === "already_running"));
  assert.equal(calls, 2, "one supervisor, specialist steps only (main-office deterministic), no duplicates");
});

test("audit30 QA: verify-reject then provider 503 keeps recovery path", () => {
  const { store, engine } = fresh();
  const mm = engine.createMission({ factory: "code", title: "V", objective: "Build app" }).mission;
  let claimed = engine.claimMission(mm.id, "w1");
  engine.completeToVerify(mm.id, "w1",
    { status: "done", summary: "s", artifacts: [], evidence: ["x"], risks: [], skills_applied: [] }, claimed.lease.token);
  store.update("missions", mm.id, { requestCount: 1 });
  engine.verifyMission(mm.id, { pass: false, notes: "fix" });
  claimed = engine.claimMission(mm.id, "w2");
  store.update("missions", mm.id, { requestCount: 2 });
  engine.blockMission(mm.id, "model request failed: Gemini API 503 high demand", { providerFailure: { kind: "503" } });
  assert.equal(recoveryEligible(store.get("missions", mm.id)), true);
});

test("audit30 upstream: QA context carries real artifact bodies", () => {
  const { store, engine } = fresh();
  const { project } = createClientProject(store, { clientName: "C", projectName: "P", intake: { features: ["Billing"] } });
  const code = engine.createMission({ projectId: project.id, factory: "code", title: "Build", objective: "build" }).mission;
  store.update("missions", code.id, { status: "done",
    evidence: { status: "done", summary: "built", artifacts: ["index.html"], evidence: ["ok"], risks: [] } });
  registerArtifact(store, { name: "index.html", content: "<html><body>UPSTREAMBODY</body></html>",
    missionId: code.id, projectId: project.id });
  const qa = engine.createMission({ projectId: project.id, factory: "qa", title: "QA", objective: "check" }).mission;
  assert.match(formatUpstreamContext(buildUpstreamArtifacts(store, qa)), /UPSTREAMBODY/);
});

test("audit30 server: state strips bodies, oversize body is 413, manual bundle downloads", async () => {
  const { store, engine } = fresh();
  const app = createApp({ store, env: { BEAST_MOCK: "1" } });
  await new Promise((r) => app.server.listen(0, r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const big = "<html><body>" + "x".repeat(50000) + "</body></html>";
    const m = engine.createMission({ factory: "code", title: "B", objective: "build" }).mission;
    store.update("missions", m.id, {
      orchestration: { state: "running", modelCalls: 1, steps: [{ n: 1, owner: "code", title: "b", status: "done", artifactBodies: [{ name: "index.html", content: big }] }] },
      evidence: { summary: "s", artifacts: [{ name: "index.html", content: big }] } });
    const state = await (await fetch(base + "/api/state?light=1")).json();
    assert.ok(JSON.stringify(state.missions).length < 10000, "missions payload carries no bodies");
    const over = await fetch(base + "/api/missions", { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "x", objective: "y", context: "z".repeat(4_600_000) }) });
    assert.equal(over.status, 413);
    const art = await (await fetch(base + "/api/artifacts", { method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "page.html", content: "<html><body>manual page</body></html>" }) })).json();
    const zip = await fetch(`${base}/api/artifacts/${art.artifact.id}/bundle`);
    assert.equal(zip.status, 200);
    assert.ok((await zip.arrayBuffer()).byteLength > 100);
  } finally { app.server.close(); }
});

test("audit30 poll: concurrent external polls, only one runs", async () => {
  const { store, engine } = fresh();
  const mm = engine.createMission({ factory: "code", title: "Build", objective: "build app" }).mission;
  engine.claimMission(mm.id, "w");
  store.update("missions", mm.id, { antigravity: { interactionId: "int1", environmentId: "env1", polls: 0 }, requestCount: 1 });
  let fetches = 0;
  const fakeFetch = async () => { fetches++; await new Promise((r) => setTimeout(r, 20));
    return { ok: true, json: async () => ({ status: "running", steps: [] }), text: async () => "" }; };
  const env = { GEMINI_API_KEY: "x".repeat(20) };
  const rs = await Promise.all([
    pollAntigravityMission(engine, mm.id, { env, fetchImpl: fakeFetch, pollWindowMs: 0 }),
    pollAntigravityMission(engine, mm.id, { env, fetchImpl: fakeFetch, pollWindowMs: 0 })]);
  assert.equal(fetches, 1);
  assert.ok(rs.some((r) => r.reason === "already_running"));
});
