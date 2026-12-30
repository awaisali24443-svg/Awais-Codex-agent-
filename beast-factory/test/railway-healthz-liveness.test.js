// Railway deploy deadlock: cold process + unreachable Postgres + no
// verified fallback snapshot made /healthz 503, so the platform never
// promoted the new deploy. Liveness must always answer 200 with
// degraded disclosed; readiness/state stay honest 503 until servable.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PostgresStore } from "../modules/storage/backend.js";
import { createApp } from "../src/server.js";

const SUPA = "postgresql://postgres.abc:s3cret-pw@aws-0.pooler.supabase.com:6543/postgres";
const noSnapshot = () => join(mkdtempSync(join(tmpdir(), "wais-healthz-")), "fallback.json");

function fakePg() {
  const db = { row: null, queries: 0, down: true, hangMs: 0 };
  const poolFactory = async () => ({
    on() {}, async end() {},
    async query(sql, params = []) {
      db.queries++;
      if (db.hangMs) await new Promise((r) => setTimeout(r, db.hangMs));
      if (db.down) throw new Error("timeout exceeded when trying to connect");
      if (sql.startsWith("CREATE TABLE")) return { rows: [] };
      if (sql.startsWith("INSERT INTO beast_store")) {
        if (!db.row) db.row = { value: JSON.parse(params[1]), version: 1 };
        return { rows: [] };
      }
      if (sql.startsWith("SELECT value, version"))
        return { rows: db.row ? [{ value: db.row.value, version: db.row.version }] : [] };
      if (sql.startsWith("SELECT version"))
        return { rows: db.row ? [{ version: db.row.version }] : [] };
      if (sql.startsWith("UPDATE beast_store")) {
        if (!db.row || db.row.version !== params[2]) return { rows: [] };
        db.row = { value: JSON.parse(params[0]), version: db.row.version + 1 };
        return { rows: [{ version: db.row.version }] };
      }
      throw new Error("unexpected query " + sql);
    },
  });
  return { db, poolFactory };
}

function invoke(app, url, { method = "GET", body = null, headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter(); req.url = url; req.method = method; req.headers = headers;
    const chunks = [];
    const res = { status: null, writableEnded: false,
      writeHead(code) { this.status = code; },
      write(c) { chunks.push(String(c)); },
      end(c) { if (c) chunks.push(String(c)); this.writableEnded = true; resolve({ status: this.status, body: chunks.join("") }); } };
    app.handler(req, res);
    setImmediate(() => { if (body) req.emit("data", Buffer.from(JSON.stringify(body))); req.emit("end"); });
  });
}
const settle = () => new Promise((r) => setTimeout(r, 30));

test("cold unreachable no snapshot: healthz 200 degraded, readyz/state honest 503, no hammering", async () => {
  const { db, poolFactory } = fakePg();
  const store = new PostgresStore(SUPA, { pgPoolFactory: poolFactory, fallbackPath: noSnapshot() });
  const app = createApp({ store, env: { BEAST_MOCK: "1", BEAST_ACCESS_KEY: "k" } });
  await settle(); // background startup probe fails, sets backoff

  const health = await invoke(app, "/healthz");
  assert.equal(health.status, 200, "liveness must pass Railway healthcheck");
  const h = JSON.parse(health.body);
  assert.equal(h.ok, true); assert.equal(h.ready, false); assert.equal(h.degraded, true);
  assert.equal(h.storage, "postgres-unavailable");
  assert.ok(h.nextProbeAt); assert.match(h.error, /no verified fallback snapshot/);
  assert.ok(!health.body.includes("s3cret-pw"));

  const ready = await invoke(app, "/readyz");
  assert.equal(ready.status, 503);
  assert.equal(JSON.parse(ready.body).ready, false);

  const state = await invoke(app, "/api/state?light=1", { headers: { "x-access-key": "k" } });
  assert.equal(state.status, 503, "never fake empty state");
  const s = JSON.parse(state.body);
  assert.equal(s.code, "storage_unavailable"); assert.equal(s.ready, false); assert.equal(s.degraded, true);

  // Shell + login still work while storage is not ready.
  assert.equal((await invoke(app, "/")).status, 200);
  assert.equal((await invoke(app, "/api/auth/status")).status, 200);

  const q0 = db.queries;
  await invoke(app, "/healthz"); await invoke(app, "/readyz");
  await invoke(app, "/api/state?light=1", { headers: { "x-access-key": "k" } });
  assert.equal(db.queries, q0, "probe backoff: health/state polls do not hammer Postgres");
  app.stopSupervisor(); await store.close();
});

test("hanging Postgres: healthz answers within grace, startup/readiness bounded", async () => {
  const { db, poolFactory } = fakePg();
  db.hangMs = 5000;
  const store = new PostgresStore(SUPA, { pgPoolFactory: poolFactory, fallbackPath: noSnapshot() });
  const app = createApp({ store, env: { BEAST_MOCK: "1", BEAST_ACCESS_KEY: "k",
    BEAST_HEALTH_PROBE_WAIT_MS: "50", BEAST_READINESS_PROBE_WAIT_MS: "80" } });
  const t0 = Date.now();
  const health = await invoke(app, "/healthz");
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.body).ready, false);
  assert.ok(Date.now() - t0 < 1500, `healthz must not block on DB connect (took ${Date.now() - t0}ms)`);
  const t1 = Date.now();
  const ready = await invoke(app, "/readyz");
  assert.equal(ready.status, 503);
  assert.ok(Date.now() - t1 < 1500, "readiness wait is bounded");
  app.stopSupervisor(); await store.close();
});

test("recovery: readyz/state/health clear degraded once Postgres returns", async () => {
  const { db, poolFactory } = fakePg();
  const store = new PostgresStore(SUPA, { pgPoolFactory: poolFactory, fallbackPath: noSnapshot() });
  const app = createApp({ store, env: { BEAST_MOCK: "1", BEAST_ACCESS_KEY: "k" } });
  await settle();
  assert.equal((await invoke(app, "/readyz")).status, 503);
  db.down = false;
  // Probe backoff would delay health-only recovery; a data-plane
  // refresh after backoff is simulated by expiring the probe window
  // through supervisor tick storage_wait + direct store load path:
  await store.ready(); // DB back: loads + seeds
  const ready = await invoke(app, "/readyz");
  assert.equal(ready.status, 200);
  const r = JSON.parse(ready.body);
  assert.equal(r.ready, true); assert.equal(r.degraded, false); assert.equal(r.storage, "postgres");
  const state = await invoke(app, "/api/state?light=1", { headers: { "x-access-key": "k" } });
  assert.equal(state.status, 200);
  const s = JSON.parse(state.body);
  assert.equal(s.server.storage, "postgres");
  assert.equal(s.server.storageReady, true); assert.equal(s.server.storageDegraded, false);
  const health = await invoke(app, "/healthz");
  assert.deepEqual(JSON.parse(health.body),
    { ok: true, service: "beast-factory", skillRegistryLoaded: 25 }, "healthy liveness stays minimal");
  app.stopSupervisor(); await store.close();
});

test("degraded fallback snapshot: readyz 200 ready+degraded, healthz 200", async () => {
  const { db, poolFactory } = fakePg();
  db.down = false;
  const store = new PostgresStore(SUPA, { pgPoolFactory: poolFactory, fallbackPath: noSnapshot() });
  await store.ready(); await store.flush();
  db.down = true;
  store.insert("missions", { factory: "code", title: "outage edit", status: "queued" });
  await store.flush();
  assert.equal(store.degraded, true);
  const app = createApp({ store, env: { BEAST_MOCK: "1", BEAST_ACCESS_KEY: "k" } });
  const health = await invoke(app, "/healthz");
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.body).degraded, true);
  const ready = await invoke(app, "/readyz");
  assert.equal(ready.status, 200, "fallback state is servable, disclosed degraded");
  const r = JSON.parse(ready.body);
  assert.equal(r.ready, true); assert.equal(r.degraded, true);
  assert.equal(r.storage, "postgres-degraded-fallback");
  app.stopSupervisor(); await store.close();
});
