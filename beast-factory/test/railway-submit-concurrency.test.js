import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { archiveStaleRoots } from "../modules/supervisor/backend.js";
import { createApp } from "../src/server.js";

const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const H = { "x-access-key": "k", "content-type": "application/json" };

test("supervisor beforeSubmit: newest lease-expired root archived, fresh planning kept", () => {
  const store = new Store(null), engine = new Engine(store), now = Date.now();
  const { mission: old } = engine.createMission({ factory: "main-office", title: "old", objective: "build" });
  const at = new Date(now - 120000).toISOString();
  store.update("missions", old.id, { status: "running", statusAt: at,
    lease: { owner: "old", token: "t", claimedAt: now - 120000, heartbeatAt: now - 120000, expiresAt: now - 1000 } });
  Object.assign(store.get("missions", old.id), { createdAt: at, updatedAt: at });
  assert.deepEqual(archiveStaleRoots(store, { now, beforeSubmit: true }), [old.id]);
  assert.equal(store.get("missions", old.id).status, "superseded");
  assert.ok(store.get("missions", old.id).archivedAt);

  const { mission: fresh } = engine.createMission({ factory: "main-office", title: "fresh", objective: "build" });
  store.update("missions", fresh.id, { submission: { state: "planning", at: new Date(now).toISOString(), attempt: 1, maxAttempts: 2 } });
  assert.deepEqual(archiveStaleRoots(store, { now, beforeSubmit: true }), []);
  assert.equal(store.get("missions", fresh.id).status, "queued");
});

test("submit: max concurrency full of old work still accepts fresh queued and archives stale", async () => {
  const store = new Store(null), engine = new Engine(store), now = Date.now();
  const { mission: old } = engine.createMission({ factory: "main-office", title: "old stuck", objective: "build" });
  const at = new Date(now - 3600000).toISOString();
  store.update("missions", old.id, { status: "running", statusAt: at,
    lease: { owner: "old", token: "t", claimedAt: now - 3600000, heartbeatAt: now - 3600000, expiresAt: now - 1000 } });
  Object.assign(store.get("missions", old.id), { createdAt: at, updatedAt: at });

  const slowFetch = async () => {
    await new Promise((r) => setTimeout(r, 500));
    return { ok: true, status: 200, json: async () => ({ updates: [] }) };
  };
  const app = createApp({ store, fetchImpl: slowFetch, env: {
    BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", BEAST_ASYNC_SUBMIT: "1",
    BEAST_RATE_LIMIT_MAX_CONCURRENT: "1", WHATSAPP_AGENT_API_KEY: "agent-key-fake-123456" } });
  await new Promise((r) => app.server.listen(0, r));
  try {
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const occupying = fetch(`${base}/api/whatsapp/agent/poll`, { method: "POST", headers: H,
      body: JSON.stringify({ timeoutSec: 0 }) });
    await new Promise((r) => setTimeout(r, 80)); // max-1 slot occupied
    const res = await fetch(`${base}/api/missions`, { method: "POST", headers: H,
      body: JSON.stringify({ factory: "main-office", title: "Fresh chai", objective: "Build chai dhaba landing page",
        idempotencyKey: "fresh-after-stale-1" }) });
    assert.equal(res.status, 202, "fresh accepted queued, not 429 rejected");
    const body = await res.json();
    assert.equal(body.accepted, true);
    assert.ok(store.get("missions", body.mission.id), "fresh mission saved");
    assert.equal(store.get("missions", old.id).status, "superseded", "stale root archived before submit");
    assert.ok(store.get("missions", old.id).archivedAt);
    await occupying;
  } finally { app.stopSupervisor(); app.server.close(); }
});

test("UI auto-resume identifies mission so stale work can be excluded from cap", () => {
  assert.match(appJs, /x-wais-mission-id.*stuckRoot\.id/);
});
