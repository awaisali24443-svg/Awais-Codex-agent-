// Antigravity backend + frontend (Awais, 2026-12-26). Fake Interactions
// API only — no live calls. One background interaction = one request;
// polling/resume never spends quota or increments requestCount.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { runNext, pollAntigravityMission, interactionState, interactionOutputText, summarizeSteps } from "../src/workers.js";
import { validateModelChoice, resolveModel } from "../src/models.js";
import { createApp } from "../src/server.js";

const env = { GEMINI_API_KEY: "test-key-not-real" };
function fresh() { const store = new Store(null); return { store, engine: new Engine(store) }; }
function evidenceJson(skills) {
  return JSON.stringify({ status: "done", summary: "Built slugify in sandbox and ran it.",
    artifacts: ["workspace/slugify.js"], evidence: ["node slugify.js -> hello-world"], risks: [], next: "none",
    skills_applied: skills.map((s) => ({ skill: s, how: `applied ${s} in sandbox` })) });
}
// Fake Interactions API: POST create -> running; GET poll -> sequence.
function fakeInteractions(pollStates, { createStatus = 200 } = {}) {
  const calls = [];
  let poll = 0;
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null,
      headers: opts.headers });
    const jsonRes = (status, obj) => ({ ok: status < 300, status, json: async () => obj,
      text: async () => JSON.stringify(obj), headers: { get: () => "application/json" } });
    if (String(url).endsWith("/interactions") && opts.method === "POST") {
      if (createStatus !== 200) return jsonRes(createStatus, { error: { message: "high demand" } });
      return jsonRes(200, { id: "int-123", environment_id: "env-456", status: "running",
        steps: [{ type: "reasoning" }] });
    }
    if (String(url).includes("/environments/")) {
      return { ok: true, status: 200, headers: { get: () => "application/x-tar" },
        arrayBuffer: async () => new TextEncoder().encode("sandbox-files").buffer,
        text: async () => "sandbox-files" };
    }
    const st = pollStates[Math.min(poll++, pollStates.length - 1)];
    return jsonRes(200, st);
  };
  return { fetchImpl, calls };
}
const completed = (skills) => ({ id: "int-123", environment_id: "env-456", status: "completed",
  steps: [{ type: "reasoning" }, { type: "code_execution" }, { type: "code_execution" }],
  output_text: evidenceJson(skills) });

test("antigravity: Builder lane default after live verification 2026-12-26", () => {
  assert.equal(validateModelChoice("antigravity"), "antigravity");
  const { store, engine } = fresh();
  assert.equal(resolveModel(store, { factory: "code" }, {}).modelId, "antigravity"); // live DONE 2026-12-26
  const { mission } = engine.createMission({ factory: "code", title: "AG task", objective: "build it", modelId: "antigravity" });
  const sel = resolveModel(store, { factory: "code", mission }, {});
  assert.equal(sel.engine, "antigravity"); assert.equal(sel.lane, "builder"); assert.equal(sel.rpd, 100);
  assert.equal(sel.apiModel, "antigravity-preview-09-2026");
  // lane env pin must not replace the agent id
  assert.equal(resolveModel(store, { factory: "code", mission }, { GEMINI_MODEL_BUILDER: "pin" }).apiModel, "antigravity-preview-09-2026");
});

test("antigravity: create+poll completes, 1 request, skills validated", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "AG build", objective: "slugify", modelId: "antigravity" });
  // injected starter skills for code factory are known after pack build;
  // read them via a first run's stored injectedSkills is circular, so use
  // the skills catalogue starter names through run with dynamic evidence:
  const { selectSkills } = await import("../src/skills.js");
  const skills = selectSkills(store, "code").map((s) => s.name);
  const { fetchImpl, calls } = fakeInteractions([{ id: "int-123", environment_id: "env-456", status: "running", steps: [{ type: "reasoning" }, { type: "code_execution" }] }, completed(skills)]);
  const r = await runNext(engine, { factory: "code", env, fetchImpl, pollWindowMs: 5000, pollIntervalMs: 1 });
  assert.equal(r.ok, true, JSON.stringify(r));
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "verify"); assert.equal(m.requestCount, 1);
  assert.equal(engine.quotaEntriesFor(m.id).length, 1);
  assert.equal(engine.quotaEntriesFor(m.id)[0].lane, "builder");
  assert.deepEqual(m.skillsApplied.map((x) => x.skill).sort(), [...skills].sort());
  assert.equal(m.antigravity.interactionId, "int-123");
  assert.equal(m.antigravity.environmentId, "env-456");
  assert.equal(m.antigravity.stepsCount, 3);
  assert.equal(m.antigravity.stepTypes.code_execution, 2);
  const create = calls.find((c) => c.method === "POST");
  assert.equal(create.body.agent, "antigravity-preview-09-2026");
  assert.equal(create.body.environment, "remote"); assert.equal(create.body.background, true);
  assert.match(create.body.input, /skills_applied/);
  assert.equal(create.headers["x-goog-api-key"], "test-key-not-real");
});

test("antigravity: long build stays running, resume polls without 2nd request", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "AG long", objective: "big build", modelId: "antigravity" });
  const { selectSkills } = await import("../src/skills.js");
  const skills = selectSkills(store, "code").map((s) => s.name);
  const running = { id: "int-123", environment_id: "env-456", status: "running", steps: [{ type: "code_execution" }] };
  const fake = fakeInteractions([running, running, completed(skills)]);
  const r1 = await runNext(engine, { factory: "code", env, fetchImpl: fake.fetchImpl, pollWindowMs: 0, pollIntervalMs: 1 });
  assert.equal(r1.ok, false); assert.equal(r1.reason, "antigravity_running");
  let m = store.get("missions", mission.id);
  assert.equal(m.status, "running"); assert.equal(m.requestCount, 1);
  assert.equal(m.checkpoint.stage, "antigravity-running");
  // resume via run-next (expired lease claim): polls same interaction
  const r2 = await runNext(engine, { factory: "code", env, fetchImpl: fake.fetchImpl, pollWindowMs: 5000, pollIntervalMs: 1 });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  m = store.get("missions", mission.id);
  assert.equal(m.status, "verify"); assert.equal(m.requestCount, 1, "resume must not count a new request");
  assert.equal(engine.quotaEntriesFor(m.id).length, 1, "resume must not spend quota again");
  assert.equal(fake.calls.filter((c) => c.method === "POST").length, 1, "exactly one interaction created");
  assert.ok(m.antigravity.polls >= 1);
});

test("antigravity: poll endpoint + files proxy + failed interaction blocks", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "AG fail", objective: "x", modelId: "antigravity" });
  const fake = fakeInteractions([{ id: "int-123", environment_id: "env-456", status: "failed", error: { message: "sandbox exploded" } }]);
  const r = await runNext(engine, { factory: "code", env, fetchImpl: fake.fetchImpl, pollWindowMs: 5000, pollIntervalMs: 1 });
  assert.equal(r.ok, false); assert.equal(r.reason, "model_error");
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "blocked"); assert.match(m.blockedReason, /sandbox exploded/);
  assert.match(m.blockedReason, /provider-recovery requeue/);
  // requeue clears interaction so repair creates a fresh one
  const rq = engine.requeueMission(m.id);
  assert.equal(rq.antigravity, null);
  // create error blocks honestly, counted once
  const fake2 = fakeInteractions([], { createStatus: 503 });
  const r2 = await runNext(engine, { factory: "code", env, fetchImpl: fake2.fetchImpl, pollWindowMs: 0, pollIntervalMs: 1 });
  assert.equal(r2.ok, false); assert.equal(r2.reason, "model_error");
  assert.match(store.get("missions", m.id).blockedReason, /503/);
  assert.equal(store.get("missions", m.id).requestCount, 3); // create 503 + in-run fallback rotation attempt, both counted
});

test("antigravity: HTTP poll/files routes, login required, UI markers", async () => {
  const { selectSkills } = await import("../src/skills.js");
  const store = new Store(null); const engine = new Engine(store);
  const skills = selectSkills(store, "code").map((s) => s.name);
  const fake = fakeInteractions([completed(skills)]);
  const { server } = createApp({ store, env: { ...env, BEAST_ACCESS_KEY: "k" }, fetchImpl: fake.fetchImpl });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { "x-access-key": "k", "content-type": "application/json" };
  try {
    let res = await fetch(`${base}/api/missions`, { method: "POST", headers: H,
      body: JSON.stringify({ factory: "code", title: "AG http", objective: "build", modelId: "antigravity" }) });
    assert.equal(res.status, 201);
    const { mission } = await res.json();
    // simulate created interaction still running (as after window expiry)
    store.update("missions", mission.id, { status: "running", requestCount: 1,
      antigravity: { interactionId: "int-123", environmentId: "env-456", status: "running", stepsCount: 1, stepTypes: {}, polls: 0 } });
    res = await fetch(`${base}/api/missions/${mission.id}/poll`, { method: "POST", headers: H, body: "{}" });
    assert.equal(res.status, 200);
    const pr = await res.json(); assert.equal(pr.ok, true);
    assert.equal(store.get("missions", mission.id).requestCount, 1, "HTTP poll spends no request");
    res = await fetch(`${base}/api/missions/${mission.id}/files`); // no login: refused
    assert.equal(res.status, 401, "sandbox files download needs login");
    res = await fetch(`${base}/api/missions/${mission.id}/files`, { headers: H });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "sandbox-files");
    assert.match(res.headers.get("content-disposition"), /attachment/);
  } finally { server.close(); }
  const ui = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  // Clean front: no model/lane picker naming the sandbox agent; the card
  // still offers poll/files with the no-extra-request honesty.
  for (const marker of ["data-poll", "data-files", "Sandbox files",
    "polling automatically, no extra request spent", "Working in the sandbox", "/poll"])
    assert.ok(ui.includes(marker), `UI marker missing: ${marker}`);
  assert.ok(!ui.includes("Antigravity sandbox agent"), "no lane/model picker clutter");
});

test("antigravity: interaction helpers", () => {
  assert.equal(interactionState({ status: "completed" }), "completed");
  assert.equal(interactionState({ status: "failed" }), "failed");
  assert.equal(interactionState({ status: "in_progress" }), "running");
  assert.equal(interactionOutputText({ output_text: "hi" }), "hi");
  assert.equal(interactionOutputText({ steps: [{ type: "text", text: "a" }, { content: [{ text: "b" }] }] }), "a\nb");
  assert.deepEqual(summarizeSteps([{ type: "x" }, { type: "x" }, {}]), { stepsCount: 3, stepTypes: { x: 2, step: 1 } });
});
