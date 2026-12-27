// Hardening round 2 (2026-12-27 19:52 browser evidence): Deploy worker
// BLOCKED claiming approval awaited despite deploy gate approved, no
// repair control, pipeline loop; desktop narrow column/overlap.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../modules/storage/backend.js";
import { Engine, workerRepairEligible, WORKER_REPAIR_CAP } from "../modules/missions/backend.js";
import { buildContextPack, buildPrompt } from "../modules/evidence/backend.js";
import { createClientProject, planMissions, runProjectPipeline, approveGate, classifyWorkerBlocker } from "../modules/pipeline/backend.js";

const env = { GEMINI_API_KEY: "test-key", GITHUB_TOKEN: "test-token" };
function evidenceFor(prompt, status = "done", summary = "checklist ready") {
  const skills = [...prompt.matchAll(/\{"skill":"([^"]+)","how"/g)].map((m) => m[1]);
  return JSON.stringify({ status, summary, artifacts: ["deploy-checklist.md", "smoke-test-plan.md"],
    evidence: ["checklist prepared from verified artifacts"], risks: [], next: status === "blocked" ? "awaiting Awais final deployment approval and production env details" : "Push to GitHub button",
    skills_applied: skills.map((s) => ({ skill: s, how: `applied ${s}` })) });
}
function scripted(outcomes) {
  const calls = []; const prompts = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(String(url));
    const prompt = JSON.parse(opts.body).contents[0].parts[0].text; prompts.push(prompt);
    const o = outcomes[calls.length - 1] ?? "done";
    const text = o === "blocked" ? evidenceFor(prompt, "blocked", "awaiting Awais final deployment approval and production env details") : evidenceFor(prompt);
    return { ok: true, status: 200, headers: { get: () => "application/json" },
      json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }), text: async () => text };
  };
  return { fetchImpl, calls, prompts };
}
function projectAtDeploy(store, engine) {
  const { project } = createClientProject(store, { clientName: "T", projectName: "wais-studio-github-test-20261227", intake: { features: ["Core"] } });
  planMissions(engine, store.get("projects", project.id));
  for (const m of store.all("missions", (x) => x.projectId === project.id))
    if (m.factory !== "deploy") store.update("missions", m.id, { status: "done", evidence: { status: "done", summary: "ok", artifacts: ["a"], evidence: ["e"] } });
  store.update("projects", project.id, { stage: "spec-approval" });
  approveGate(store, project.id, "spec");
  store.update("projects", project.id, { stage: "qa" });
  approveGate(store, project.id, "deploy");
  return project;
}

test("round2-1: deploy prompt injects recorded gate state + checklist contract", () => {
  const store = new Store(null); const engine = new Engine(store);
  const project = projectAtDeploy(store, engine);
  const dep = store.all("missions", (m) => m.factory === "deploy")[0];
  const pack = buildContextPack(store, dep, env);
  assert.equal(pack.gateState.deployApproved, true);
  assert.equal(pack.gateState.githubConfigured, true);
  const prompt = buildPrompt(pack);
  assert.match(prompt, /deploy gate APPROVED/);
  assert.match(prompt, /GitHub configured/);
  assert.match(prompt, /DEPLOY MISSION CONTRACT/);
  assert.match(prompt, /Push to GitHub button/);
  assert.match(prompt, /awaiting approval or env details is NOT a valid blocker/);
  assert.ok(!prompt.includes("test-token"), "token never in prompt");
});

test("round2-2: worker-blocked Deploy auto-repairs once via Run pipeline, completes to verify", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const project = projectAtDeploy(store, engine);
  const { fetchImpl, calls, prompts } = scripted(["blocked", "done"]);
  const r1 = await runProjectPipeline(engine, project.id, { env, fetchImpl });
  const dep1 = store.all("missions", (m) => m.factory === "deploy")[0];
  assert.equal(dep1.status, "blocked"); assert.ok(dep1.workerBlocked, "structured worker-blocked flag");
  assert.equal(workerRepairEligible(dep1), true);
  assert.equal(classifyWorkerBlocker(store, dep1, env).kind, "repair");
  assert.match(r1.nextAction, /Repair & requeue button|Run pipeline button auto-repairs/);
  const r2 = await runProjectPipeline(engine, project.id, { env, fetchImpl });
  const dep2 = store.get("missions", dep1.id);
  assert.equal(calls.length, 2);
  assert.equal(dep2.status, "verify", "repair run completes, human still verifies (never fake verify)");
  assert.equal(dep2.workerRepairCount, 1);
  assert.match(dep2.requests.at(-1).reason, /worker-blocked repair round 1\/2/);
  assert.match(prompts[1], /WORKER-BLOCKED REPAIR ROUND 1\/2/);
  assert.match(prompts[1], /deploy gate APPROVED/);
  assert.match(r2.nextAction, /Verify & close/);
});

test("round2-3: worker repair cap 2 refuses third; human decision surfaced exactly", () => {
  const store = new Store(null); const engine = new Engine(store);
  const project = projectAtDeploy(store, engine);
  const dep = store.all("missions", (m) => m.factory === "deploy")[0];
  store.update("missions", dep.id, { status: "blocked", requestCount: 3, workerRepairCount: WORKER_REPAIR_CAP,
    blockedReason: "worker reported blocked: still stuck", workerBlocked: { summary: "still stuck", next: "choose hosting region" } });
  assert.equal(workerRepairEligible(store.get("missions", dep.id)), false);
  assert.throws(() => engine.requeueMission(dep.id, { workerRepair: true }), /worker-blocked repair cap/);
  const cls = classifyWorkerBlocker(store, store.get("missions", dep.id), env);
  assert.equal(cls.kind, "human-decision"); assert.match(cls.decision, /cap \(2 rounds\)/);
  // Truly missing deploy approval = human decision naming the exact button.
  const store2 = new Store(null); const engine2 = new Engine(store2);
  const { project: p2 } = createClientProject(store2, { clientName: "T", projectName: "p2", intake: {} });
  planMissions(engine2, store2.get("projects", p2.id));
  const dep2 = store2.all("missions", (m) => m.factory === "deploy")[0];
  store2.update("missions", dep2.id, { status: "blocked", requestCount: 1,
    blockedReason: "worker reported blocked: awaiting deploy approval", workerBlocked: { summary: "awaiting deploy approval", next: "approve" } });
  const cls2 = classifyWorkerBlocker(store2, store2.get("missions", dep2.id), env);
  assert.equal(cls2.kind, "human-decision");
  assert.match(cls2.control, /Approve deploy button/);
});

test("round2-4: desktop layout markers — wide main, scrollable specialist list, no menu overlap", () => {
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const desktop = css.slice(css.lastIndexOf("Hardening round 2 desktop layout"));
  assert.match(desktop, /#main\{margin-left:300px;margin-right:0;max-width:1180px;width:calc\(100% - 300px\)/);
  assert.match(desktop, /#factoryList\{overflow-y:auto;flex:1 1 auto/);
  // Round 3 superseded the 296px padding reservation (it crushed the
  // specialist list): menu now in sidebar flow, static, no overlay.
  assert.match(desktop, /#sidebar #mobileNav\{position:static/);
  assert.ok(!desktop.includes("padding-bottom:296px"));
  assert.match(app, /data-worker-repair=/); assert.match(app, /data-worker-repair-project=/);
  assert.match(app, /Decision needed:/);
});
