import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { archiveStaleRoots } from "../modules/supervisor/backend.js";

// Deterministic: injected `now`, no real timers/sleeps. A hung window
// (lease heartbeat long stale) must finalize/archive immediately when
// evaluated, not after a wall-clock wait (Browser Gate run 101 timed
// out at 15000ms waiting on real time).
test("supervisor hung window stale activity finalized", () => {
  const store = new Store(null), engine = new Engine(store), now = Date.now();
  const { mission: hung } = engine.createMission({ factory: "main-office", title: "hung", objective: "build" });
  const at = new Date(now - 3600000).toISOString();
  store.update("missions", hung.id, { status: "running", statusAt: at,
    lease: { owner: "main-office:orchestrator:hung", token: "t", claimedAt: now - 3600000, heartbeatAt: now - 3600000, expiresAt: now - 1000 } });
  Object.assign(store.get("missions", hung.id), { createdAt: at, updatedAt: at });
  const { mission: fresh } = engine.createMission({ factory: "main-office", title: "fresh", objective: "build fresh" });
  const archived = archiveStaleRoots(store, { now });
  assert.deepEqual(archived, [hung.id]);
  assert.equal(store.get("missions", hung.id).status, "superseded");
  assert.ok(store.get("missions", hung.id).archivedAt);
  assert.equal(store.get("missions", fresh.id).status, "queued");
});
