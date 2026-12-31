// Phase 0 rerun round 3: planning cycles, stale leases, write conflicts,
// Code attempt-3 Gemini 429 / Antigravity input limit, identical cards.
import { test } from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store, PostgresStore, mergeStates, emptyState } from "../modules/storage/backend.js";
import { Engine, PLANNING_STALE_MS, isStalePlanning, isLeaseLive, runningWorkCount, recoveryEligible } from "../modules/missions/backend.js";
import { planTask } from "../modules/planner/backend.js";
import { classifyProviderError, compactPack, runNext } from "../modules/workers/backend.js";
import { runOrchestration } from "../modules/orchestration/backend.js";
import { FACTORIES } from "../modules/factories/registry.js";

const app = readAppJs();
const serverSrc = ["../src/server/planner.js"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
const validPlan = JSON.stringify({ goal: "g", summary: "s", steps: [
  { title: "Scope", owner: "main-office", detail: "scope", check: "scoped" },
  { title: "Build", owner: "code", detail: "build index.html", check: "exists" },
  { title: "Verify", owner: "qa", detail: "verify", check: "verified" },
], checks: ["ok"], risks: [], skills: [] });

test("planning: stale at 65s, fast-only second attempt, attempt merge never resets", async () => {
  assert.equal(PLANNING_STALE_MS, 65000);
  const now = Date.now();
  assert.equal(isStalePlanning({ submission: { state: "planning", at: new Date(now - 64999).toISOString() } }, now), false);
  assert.equal(isStalePlanning({ submission: { state: "planning", at: new Date(now - 65000).toISOString() } }, now), true);
  const calls = [];
  const plan = await planTask({ objective: "Build a landing page", factories: FACTORIES,
    ladder: ["flash-lite-3-5"], maxModelCalls: 1,
    callModel: async (id) => { calls.push(id); return validPlan; } });
  assert.deepEqual(calls, ["flash-lite-3-5"]);
  assert.equal(plan.planner.used, "flash-lite-3-5");
  assert.match(serverSrc, /MAX_PLANNING_ATTEMPTS = 2/);
  assert.match(serverSrc, /ladder: planningAttempt > 1 \? \["flash-lite-3-5"\]/);

  const base = emptyState(), local = emptyState(), remote = emptyState();
  const rec = (submission, updatedAt) => ({ id: "m1", status: "queued", submission, updatedAt });
  base.missions = [rec({ state: "planning", attempt: 1, maxAttempts: 3, at: "2026-12-30T00:00:00Z" }, "2026-12-30T00:00:00Z")];
  local.missions = [rec({ state: "planning", attempt: 1, maxAttempts: 3, at: "2026-12-30T00:01:00Z" }, "2026-12-30T00:02:00Z")];
  remote.missions = [rec({ state: "planning", attempt: 2, maxAttempts: 2, at: "2026-12-30T00:01:05Z", firstAt: "2026-12-30T00:00:00Z" }, "2026-12-30T00:01:05Z")];
  const merged = mergeStates(base, local, remote).missions[0];
  assert.equal(merged.submission.attempt, 2, "stale writer cannot reset attempt");
  assert.equal(merged.submission.maxAttempts, 2);
});

test("lease: heartbeat-stale old work does not fill cap; fresh queued claims first", () => {
  const store = new Store(null); const engine = new Engine(store); const now = Date.now();
  for (let i = 0; i < 3; i++) {
    const { mission } = engine.createMission({ factory: "code", title: `old ${i}`, objective: "build" });
    store.update("missions", mission.id, { status: "running", lease: { owner: `old:${i}`, token: `t${i}`, fence: 1,
      claimedAt: now - 300000, heartbeatAt: now - 180000, expiresAt: now + 300000 } });
    assert.equal(isLeaseLive(store.get("missions", mission.id), now), false);
  }
  assert.equal(runningWorkCount(store.all("missions"), now), 0);
  const { mission: oldQueued } = engine.createMission({ factory: "qa", title: "old queued", objective: "x" });
  store.get("missions", oldQueued.id).createdAt = new Date(now - 3600000).toISOString();
  const { mission: fresh } = engine.createMission({ factory: "design", title: "fresh", objective: "x" });
  assert.equal(engine.claimNext("worker:fresh").id, fresh.id, "fresh task isolation/priority");
});

test("postgres: >5 write conflicts merge with backoff instead of throwing", async () => {
  const delays = []; let updates = 0, version = 1;
  const remote = emptyState();
  const store = new PostgresStore("postgres://u:p@db.example.com:5432/db", {
    driver: "pg", sleepImpl: async (ms) => delays.push(ms), random: () => 0,
    pgQueryImpl: async (sql) => {
      if (/^UPDATE/.test(sql)) { updates++; return updates <= 7 ? [] : [{ version: ++version }]; }
      if (/^SELECT value/.test(sql)) return [{ value: remote, version: ++version }];
      throw new Error(sql);
    } });
  store.loaded = true; store.version = 1; store.base = emptyState(); store.data = emptyState();
  store.data.missions.push({ id: "fresh", status: "queued", submission: { state: "planning", attempt: 2, maxAttempts: 2 } });
  store.dirty = true;
  await store.persist();
  assert.equal(updates, 8);
  assert.equal(store.conflictCount, 7);
  assert.deepEqual(delays, [25, 50, 100, 200, 400, 500, 500]);
  assert.equal(store.data.missions[0].submission.attempt, 2);
});

function evidenceText(prompt) {
  const skills = [...prompt.matchAll(/\{"skill":"([^"]+)","how"/g)].map((m) => m[1]);
  return JSON.stringify({ status: "done", summary: "ok", artifacts: ["a"], evidence: ["proof"],
    risks: [], next: "none", skills_applied: skills.map((s) => ({ skill: s, how: `applied ${s}` })) });
}
function scripted(outcomes) {
  const calls = [];
  return { calls, fetchImpl: async (url, opts = {}) => {
    calls.push(String(url));
    const o = outcomes[calls.length - 1] ?? "ok";
    const prompt = JSON.parse(opts.body || "{}").contents?.[0]?.parts?.[0]?.text || "";
    const res = (status, obj) => ({ ok: status < 300, status, json: async () => obj,
      text: async () => JSON.stringify(obj), headers: { get: () => null } });
    if (o === "ok") return res(200, { candidates: [{ content: { parts: [{ text: evidenceText(prompt) }] } }] });
    return res(o.status, o.body);
  } };
}

test("429/input-limit at request 3 rotates compact fallback within cap", async () => {
  assert.equal(classifyProviderError(new Error("Gemini API 400: input token count exceeds limit")).kind, "input-limit");
  assert.equal(classifyProviderError(Object.assign(new Error("Gemini API 429 PerDay"), { status: 429, perDayQuota: true })).kind, "429-perday");
  const compact = compactPack({ objective: "build", context: "x".repeat(30000), checkTarget: "y".repeat(30000),
    planText: "z".repeat(10000), skillsGuidance: "s".repeat(10000), outputContract: "json" });
  assert.ok(compact.context.length < 30000 && compact.compactedForInputLimit);

  const store = new Store(null); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "architect", title: "Build page", objective: "plan landing page", modelId: "helium" });
  store.update("missions", mission.id, { requestCount: 2, resolvedModelId: "helium",
    requests: [{ n: 1, modelId: "antigravity" }, { n: 2, modelId: "helium" }], providerFailure: { kind: "429", requestCount: 2 } });
  for (const n of [1, 2]) store.insert("quotaLedger", { missionId: mission.id, lane: "builder", units: 1,
    day: "2026-12-30", status: "spent", requestNumber: n, idempotencyKey: `quota:${mission.id}:req${n}` });
  const { fetchImpl, calls } = scripted([
    { status: 429, body: { error: { message: "input token limit exceeded", details: [{ quotaId: "InputTokensPerMinute" }] } } },
    "ok"]);
  const r = await runNext(engine, { factory: "architect", missionId: mission.id,
    env: { GEMINI_API_KEY: "fake" }, fetchImpl, sleepImpl: async () => {} });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls.length, 2);
  const after = store.get("missions", mission.id);
  assert.equal(after.status, "verify");
  assert.equal(after.requestCount, 4);
  assert.equal(after.autoRecovery.cause, "input-limit");
});

test("orchestration: provider wait does not spend repair cap or need manual Reclaim", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const { mission: root } = engine.createMission({ factory: "main-office", title: "Fresh", objective: "build landing page" });
  store.update("missions", root.id, { plan: { planner: { used: "structured-fallback" }, summary: "s", steps: [
    { n: 1, title: "Build", owner: "code", detail: "build index.html", check: "exists" },
    { n: 2, title: "Verify", owner: "qa", detail: "verify", check: "ok" },
  ], checks: [], risks: [], skills: [] } });
  let runs = 0;
  const runMission = async (eng, child) => {
    runs++;
    if (runs === 1) {
      eng.blockMission(child.id, "model request failed: Gemini API 429 input token limit exceeded",
        { providerFailure: { kind: "input-limit", retryDelaySec: 30 } });
      return { ok: false, reason: "model_error", detail: "429 input limit" };
    }
    eng.completeToVerify(child.id, child.lease.owner, { status: "done", summary: "ok",
      artifacts: [{ name: "index.html", content: "<html><body><h1>Hi</h1><p>Menu Rs 100</p></body></html>" }],
      evidence: ["ok"], risks: [], next: "none", skills_applied: [] }, child.lease.token);
    return { ok: true };
  };
  const r1 = await runOrchestration(engine, root.id, { runMission, env: {} });
  assert.equal(r1.reason, "provider_wait");
  let orch = store.get("missions", root.id).orchestration;
  assert.equal(orch.steps[0].attempts, 0, "repair attempt unspent");
  assert.equal(orch.steps[0].providerAttempts, 1);
  assert.ok(Date.parse(orch.nextResumeAt) > Date.now() + 3000, "visible backoff (5s, inside 20m window)");
  const r2 = await runOrchestration(engine, root.id, { runMission, env: {} });
  orch = store.get("missions", root.id).orchestration;
  assert.equal(orch.steps[0].status, "done", JSON.stringify(r2));
  assert.equal(runs >= 2, true);
});

test("UI: identical cards show run id/time; stale planning and fresh priority updated", () => {
  assert.match(app, /missionRunLabel/);
  assert.match(app, /Run #/);
  assert.match(app, /65000/);
  assert.doesNotMatch(app, /over 90s/);
  assert.match(app, /fresh task first at every priority/);
  assert.match(app, /provider backoff until/);
});
