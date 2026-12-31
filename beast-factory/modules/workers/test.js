// Workers lease / paid-interaction regressions (bugfix4-10): degraded
// storage must not steal a live lease, a paid Antigravity interaction
// is polled to completion regardless of model routing or a missing
// key, progress is content-aware, and a stale runner finishes/blocks/
// registers nothing. Fake fetch only — no live calls.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../storage/backend.js";
import { Engine } from "../missions/backend.js";
import { selectSkills } from "../skills/backend.js";
import { runMission, pollAntigravityMission, sandboxStale } from "./backend.js";
import { finishEvidence } from "./evidence-finish.js";

const env = { GEMINI_API_KEY: "test-key-not-real" };
const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };
const jsonRes = (obj) => ({ ok: true, status: 200, headers: { get: () => "application/json" },
  json: async () => obj, text: async () => JSON.stringify(obj) });
function evidenceJson(store, factory = "code") {
  const skills = selectSkills(store, factory).map((s) => s.name);
  return JSON.stringify({ status: "done", summary: "Built it in the sandbox and ran it.",
    artifacts: ["workspace/out.js"], evidence: ["node out.js -> ok"], risks: [], next: "none",
    skills_applied: skills.map((s) => ({ skill: s, how: `applied ${s}` })) });
}
function interactionMission(engine, store, patch = {}) {
  const { mission } = engine.createMission({ factory: "code", title: "AG build", objective: "build it", modelId: "antigravity" });
  const claimed = engine.claimMission(mission.id, "w1");
  store.update("missions", mission.id, { requestCount: 1,
    requests: [{ n: 1, at: new Date().toISOString(), modelId: "antigravity", model: "antigravity-preview-09-2026" }],
    antigravity: { interactionId: "int-paid", environmentId: "env-1", status: "running",
      stepsCount: 1, stepTypes: { code_execution: 1 }, polls: 1,
      modelId: "antigravity", model: "antigravity-preview-09-2026",
      startedAt: new Date().toISOString(), lastProgressAt: new Date().toISOString() },
    ...patch });
  return { mission, claimed };
}

test("degraded confirmClaim: stale snapshot cannot requeue another worker's live lease", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  const stale = engine.claimMission(mission.id, "w-stale");
  // Lease taken over by a live worker; storage then degrades.
  store.update("missions", mission.id, { lease: { owner: "w-live", token: "live-token",
    claimedAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + 120000 } });
  store.degraded = true;
  const r = await runMission(engine, stale, { workerId: "w-stale", env,
    fetchImpl: async () => { throw new Error("must not fetch"); } });
  assert.equal(r.reason, "storage_wait");
  const after = store.get("missions", mission.id);
  assert.equal(after.status, "running", "live run must not be requeued/stolen");
  assert.equal(after.lease.owner, "w-live");
  assert.equal(after.lease.token, "live-token");
});

test("degraded confirmClaim: own claim is still handed back to queued", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  const claimed = engine.claimMission(mission.id, "w1");
  store.degraded = true;
  const r = await runMission(engine, claimed, { workerId: "w1", env,
    fetchImpl: async () => { throw new Error("must not fetch"); } });
  assert.equal(r.reason, "storage_wait");
  const after = store.get("missions", mission.id);
  assert.equal(after.status, "queued");
  assert.equal(after.lease, null);
});

test("paid interaction: model change does not abandon it or spend a second request", async () => {
  const { store, engine } = fresh();
  // Resolved model is now a text model (routing/settings changed).
  const { mission, claimed } = interactionMission(engine, store, { resolvedModelId: "helium" });
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || "GET" });
    return jsonRes({ id: "int-paid", environment_id: "env-1", status: "completed",
      steps: [{ type: "code_execution" }], output_text: evidenceJson(store) });
  };
  const r = await runMission(engine, claimed, { workerId: "w1", env, fetchImpl, pollWindowMs: 5000, pollIntervalMs: 1 });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, "no second interaction/request created");
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "verify");
  assert.equal(m.requestCount, 1, "resume spends no request");
  assert.equal(m.evidence.modelId, "antigravity", "attributed to creator, not resolved-now model");
});

test("paid interaction: missing key is resumable, not blocked/abandoned", async () => {
  const { store, engine } = fresh();
  const { mission } = interactionMission(engine, store);
  const r = await pollAntigravityMission(engine, mission.id, { env: {},
    fetchImpl: async () => { throw new Error("must not fetch"); }, pollWindowMs: 0 });
  assert.equal(r.reason, "key_not_configured");
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "running", "not blocked: requeue would clear the interaction");
  assert.equal(m.antigravity.interactionId, "int-paid", "paid interaction preserved");
  assert.ok(m.lease.expiresAt <= Date.now(), "lease expired so polling can resume/claim");
});

test("sandboxStale: old mission with no interaction timestamps is not instantly stale", () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "old", objective: "build" });
  const m = { ...store.get("missions", mission.id), createdAt: new Date(Date.now() - 86400000).toISOString(),
    statusAt: new Date(Date.now() - 86400000).toISOString(), requests: [],
    antigravity: { interactionId: "int-new", status: "running", polls: 0 } };
  assert.equal(sandboxStale(m, Date.now(), env), null);
});

test("poll progress: growing step content counts as progress, identical content goes stale", async () => {
  const { store, engine } = fresh();
  const { mission } = interactionMission(engine, store);
  const running = (text) => async () => jsonRes({ id: "int-paid", environment_id: "env-1",
    status: "running", steps: [{ type: "code_execution", text }] });
  let r = await pollAntigravityMission(engine, mission.id, { env, fetchImpl: running("a"), pollWindowMs: 0, pollIntervalMs: 1 });
  assert.equal(r.reason, "antigravity_running");
  // Backdate progress 15 min (past the 8-min no-progress bound).
  const old = new Date(Date.now() - 15 * 60000).toISOString();
  const ag = store.get("missions", mission.id).antigravity;
  store.update("missions", mission.id, { antigravity: { ...ag, startedAt: old, lastProgressAt: old } });
  r = await pollAntigravityMission(engine, mission.id, { env, fetchImpl: running("a".repeat(500)), pollWindowMs: 0, pollIntervalMs: 1 });
  assert.equal(r.reason, "antigravity_running", "content growth must not be abandoned as stale");
  assert.ok(Date.parse(store.get("missions", mission.id).antigravity.lastProgressAt) > Date.now() - 60000);
  // Same content again with backdated progress: genuinely stuck.
  const ag2 = store.get("missions", mission.id).antigravity;
  store.update("missions", mission.id, { antigravity: { ...ag2, startedAt: old, lastProgressAt: old } });
  r = await pollAntigravityMission(engine, mission.id, { env, fetchImpl: running("a".repeat(500)), pollWindowMs: 0, pollIntervalMs: 1 });
  assert.equal(r.reason, "sandbox_stale_timeout");
});

test("poll heartbeat: lease renewed before a slow fetch, completion still lands", async () => {
  const { store, engine } = fresh();
  const { mission, claimed } = interactionMission(engine, store);
  store.update("missions", mission.id, { lease: { ...claimed.lease, expiresAt: Date.now() + 5000, heartbeatAt: Date.now() } });
  let expiresAtFetch = 0;
  const fetchImpl = async () => {
    expiresAtFetch = store.get("missions", mission.id).lease.expiresAt;
    return jsonRes({ id: "int-paid", environment_id: "env-1", status: "completed",
      steps: [{ type: "code_execution" }], output_text: evidenceJson(store) });
  };
  const r = await pollAntigravityMission(engine, mission.id,
    { workerId: "w1", leaseToken: claimed.lease.token, env, fetchImpl, pollWindowMs: 5000, pollIntervalMs: 1 });
  assert.ok(expiresAtFetch > Date.now() + 30000, "lease must cover the fetch timeout");
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(store.get("missions", mission.id).status, "verify");
});

test("create: lease lost during interaction create does not overwrite the new owner", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "AG", objective: "build", modelId: "antigravity" });
  const claimed = engine.claimMission(mission.id, "w1");
  const fetchImpl = async (url, opts = {}) => {
    assert.equal(opts.method, "POST");
    // Another instance takes over and stores its own interaction.
    store.update("missions", mission.id, {
      lease: { owner: "w2", token: "w2-token", claimedAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + 120000 },
      antigravity: { interactionId: "int-other", status: "running", polls: 0 } });
    return jsonRes({ id: "int-new", environment_id: "env-9", status: "running", steps: [] });
  };
  const r = await runMission(engine, claimed, { workerId: "w1", env, fetchImpl, pollWindowMs: 0, pollIntervalMs: 1 });
  assert.equal(r.reason, "claim_lost");
  assert.equal(r.interactionId, "int-new", "paid id surfaced for recovery");
  const m = store.get("missions", mission.id);
  assert.equal(m.antigravity.interactionId, "int-other", "new owner's interaction untouched");
  assert.equal(m.lease.owner, "w2");
});

test("finishEvidence: stale runner completes/blocks/registers nothing", () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "AG", objective: "build" });
  const claimed = engine.claimMission(mission.id, "w1");
  store.update("missions", mission.id, { lease: { owner: "w2", token: "w2-token",
    claimedAt: Date.now(), heartbeatAt: Date.now(), expiresAt: Date.now() + 120000 } });
  const pack = { skills: [] };
  const done = { status: "done", summary: "done", artifacts: [{ name: "index.html", content: "<html><body>hi</body></html>" }],
    evidence: ["ran"], risks: [], next: "none", skills_applied: [] };
  let r = finishEvidence(engine, claimed, { workerId: "w1", leaseToken: claimed.lease.token,
    pack, evidence: done, rawText: null, key: "k", mock: false });
  assert.equal(r.reason, "claim_lost");
  assert.equal(store.all("artifacts", (a) => a.missionId === mission.id).length, 0, "no artifacts filed by stale runner");
  const blockedEv = { status: "blocked", summary: "stuck", artifacts: [], evidence: [], risks: [], next: "help", skills_applied: [] };
  r = finishEvidence(engine, claimed, { workerId: "w1", leaseToken: claimed.lease.token,
    pack, evidence: blockedEv, rawText: null, key: "k", mock: false });
  assert.equal(r.reason, "claim_lost", "worker-blocked path must honour claim loss");
  assert.equal(store.get("missions", mission.id).status, "running", "new owner's mission not blocked/completed");
});
