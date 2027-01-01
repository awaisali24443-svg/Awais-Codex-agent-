import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../modules/storage/backend.js";
import { claimIdempotency, confirmIdempotency, withIdempotencyHeartbeat, IDEMPOTENCY_PENDING_STALE_MS as STALE } from "../modules/reliability/backend.js";

const src = readFileSync(new URL("../public/app-js/missions.js", import.meta.url), "utf8");
const leaseExpired = new Function(src.slice(src.indexOf("const leaseExpired"), src.indexOf(";\n", src.indexOf("const leaseExpired")) + 1) + "; return leaseExpired;")();
const past = Date.now() - 1000;
const base = { status: "running", lease: { expiresAt: past, heartbeatAt: past } };

test("stale suppressed during approval and future resume, real stale still true", () => {
  assert.equal(leaseExpired({ ...base, orchestration: { state: "awaiting_approval" } }), false);
  assert.equal(leaseExpired({ ...base, orchestration: { state: "running", nextResumeAt: new Date(Date.now() + 60000).toISOString() } }), false);
  assert.equal(leaseExpired({ ...base, orchestration: { state: "running" } }), true);
  // heartbeat 100s old with valid lease: not stale (180s threshold)
  assert.equal(leaseExpired({ status: "running", lease: { expiresAt: Date.now() + 600000, heartbeatAt: Date.now() - 100000 } }), false);
  assert.equal(leaseExpired({ status: "running", lease: { expiresAt: Date.now() + 600000, heartbeatAt: Date.now() - 200000 } }), true);
});

test("immediate first heartbeat renews near-stale claim even if fn is instant", async () => {
  const store = new Store(null);
  const a = claimIdempotency(store, { key: "k3", scope: "run", payload: {} });
  await confirmIdempotency(store, a);
  const r = store.data.idempotencyKeys.find((x) => x.id === a.record.id);
  r.confirmedAt = new Date(Date.now() - (STALE - 40)).toISOString();
  r.createdAt = r.confirmedAt;
  const out = await withIdempotencyHeartbeat(store, a, async () => "done", { intervalMs: 60000 });
  assert.equal(out, "done");
  assert.ok(Date.parse(r.confirmedAt) > Date.now() - 1000, "renewed by immediate beat, not interval");
});
