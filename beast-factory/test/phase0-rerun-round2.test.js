// Phase 0 rerun round 2: planning died >90s requiring manual Replan,
// old roots starved fresh task, Playwright executable toast, Gemini 503.
import { test } from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../modules/storage/backend.js";
import { Engine, runningWorkCount, isCoordinationRoot } from "../modules/missions/backend.js";
import { planTask, isTransientPlannerError } from "../modules/planner/backend.js";
import { playwrightGate } from "../modules/orchestration/browser-gate.js";
import { FACTORIES } from "../modules/factories/registry.js";
import { createApp } from "../src/server.js";

const app = readAppJs();
const serverSrc = ["../src/server/planner.js", "../src/server/routes-missions.js"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
const validPlan = JSON.stringify({ goal: "g", summary: "s", steps: [
  { title: "Scope", owner: "main-office", detail: "scope it", check: "scoped" },
  { title: "Build artifact", owner: "code", detail: "build the working artifact index.html", check: "artifact exists" },
  { title: "Verify", owner: "qa", detail: "verify it", check: "verified" },
], checks: ["ok"], risks: [], skills: [] });

test("planner 503: bounded backoff between ladder models, fast-model retry rescues", async () => {
  const delays = [], calls = [];
  let flashCalls = 0;
  const plan = await planTask({ objective: "Build a landing page website", factories: FACTORIES,
    sleepImpl: async (ms) => { delays.push(ms); }, random: () => 0,
    callModel: async (modelId) => {
      calls.push(modelId);
      if (modelId === "flash-lite-3-5" && ++flashCalls === 2) return validPlan;
      const e = new Error("Gemini API 503 high demand"); e.status = 503; throw e;
    } });
  assert.equal(plan.planner.used, "flash-lite-3-5");
  // Intentional speed change (fast-path slice): simple one-page objective
  // skips Helium and halves planner backoff (500ms between ladder models,
  // 1500ms before the same-model fast retry; jitter still added in prod).
  // Bounded + fast-model rescue unchanged; full ladder for complex work
  // is asserted in the storm test below.
  assert.deepEqual(calls, ["hydrogen", "flash-lite-3-5", "flash-lite-3-5"]);
  assert.deepEqual(delays, [500, 1500], "exponential backoff, bounded");
  assert.equal(plan.planner.fallbacks.length, 2);
});

test("planner 503 storm: deterministic fallback after bounded attempts, PerDay never transient", async () => {
  let calls = 0;
  const plan = await planTask({ objective: "Build a landing page website", factories: FACTORIES,
    sleepImpl: async () => {}, random: () => 0,
    callModel: async () => { calls++; const e = new Error("Gemini API 503 UNAVAILABLE"); e.status = 503; throw e; } });
  assert.equal(calls, 3, "fast-path 2 ladder + 1 bounded retry, never infinite");
  // Complex objective: full 3-model ladder + 1 bounded retry preserved.
  let calls2 = 0;
  const plan2 = await planTask({ objective: "Build a shop app with payment auth", factories: FACTORIES,
    sleepImpl: async () => {}, random: () => 0,
    callModel: async () => { calls2++; const e = new Error("Gemini API 503 UNAVAILABLE"); e.status = 503; throw e; } });
  assert.equal(calls2, 4, "complex: 3 ladder + 1 bounded retry, never infinite");
  assert.equal(plan2.planner.used, "structured-fallback");
  assert.equal(plan.planner.used, "structured-fallback");
  assert.match(plan.summary, /no model wrote it/);
  assert.equal(isTransientPlannerError({ message: "Gemini API 429 PerDay quota" }), false);
  assert.equal(isTransientPlannerError({ message: "Gemini API 503 high demand" }), true);
});

test("parallel cap: old coordination roots do not starve fresh child, real workers still count", () => {
  const store = new Store(null); const engine = new Engine(store);
  for (let i = 0; i < 5; i++) {
    const { mission } = engine.createMission({ factory: "main-office", title: `old root ${i}`, objective: "build" });
    store.update("missions", mission.id, { status: "running",
      orchestration: { state: "running", steps: [{ n: 1, owner: "code", status: "pending" }] },
      lease: { owner: `main-office:orchestrator:${i}`, token: `t${i}`, fence: 1, claimedAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + 600000 } });
    assert.equal(isCoordinationRoot(store.get("missions", mission.id)), true);
  }
  assert.equal(runningWorkCount(store.all("missions")), 0, "coordination leases are not model work");
  const { mission: child } = engine.createMission({ factory: "code", title: "fresh child", objective: "build" });
  assert.ok(engine.claimMission(child.id, "worker:fresh"), "fresh child claims despite 5 old roots");
  // Fill remaining worker slots; next worker must wait (cap is real).
  for (let i = 0; i < 2; i++) {
    const { mission } = engine.createMission({ factory: "design", title: `worker ${i}`, objective: "x" });
    assert.ok(engine.claimMission(mission.id, `worker:${i}`));
  }
  const { mission: waiting } = engine.createMission({ factory: "qa", title: "waiting", objective: "x" });
  assert.equal(engine.claimMission(waiting.id, "worker:waiting"), null, "3 real workers fill cap");
});

test("browser gate: Chromium executable missing reports unavailable, never throws", async () => {
  const gate = await playwrightGate(
    [{ name: "index.html", content: "<html><body><h1>Hi there everyone</h1></body></html>" }],
    { loadDriver: async () => ({ chromium: { launch: async () => {
      throw new Error("Executable doesn't exist at /root/.cache/ms-playwright/chromium"); } } }) });
  assert.equal(gate.available, false);
  assert.equal(gate.browserRun, false);
  assert.equal(gate.ok, null, "no fake pass, no blocker");
  assert.match(gate.note, /NOT run, no pass claimed/);
});

test("UI: stale planning auto-replans, fresh priority, no manual Replan, gate toast suppressed", () => {
  assert.doesNotMatch(app, /tap Replan/);
  assert.doesNotMatch(app, /Replan &amp; run/);
  assert.match(app, /replanning automatically \(attempt/);
  assert.match(app, /a fallback plan starts automatically/);
  assert.match(app, /submission\?\.state === "planning"[\s\S]{0,200}return 0/);
  assert.match(app, /fresh task first at every priority/);
  assert.match(app, /recoveryEligible[\s\S]{0,160}return 2/);
  assert.match(app, /Browser test unavailable on this server/);
  assert.doesNotMatch(app, /Auto-resume failed[^\n]*playwright/i);
});

test("server: bounded planning attempts, deterministic after cap, provider auto-recovery", async () => {
  assert.match(serverSrc, /MAX_PLANNING_ATTEMPTS = 2/);
  assert.match(serverSrc, /planning died \$\{MAX_PLANNING_ATTEMPTS\} times/);
  assert.match(serverSrc, /recoveryEligible\(existing\)[\s\S]{0,120}requeueMission/);
  // Integration: stale planning at attempt cap replans deterministically
  // via run-next with zero manual step, even in mock mode.
  const store = new Store(null);
  const { server } = createApp({ store, env: { BEAST_MOCK: "1" } });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { "content-type": "application/json", "x-access-key": "" };
  try {
    const engine = new Engine(store);
    const { mission } = engine.createMission({ factory: "main-office", title: "Subah Ki Chai",
      objective: "Build a one-page website for a chai dhaba in Shabqadar with menu prices" });
    store.update("missions", mission.id, { submission: { state: "planning",
      at: new Date(Date.now() - 120000).toISOString(), attempt: 2, maxAttempts: 2 } });
    const res = await fetch(base + "/api/run-next", { method: "POST", headers: H,
      body: JSON.stringify({ missionId: mission.id }) });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    const after = store.get("missions", mission.id);
    assert.ok(after.plan?.steps?.length >= 3, "plan exists after auto-replan");
    assert.equal(after.submission.state, "planned");
    assert.equal(after.submission.attempt, 3);
    assert.match(after.plan.planner.fallbacks[0].error, /deterministic fallback after bounded auto-replan/);
  } finally { server.close(); }
});
