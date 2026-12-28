// Live-test blockers 2026-12-27: Security 503 recovery button missing,
// Settings had no GitHub section, no Push to GitHub control in project UI.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../modules/storage/backend.js";
import { Engine, recoveryEligible, isProviderFailure } from "../modules/missions/backend.js";
import { runNext } from "../modules/workers/backend.js";
import { createClientProject, planMissions, runProjectPipeline, approveGate } from "../modules/pipeline/backend.js";
import { createApp } from "../src/server.js";

const env = { GEMINI_API_KEY: "test-key" };
function evidenceText(prompt) {
  const skills = [...prompt.matchAll(/\{"skill":"([^"]+)","how"/g)].map((m) => m[1]);
  return JSON.stringify({ status: "done", summary: "security ok", artifacts: ["audit.md"],
    evidence: ["checked"], risks: [], next: "none",
    skills_applied: skills.map((s) => ({ skill: s, how: `applied ${s}` })) });
}
// Scripted Gemini: outcomes consumed in call order (503 = provider failure).
function scriptedGemini(outcomes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(String(url));
    const o = outcomes[calls.length - 1] ?? "ok";
    const body = opts.body ? JSON.parse(opts.body) : {};
    const prompt = body.contents?.[0]?.parts?.[0]?.text || "";
    const jsonRes = (status, obj) => ({ ok: status < 300, status,
      json: async () => obj, text: async () => JSON.stringify(obj),
      headers: { get: () => "application/json" } });
    if (o === "timeout") { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }
    if (o !== "ok") return jsonRes(o, { error: { message: "This model is experiencing high demand" } });
    return jsonRes(200, { candidates: [{ content: { parts: [{ text: evidenceText(prompt) }] } }] });
  };
  return { fetchImpl, calls };
}

test("recovery: brain-lane Security 503 + fallback 503 stays recovery-eligible, Flash Lite requeue completes as recorded request 3", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const { project } = createClientProject(store, { clientName: "T", projectName: "proj-1", intake: {} });
  const { mission } = engine.createMission({ factory: "security", title: "Security: test",
    objective: "audit", modelId: "helium", projectId: project.id });
  const { fetchImpl, calls } = scriptedGemini([503, 503, "ok"]);
  const r1 = await runNext(engine, { factory: "security", env, fetchImpl, sleepImpl: async () => {} });
  assert.equal(r1.ok, false); assert.equal(calls.length, 2);
  const blocked = store.get("missions", mission.id);
  assert.equal(blocked.status, "blocked"); assert.equal(blocked.requestCount, 2);
  assert.equal(blocked.resolvedModelId, "flash-lite-3-5", "auto-recovery already switched model (old UI hid button for this)");
  assert.equal(isProviderFailure(blocked.blockedReason), true);
  assert.equal(recoveryEligible(blocked), true, "ANY provider-failure block is eligible, incl. brain-lane Security at cap");

  const rq = engine.requeueMission(mission.id, { modelId: "flash-lite-3-5" });
  assert.equal(rq.status, "queued"); assert.equal(rq.projectId, project.id, "project/progress preserved");
  assert.ok(rq.providerRecovery?.approvedAt, "provider-recovery run recorded");

  const r2 = await runNext(engine, { factory: "security", env, fetchImpl, sleepImpl: async () => {} });
  assert.equal(r2.ok, true); assert.equal(calls.length, 3);
  const done = store.get("missions", mission.id);
  assert.equal(done.status, "verify"); assert.equal(done.requestCount, 3);
  assert.match(done.requests.at(-1).reason, /provider-recovery/);
  assert.equal(recoveryEligible(done), false);
});

test("recovery: non-provider cap still refuses; provider ladder allows bounded fourth, cap 6 refuses", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "security", title: "S", objective: "audit" });
  store.update("missions", mission.id, { status: "blocked", requestCount: 2,
    blockedReason: "evidence validation failed: bad shape" });
  assert.equal(recoveryEligible(store.get("missions", mission.id)), false);
  assert.throws(() => engine.requeueMission(mission.id, { modelId: "flash-lite-3-5" }), /request cap/);

  store.update("missions", mission.id, { status: "blocked", requestCount: 3,
    blockedReason: "model request failed: Gemini API 503 high demand",
    providerRecovery: { approvedAt: "2026-12-27T00:00:00Z", usedAt: "2026-12-27T00:00:00Z" } });
  // Bounded ladder (27 Dec live defect): request 3 provider 503 may retry
  // on a rotated model, but the hard cap of 6 still refuses.
  assert.equal(recoveryEligible(store.get("missions", mission.id)), true);
  store.update("missions", mission.id, { requestCount: 6 });
  assert.equal(recoveryEligible(store.get("missions", mission.id)), false);
  assert.throws(() => engine.requeueMission(mission.id, { modelId: "flash-lite-3-5" }), /request cap/);
});

test("pipeline: Run pipeline requeues blocked Security 503 onto Flash Lite instead of dead-ending", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const { project } = createClientProject(store, { clientName: "Test", projectName: "wais-studio-github-test-20261227",
    intake: { features: ["Core"] } });
  planMissions(engine, store.get("projects", project.id));
  for (const m of store.all("missions", (x) => x.projectId === project.id)) {
    if (["architect", "code", "qa", "video"].includes(m.factory))
      store.update("missions", m.id, { status: "done", evidence: { status: "done", summary: "ok", artifacts: ["a"], evidence: ["e"] } });
    if (m.factory === "security")
      store.update("missions", m.id, { status: "blocked", requestCount: 2, resolvedModelId: "flash-lite-3-5",
        blockedReason: "model request failed: Gemini API 503 high demand — auto-recovery on Gemini 3.5 Flash Lite also failed",
        requests: [{ n: 1 }, { n: 2 }] });
      for (const n of [1, 2]) store.insert("quotaLedger", { missionId: m.id, lane: "brain",
        modelId: n === 1 ? "helium" : "flash-lite-3-5", units: 1, day: "2026-12-27",
        status: "spent", requestNumber: n, idempotencyKey: `quota:${m.id}:req${n}` });
  }
  store.update("projects", project.id, { stage: "qa" });
  store.insert("approvals", { projectId: project.id, gate: "spec", decision: "approved", byWhom: "Awais" });
  approveGate(store, project.id, "deploy", "Awais");
  const { fetchImpl } = scriptedGemini(["ok"]);
  const report = await runProjectPipeline(engine, project.id, { env, fetchImpl, step: true });
  assert.ok(report.steps.some((s) => /requeued security:.*provider recovery/.test(s)), report.steps.join(" | "));
  const sec = store.all("missions", (m) => m.projectId === project.id && m.factory === "security")[0];
  assert.equal(sec.status, "verify", "security ran on the recovery request, awaiting human verify");
  assert.equal(sec.requestCount, 3);
});

test("settings + project UI: githubConfigured surfaces in /api/state; Push button gating markers present (no Settings GitHub section)", async () => {
  const { server } = createApp({ store: new Store(null),
    env: { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", GITHUB_TOKEN: "fake-test-token" } });
  await new Promise((res) => server.listen(0, res));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const state = await (await fetch(base + "/api/state", { headers: { "x-access-key": "k" } })).json();
    assert.equal(state.settings.githubConfigured, true, "boolean only, carried to UI");
    assert.ok(!JSON.stringify(state.settings).includes("fake-test-token"), "token never in state");
    const gh = await (await fetch(base + "/api/github/status", { headers: { "x-access-key": "k" } })).json();
    assert.equal(gh.github.configured, true);
  } finally { server.close(); }

  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  // Clean front: Settings is the per-agent API keys page; GitHub state
  // surfaces only where it gates the Push button (Projects).
  assert.ok(!html.includes('id="githubState"') && !html.includes("GitHub token settings"), "no Settings GitHub section");
  assert.ok(html.includes('id="agentKeys"') && html.includes("Per-agent keys"), "Settings = API keys page");
  assert.ok(js.includes("state.settings?.githubConfigured"), "project render reads githubConfigured for push gating");
  assert.ok(js.includes("data-github-push") && js.includes("Push to GitHub"), "push button in project UI");
  // UI batch 2: disabled with the full missing list (qa/security/video/
  // deploy + deploy approval), superseding the approval-only title.
  assert.ok(js.includes('disabled title="Push locked — missing:'), "disabled with missing list before gate complete");
  assert.ok(js.includes("dry-run preview"), "not-configured = dry-run preview label");
  assert.ok(js.includes("/github-push"), "button calls the push route");
  assert.ok(js.includes("r.commitSha") && js.includes("r.owner"), "result repo + SHA shown");
  assert.ok(js.includes("data-recover-project"), "blocked-mission recovery surfaced in project panel");
  assert.ok(js.includes("m.recoveryEligible"), "card recovery uses server eligibility, not requestCount/effectiveModel gates");
});
