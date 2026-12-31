// Fix-agent A reliability regressions (audit P1s): lease fence, poll
// lease steal, heartbeat token, flush-before-spend, idempotency
// confirm + merge dedupe, stale-runner side effects. Fake fetch only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, mergeStates, emptyState } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runMission, pollAntigravityMission } from "../modules/workers/backend.js";
import { claimIdempotency, confirmIdempotency } from "../modules/reliability/backend.js";

const env = { GEMINI_API_KEY: "test-only" };
const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };
const evidence = { status: "done", summary: "done work", artifacts: ["a"], evidence: ["proof"], risks: [], next: "none" };
function geminiOk(events) {
  return async (url) => {
    events?.push({ type: "fetch", url: String(url) });
    return { ok: true, status: 200, headers: { get: () => "application/json" },
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(evidence) }] } }] }),
      text: async () => JSON.stringify(evidence) };
  };
}
function flushRecorder(store, events, missionId) {
  store.flush = async () => {
    const m = store.get("missions", missionId);
    events.push({ type: "flush", requestCount: m?.requestCount || 0,
      quota: store.all("quotaLedger", (q) => q.missionId === missionId).map((q) => `${q.requestNumber}:${q.status}`),
      interactionId: m?.antigravity?.interactionId || null });
  };
}

// ---- a. lease fence -------------------------------------------------------
test("fence: heartbeat without token cannot extend a token lease", () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  const claimed = engine.claimMission(mission.id, "w1");
  const before = store.get("missions", mission.id).lease.expiresAt;
  assert.throws(() => engine.heartbeat(mission.id, "w1"), /lease fence/);
  assert.equal(store.get("missions", mission.id).lease.expiresAt, before);
  assert.ok(engine.heartbeat(mission.id, "w1", 120000, claimed.lease.token));
});

test("fence: completeToVerify without the lease token fails", () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  engine.claimMission(mission.id, "w1");
  assert.throws(() => engine.completeToVerify(mission.id, "w1", evidence), /lease fence/);
  assert.throws(() => engine.completeToVerify(mission.id, "w1", evidence, "stale-token"), /lease fence/);
  assert.equal(store.get("missions", mission.id).status, "running");
});

test("fence: tokenless snapshot cannot confirmClaim a token lease", async () => {
  const { engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  const claimed = engine.claimMission(mission.id, "w1");
  assert.equal(await engine.confirmClaim(mission.id, null), null);
  assert.equal((await engine.confirmClaim(mission.id, claimed.lease.token)).id, mission.id);
});

function pollMission(engine, store) {
  const { mission } = engine.createMission({ factory: "code", title: "build", objective: "build a page", modelId: "antigravity" });
  const claimed = engine.claimMission(mission.id, "w1");
  store.update("missions", mission.id, { antigravity: { interactionId: "int-1", status: "running", polls: 0 } });
  return { mission, claimed };
}

test("poll: explicit other worker cannot steal a live lease", async () => {
  const { store, engine } = fresh();
  const { mission, claimed } = pollMission(engine, store);
  let fetches = 0;
  const fetchImpl = async () => { fetches++; return { ok: true, json: async () => ({ id: "int-1", status: "running", steps: [] }), text: async () => "{}" }; };
  const r = await pollAntigravityMission(engine, mission.id, { workerId: "w2-other", env, fetchImpl, pollWindowMs: 0 });
  assert.equal(r.ok, false); assert.equal(r.reason, "lease_held");
  assert.equal(fetches, 0, "refused poll must not fetch");
  const after = store.get("missions", mission.id);
  assert.equal(after.lease.owner, "w1");
  assert.equal(after.lease.token, claimed.lease.token);
  assert.equal(after.lease.expiresAt, claimed.lease.expiresAt, "lease untouched");
});

test("poll: mismatched token refused even with the owner name", async () => {
  const { store, engine } = fresh();
  const { mission } = pollMission(engine, store);
  const r = await pollAntigravityMission(engine, mission.id,
    { workerId: "w1", leaseToken: "not-the-token", env, fetchImpl: async () => { throw new Error("must not fetch"); }, pollWindowMs: 0 });
  assert.equal(r.reason, "lease_held");
});

test("poll: expired-lease takeover rotates the token", async () => {
  const { store, engine } = fresh();
  const { mission } = pollMission(engine, store);
  const past = Date.now() - 1000;
  store.update("missions", mission.id, { lease: { owner: "w1", token: "old-token", fence: 1, claimedAt: past - 1000, heartbeatAt: past, expiresAt: past } });
  const fetchImpl = async () => ({ ok: true, json: async () => ({ id: "int-1", status: "running", steps: [] }), text: async () => "{}" });
  const r = await pollAntigravityMission(engine, mission.id, { workerId: "w2", env, fetchImpl, pollWindowMs: 0, pollIntervalMs: 1 });
  assert.equal(r.reason, "antigravity_running");
  const after = store.get("missions", mission.id);
  assert.equal(after.lease.owner, "w2");
  assert.notEqual(after.lease.token, "old-token", "takeover must fence the old runner");
  assert.throws(() => engine.heartbeat(mission.id, "w2", 120000, "old-token"), /lease/);
});

// ---- b. flush-before-spend ------------------------------------------------
test("flush-before-spend: request+dispatch durable before provider call", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  const claimed = engine.claimMission(mission.id, "w1");
  const events = [];
  flushRecorder(store, events, mission.id);
  const r = await runMission(engine, claimed, { workerId: "w1", env, fetchImpl: geminiOk(events) });
  assert.equal(r.ok, true);
  const fetchAt = events.findIndex((e) => e.type === "fetch");
  assert.ok(fetchAt > 0);
  const flushed = events.slice(0, fetchAt).filter((e) => e.type === "flush");
  assert.ok(flushed.some((e) => e.requestCount === 1 && e.quota.includes("1:dispatched")),
    `no durable record+dispatch before fetch: ${JSON.stringify(events)}`);
});

test("flush-before-spend: flush failure means no provider call", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  const claimed = engine.claimMission(mission.id, "w1");
  store.flush = async () => {
    if (store.all("quotaLedger", (q) => q.status === "dispatched").length)
      throw new Error("disk on fire");
  };
  let fetches = 0;
  const r = await runMission(engine, claimed, { workerId: "w1", env,
    fetchImpl: async () => { fetches++; throw new Error("must not be called"); } });
  assert.equal(r.ok, false); assert.equal(r.reason, "storage_wait");
  assert.equal(fetches, 0);
  assert.equal(store.get("missions", mission.id).status, "running", "resumable, not blocked");
});

test("flush-before-spend: antigravity interaction id flushed after create", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "build", objective: "build a page", modelId: "antigravity" });
  const claimed = engine.claimMission(mission.id, "w1");
  const events = [];
  flushRecorder(store, events, mission.id);
  const fetchImpl = async (url) => {
    events.push({ type: "fetch", url: String(url) });
    const obj = { id: "int-9", environment_id: "env-9", status: "running", steps: [] };
    return { ok: true, status: 200, headers: { get: () => "application/json" },
      json: async () => obj, text: async () => JSON.stringify(obj) };
  };
  const r = await runMission(engine, claimed, { workerId: "w1", env, fetchImpl, pollWindowMs: 0, pollIntervalMs: 1 });
  assert.equal(r.reason, "antigravity_running");
  const createAt = events.findIndex((e) => e.type === "fetch");
  assert.ok(events.slice(createAt + 1).some((e) => e.type === "flush" && e.interactionId === "int-9"),
    `interaction id not flushed after create: ${JSON.stringify(events)}`);
});

test("flush-before-spend: fallback record+dispatch flushed before fallback call", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "architect", title: "Spec", objective: "design", modelId: "helium" });
  const claimed = engine.claimMission(mission.id, "w1");
  const events = [];
  flushRecorder(store, events, mission.id);
  let calls = 0;
  const fetchImpl = async (url, opts = {}) => {
    calls++; events.push({ type: "fetch", n: calls });
    const jsonRes = (status, obj) => ({ ok: status < 300, status, headers: { get: () => "application/json" },
      json: async () => obj, text: async () => JSON.stringify(obj) });
    if (calls === 1) return jsonRes(503, { error: { message: "This model is experiencing high demand" } });
    const prompt = JSON.parse(opts.body).contents?.[0]?.parts?.[0]?.text || "";
    const skills = [...prompt.matchAll(/\{"skill":"([^"]+)","how"/g)].map((m) => m[1]);
    const text = JSON.stringify({ ...evidence, skills_applied: skills.map((s) => ({ skill: s, how: `applied ${s}` })) });
    return jsonRes(200, { candidates: [{ content: { parts: [{ text }] } }] });
  };
  const r = await runMission(engine, claimed, { workerId: "w1", env, fetchImpl, sleepImpl: async () => {} });
  assert.equal(r.ok, true); assert.equal(calls, 2);
  const secondFetch = events.findIndex((e) => e.type === "fetch" && e.n === 2);
  assert.ok(events.slice(0, secondFetch).some((e) => e.type === "flush" && e.requestCount === 2 && e.quota.includes("2:dispatched")),
    `fallback not durable before its call: ${JSON.stringify(events)}`);
});

// ---- c. idempotency -------------------------------------------------------
test("idempotency: confirmIdempotency flush+refresh+verify, loser does not execute", async () => {
  const { store } = fresh();
  const claim = claimIdempotency(store, { key: "k1", scope: "push", payload: { a: 1 } });
  // Concurrent instance inserted the same key earlier; merge kept both.
  const earlier = store.insert("idempotencyKeys", { key: "k1", scope: "push",
    payloadHash: claim.record.payloadHash, status: "pending", result: null });
  earlier.createdAt = new Date(Date.now() - 5000).toISOString();
  const order = [];
  store.flush = async () => order.push("flush");
  store.refresh = async () => order.push("refresh");
  await assert.rejects(confirmIdempotency(store, claim), /already in flight/);
  assert.deepEqual(order, ["flush", "refresh"]);
});

test("idempotency: confirmIdempotency replays a finished survivor", async () => {
  const { store } = fresh();
  const claim = claimIdempotency(store, { key: "k2", scope: "push", payload: { a: 1 } });
  const earlier = store.insert("idempotencyKeys", { key: "k2", scope: "push",
    payloadHash: claim.record.payloadHash, status: "done", result: { ok: 1 } });
  earlier.createdAt = new Date(Date.now() - 5000).toISOString();
  const r = await confirmIdempotency(store, claim);
  assert.equal(r.claimed, false); assert.equal(r.replay, true);
  assert.deepEqual(r.result, { ok: 1 });
});

test("idempotency: confirmMissionDedupe supersedes the losing duplicate", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "T", objective: "build", idempotencyKey: "dup-1" });
  const earlier = store.insert("missions", { factory: "code", title: "T", objective: "build",
    status: "queued", idempotencyKey: "dup-1", idempotencyExplicit: true, lease: null });
  earlier.createdAt = new Date(Date.now() - 5000).toISOString();
  const order = [];
  store.flush = async () => order.push("flush");
  store.refresh = async () => order.push("refresh");
  const r = await engine.confirmMissionDedupe(mission.id);
  assert.deepEqual(order, ["flush", "refresh"]);
  assert.equal(r.confirmed, false); assert.equal(r.deduplicated, true);
  assert.equal(r.mission.id, earlier.id, "earliest survives");
  assert.equal(store.get("missions", mission.id).status, "superseded");
});

test("merge: duplicate active missions dedupe to earliest survivor", () => {
  const base = emptyState(), local = emptyState(), remote = emptyState();
  remote.missions = [{ id: "m-early", status: "queued", idempotencyKey: "k", createdAt: "2026-01-01T00:00:00Z", lease: null }];
  local.missions = [{ id: "m-late", status: "running", idempotencyKey: "k", createdAt: "2026-01-01T00:00:05Z",
    lease: { owner: "w2", token: "t2", expiresAt: Date.now() + 60000 } }];
  const out = mergeStates(base, local, remote);
  assert.equal(out.missions.find((m) => m.id === "m-early").status, "queued");
  const late = out.missions.find((m) => m.id === "m-late");
  assert.equal(late.status, "superseded"); assert.equal(late.lease, null);
  assert.equal(late.supersededBy, "m-early");
});

test("merge: explicit-key duplicate superseded; personal resubmit kept", () => {
  const base = emptyState(), local = emptyState(), remote = emptyState();
  remote.missions = [
    { id: "done-1", status: "done", idempotencyKey: "exp", idempotencyExplicit: true, createdAt: "2026-01-01T00:00:00Z" },
    { id: "done-2", status: "done", idempotencyKey: "personal", createdAt: "2026-01-01T00:00:00Z" }];
  local.missions = [
    { id: "dup-queued", status: "queued", idempotencyKey: "exp", idempotencyExplicit: true, createdAt: "2026-01-01T00:00:05Z" },
    { id: "fresh-queued", status: "queued", idempotencyKey: "personal", createdAt: "2026-01-01T00:00:05Z" }];
  const out = mergeStates(base, local, remote);
  assert.equal(out.missions.find((m) => m.id === "dup-queued").status, "superseded");
  assert.equal(out.missions.find((m) => m.id === "fresh-queued").status, "queued",
    "derived personal key: resubmit after done is legitimate");
});

// ---- d. stale runner ------------------------------------------------------
test("stale runner: cannot block, checkpoint, record, dispatch or spend", () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  engine.claimMission(mission.id, "w1");
  const entry = store.insert("quotaLedger", { missionId: mission.id, lane: "workhorse", units: 1,
    day: "2026-01-01", status: "reserved", requestNumber: 1, idempotencyKey: `quota:${mission.id}:req1` });
  const stale = { workerId: "w2", token: "stale-token" };
  assert.equal(engine.blockMission(mission.id, "stale block", stale).status, "running");
  assert.equal(engine.checkpoint(mission.id, "context-packed", {}, stale), null);
  assert.equal(engine.recordRequest(mission.id, { requestNumber: 1, ...stale }), null);
  assert.equal(engine.dispatchQuota(mission, { ...stale, requestNumber: 1 }), null);
  assert.equal(engine.spendQuota(mission, "confirmed", { ...stale, requestNumber: 1 }), null);
  const after = store.get("missions", mission.id);
  assert.equal(after.status, "running"); assert.equal(after.blockedReason, null);
  assert.equal(after.requestCount, 0); assert.equal(after.checkpoint, null);
  assert.equal(store.get("quotaLedger", entry.id).status, "reserved");
});

test("quota: dispatch/spend move only the matching reservation", () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  const claimed = engine.claimMission(mission.id, "w1");
  const fence = { workerId: "w1", token: claimed.lease.token };
  const e1 = store.insert("quotaLedger", { missionId: mission.id, lane: "workhorse", units: 1,
    day: "2026-01-01", status: "reserved", requestNumber: 1, idempotencyKey: `quota:${mission.id}:req1` });
  const e2 = store.insert("quotaLedger", { missionId: mission.id, lane: "workhorse", units: 1,
    day: "2026-01-01", status: "reserved", requestNumber: 2, idempotencyKey: `quota:${mission.id}:req2` });
  assert.equal(engine.dispatchQuota(mission, { ...fence, requestNumber: 2 }).id, e2.id);
  assert.equal(store.get("quotaLedger", e1.id).status, "reserved", "first reserved row untouched");
  assert.equal(engine.spendQuota(mission, "confirmed", { ...fence, requestNumber: 2 }).id, e2.id);
  assert.equal(store.get("quotaLedger", e2.id).status, "spent");
  assert.equal(store.get("quotaLedger", e1.id).status, "reserved");
});

test("stale runner: missing-key block does not fire before confirmClaim", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "C", objective: "build" });
  const claimed = engine.claimMission(mission.id, "w1");
  const staleSnapshot = { ...claimed, lease: { owner: "w2", token: "stale-token", expiresAt: Date.now() + 60000 } };
  const r = await runMission(engine, staleSnapshot, { workerId: "w2", env: {} });
  assert.equal(r.ok, false); assert.equal(r.reason, "claim_lost");
  const after = store.get("missions", mission.id);
  assert.equal(after.status, "running", "new owner's mission not blocked by stale runner");
  assert.equal(after.blockedReason, null);
});

// ---- e. T0 failure regressions -------------------------------------------
test("idempotency: keyless claim confirms on a healthy local store (no storage_wait)", async () => {
  const { store } = fresh();
  const claim = claimIdempotency(store, { key: null, scope: "run-next", payload: {} });
  assert.equal(claim.record, null);
  const r = await confirmIdempotency(store, claim);
  assert.equal(r.claimed, true); assert.equal(r.record, null);
  // Flush failure on a real claim is storage_wait, not a raw throw.
  const keyed = claimIdempotency(store, { key: "k-flush", scope: "push", payload: {} });
  store.flush = async () => { throw new Error("fake flush failure"); };
  await assert.rejects(confirmIdempotency(store, keyed),
    (e) => e.code === "storage_wait" && e.statusCode === 503);
});

test("idempotency: confirmMissionDedupe flush failure pauses (null), never throws", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "T", objective: "build" });
  store.flush = async () => { throw new Error("fake flush failure"); };
  assert.equal(await engine.confirmMissionDedupe(mission.id), null);
});

test("quota: re-dispatch of a reused dispatched entry is idempotent; spend finds sole dispatched row", () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  const claimed = engine.claimMission(mission.id, "w1");
  const fence = { workerId: "w1", token: claimed.lease.token };
  const e1 = store.insert("quotaLedger", { missionId: mission.id, lane: "workhorse", units: 1,
    day: "2026-01-01", status: "dispatched", requestNumber: 1, idempotencyKey: `quota:${mission.id}:req1` });
  // Crash-resume/fallback reuses the dispatched row: dispatch must not
  // report claim_lost to the legitimate lease owner.
  assert.equal(engine.dispatchQuota(mission, { ...fence, requestNumber: 1, entryId: e1.id }).id, e1.id);
  // Caller names request 3 (requestCount) but the dispatched row is req1
  // (pre-ledger requests): spend that sole dispatched row, honestly.
  assert.equal(engine.spendQuota(mission, "failed", { ...fence, requestNumber: 3 }).id, e1.id);
  assert.equal(store.get("quotaLedger", e1.id).status, "spent");
  // Stale runner still gets nothing.
  const e2 = store.insert("quotaLedger", { missionId: mission.id, lane: "workhorse", units: 1,
    day: "2026-01-01", status: "dispatched", requestNumber: 2, idempotencyKey: `quota:${mission.id}:req2` });
  assert.equal(engine.dispatchQuota(mission, { workerId: "w2", token: "stale", entryId: e2.id }), null);
  assert.equal(engine.spendQuota(mission, "failed", { workerId: "w2", token: "stale", requestNumber: 9 }), null);
  assert.equal(store.get("quotaLedger", e2.id).status, "dispatched");
});
