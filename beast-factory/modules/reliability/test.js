// Stale-claim idempotency races (bugfix4-07): a delayed confirm past
// IDEMPOTENCY_PENDING_STALE_MS must never execute a side effect that a
// reclaiming instance already ran (or is running). Run explicitly:
//   node --test modules/reliability/test.js
// (not yet in package.json's test glob — outside this fix's scope).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../storage/backend.js";
import {
  claimIdempotency, confirmIdempotency, heartbeatIdempotency,
  completeIdempotency, failIdempotency, IDEMPOTENCY_PENDING_STALE_MS,
} from "./backend.js";

const STALE = IDEMPOTENCY_PENDING_STALE_MS;
const fresh = () => new Store(null);
const row = (store, id) => store.data.idempotencyKeys.find((r) => r.id === id);
const backdate = (store, id, msAgo) => {
  const r = row(store, id);
  r.createdAt = new Date(Date.now() - msAgo).toISOString();
  delete r.confirmedAt;
  return r;
};

test("stale claim: delayed confirm replays reclaimer's result, side effect runs once", async () => {
  const store = fresh();
  let executions = 0;
  const a = claimIdempotency(store, { key: "k", scope: "push", payload: { x: 1 } });
  backdate(store, a.record.id, STALE + 1000); // A paused before confirming
  const b = claimIdempotency(store, { key: "k", scope: "push", payload: { x: 1 } }); // B reclaims
  assert.equal(b.claimed, true);
  assert.notEqual(b.claimToken, a.claimToken);
  assert.equal((await confirmIdempotency(store, b)).claimed, true);
  executions++; // B executes
  completeIdempotency(store, b.record, { ok: "B" });
  // A finally confirms: must replay B, not execute again.
  const late = await confirmIdempotency(store, a);
  assert.equal(late.claimed, false);
  assert.equal(late.replay, true);
  assert.deepEqual(late.result, { ok: "B" });
  assert.equal(executions, 1);
});

test("stale claim: delayed confirm 409s in-flight while reclaimer is still running", async () => {
  const store = fresh();
  const a = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  backdate(store, a.record.id, STALE + 1000);
  const b = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  assert.equal((await confirmIdempotency(store, b)).claimed, true);
  await assert.rejects(confirmIdempotency(store, a),
    (e) => e.code === "idempotency_in_flight" && e.statusCode === 409);
});

test("stale claim: no reclaimer -> claim_stale, retry with same key re-claims and runs once", async () => {
  const store = fresh();
  let executions = 0;
  const a = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  backdate(store, a.record.id, STALE + 1000);
  await assert.rejects(confirmIdempotency(store, a),
    (e) => e.code === "idempotency_claim_stale" && e.statusCode === 409);
  assert.equal(executions, 0, "expired claim must not execute");
  const retry = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  assert.equal(retry.claimed, true);
  assert.equal((await confirmIdempotency(store, retry)).claimed, true);
  executions++;
  completeIdempotency(store, retry.record, { ok: true });
  const replay = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  assert.equal(replay.replay, true);
  assert.equal(executions, 1);
});

test("stale claim: reclaimer failed -> stale owner still cannot execute on expired claim", async () => {
  const store = fresh();
  const a = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  backdate(store, a.record.id, STALE + 1000);
  const b = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  await confirmIdempotency(store, b);
  failIdempotency(store, b.record, new Error("boom"));
  await assert.rejects(confirmIdempotency(store, a), (e) => e.code === "idempotency_claim_stale");
  // Fresh retry is legitimate: the only execution failed.
  const retry = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  assert.equal((await confirmIdempotency(store, retry)).claimed, true);
});

test("confirm renews the claim: stale window runs from execution start, heartbeat extends it", async () => {
  const store = fresh();
  const t0 = Date.now();
  const a = claimIdempotency(store, { key: "k", scope: "run", payload: {} });
  backdate(store, a.record.id, STALE - 10_000); // claimed 170s ago, confirms just in time
  assert.equal((await confirmIdempotency(store, a, { now: t0 })).claimed, true);
  // 170s into execution the claim is still live (renewed at confirm),
  // even though createdAt is now 340s old.
  assert.throws(() => claimIdempotency(store, { key: "k", scope: "run", payload: {}, now: t0 + STALE - 10_000 }),
    (e) => e.code === "idempotency_in_flight");
  // Heartbeat before the renewed window lapses extends ownership again.
  const beat = await heartbeatIdempotency(store, a, { now: t0 + STALE - 10_000 });
  assert.equal(beat.claimed, true);
  assert.throws(() => claimIdempotency(store, { key: "k", scope: "run", payload: {}, now: t0 + 2 * STALE - 20_000 }),
    (e) => e.code === "idempotency_in_flight");
});

test("heartbeat after losing ownership replays the reclaimer instead of renewing", async () => {
  const store = fresh();
  const a = claimIdempotency(store, { key: "k", scope: "run", payload: {} });
  assert.equal((await confirmIdempotency(store, a)).claimed, true);
  backdate(store, a.record.id, STALE + 1000); // A hung past the window mid-execution
  const b = claimIdempotency(store, { key: "k", scope: "run", payload: {} });
  assert.equal((await confirmIdempotency(store, b)).claimed, true);
  completeIdempotency(store, b.record, { ok: "B" });
  const beat = await heartbeatIdempotency(store, a);
  assert.equal(beat.replay, true);
  assert.deepEqual(beat.result, { ok: "B" });
});

test("stale owner cannot complete over reclaimer's done result or reopen the key by failing", async () => {
  const store = fresh();
  const a = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  backdate(store, a.record.id, STALE + 1000);
  const b = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  await confirmIdempotency(store, b);
  completeIdempotency(store, b.record, { ok: "B" });
  // A ignores the confirm gate and finishes late: its result is refused
  // (earliest-done replay must stay B's), and its row is superseded.
  assert.equal(completeIdempotency(store, a.record, { ok: "A" }), null);
  assert.equal(row(store, a.record.id).status, "failed");
  const replay = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  assert.deepEqual(replay.result, { ok: "B" });
  // Failing the reclaimer's record with A's snapshot/token is fenced off.
  failIdempotency(store, { ...b.record, claimToken: a.claimToken }, new Error("late fail"));
  assert.equal(row(store, b.record.id).status, "done");
  assert.deepEqual(claimIdempotency(store, { key: "k", scope: "push", payload: {} }).result, { ok: "B" });
});

test("merge collapse keeping our id but reclaimer's token/status is not ownership", async () => {
  const store = fresh();
  const a = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  // Storage merge dedupes scope+key keeping the first row's id while
  // copying the higher-ranked reclaimer's fields over it.
  Object.assign(row(store, a.record.id), {
    status: "done", result: { ok: "B" }, claimToken: "reclaimer-token",
    completedAt: new Date().toISOString(),
  });
  assert.equal(a.record.claimToken, a.claimToken, "caller snapshot is merge-proof");
  const late = await confirmIdempotency(store, a);
  assert.equal(late.claimed, false);
  assert.equal(late.replay, true);
  assert.deepEqual(late.result, { ok: "B" });
  completeIdempotency(store, a.record, { ok: "A" });
  failIdempotency(store, a.record, new Error("late"));
  assert.equal(row(store, a.record.id).status, "done");
  assert.deepEqual(row(store, a.record.id).result, { ok: "B" });
});

test("double confirm after completion replays instead of re-executing", async () => {
  const store = fresh();
  const a = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  assert.equal((await confirmIdempotency(store, a)).claimed, true);
  completeIdempotency(store, a.record, { ok: 1 });
  const again = await confirmIdempotency(store, a);
  assert.equal(again.claimed, false);
  assert.equal(again.replay, true);
  assert.deepEqual(again.result, { ok: 1 });
});

test("corrupt createdAt fails closed: no duplicate claim inserted, confirm blocked", async () => {
  const store = fresh();
  const a = claimIdempotency(store, { key: "k", scope: "push", payload: { x: 1 } });
  row(store, a.record.id).createdAt = "not-a-date";
  const before = store.data.idempotencyKeys.length;
  assert.throws(() => claimIdempotency(store, { key: "k", scope: "push", payload: { x: 1 } }),
    (e) => e.code === "idempotency_in_flight");
  assert.throws(() => claimIdempotency(store, { key: "k", scope: "push", payload: { x: 2 } }),
    (e) => e.code === "idempotency_payload_mismatch");
  assert.equal(store.data.idempotencyKeys.length, before, "no duplicate claim beside corrupt record");
  // A fresh claim beside a corrupt competitor cannot confirm either.
  const store2 = fresh();
  const mine = claimIdempotency(store2, { key: "k", scope: "push", payload: {} });
  const corrupt = store2.insert("idempotencyKeys", { key: "k", scope: "push",
    payloadHash: mine.record.payloadHash, status: "pending", result: null, claimToken: "other" });
  corrupt.createdAt = "garbage";
  await assert.rejects(confirmIdempotency(store2, mine), (e) => e.code === "idempotency_in_flight");
});

test("stale pending beside live done replays done instead of inserting a re-execution claim", () => {
  const store = fresh();
  const a = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  completeIdempotency(store, a.record, { ok: "A" });
  backdate(store, a.record.id, STALE + 120_000);
  row(store, a.record.id).completedAt = new Date(Date.now() - STALE - 110_000).toISOString();
  // A later-created pending record that has since gone stale (the old
  // latest-record-only selection reclaimed past the done record).
  const stale = store.insert("idempotencyKeys", { key: "k", scope: "push",
    payloadHash: a.record.payloadHash, status: "pending", result: null, claimToken: "stale" });
  stale.createdAt = new Date(Date.now() - STALE - 1000).toISOString();
  const before = store.data.idempotencyKeys.length;
  const r = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  assert.equal(r.replay, true);
  assert.deepEqual(r.result, { ok: "A" });
  assert.equal(store.data.idempotencyKeys.length, before);
});

test("two fresh cross-instance claims: earliest survivor executes, loser 409s", async () => {
  const store = fresh();
  const a = claimIdempotency(store, { key: "k", scope: "push", payload: {} });
  // Concurrent instance's claim lands with an earlier createdAt.
  const earlier = store.insert("idempotencyKeys", { key: "k", scope: "push",
    payloadHash: a.record.payloadHash, status: "pending", result: null, claimToken: "earlier-token" });
  earlier.createdAt = new Date(Date.now() - 5000).toISOString();
  await assert.rejects(confirmIdempotency(store, a), (e) => e.code === "idempotency_in_flight");
  const winner = { claimed: true, record: { ...earlier }, claimToken: "earlier-token" };
  assert.equal((await confirmIdempotency(store, winner)).claimed, true);
});
