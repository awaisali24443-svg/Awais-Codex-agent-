// Railway Phase-0: fresh task planned, child claim waited, then Postgres
// timeouts 503'd state/reload. Transient DB failures must open a circuit
// breaker, serve disclosed fallback, pause before claim/quota spend, and
// recover/merge automatically. Fake pg only — no network/secrets.
import { test } from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PostgresStore, isTransientDbError, pgPoolConfig } from "../modules/storage/backend.js";
import { selectSupervisorCandidate } from "../modules/supervisor/backend.js";
import { createApp } from "../src/server.js";

const SUPA = "postgresql://postgres.abc:s3cret-pw@aws-0.pooler.supabase.com:6543/postgres";
const fallback = () => join(mkdtempSync(join(tmpdir(), "wais-pg-circuit-")), "fallback.json");

function fakePg() {
  const db = { row: null, queries: [], down: false, active: 0, maxActive: 0, delayMs: 0 };
  const poolFactory = async () => ({
    on() {}, async end() {},
    async query(sql, params = []) {
      db.queries.push(sql); db.active++; db.maxActive = Math.max(db.maxActive, db.active);
      try {
        if (db.delayMs) await new Promise((r) => setTimeout(r, db.delayMs));
        if (db.down) throw new Error("timeout exceeded when trying to connect");
        if (sql.startsWith("CREATE TABLE")) return { rows: [] };
        if (sql.startsWith("INSERT INTO beast_store")) {
          if (!db.row) db.row = { value: JSON.parse(params[1]), version: 1 };
          return { rows: [] };
        }
        if (sql.startsWith("SELECT value, version")) return { rows: db.row ? [{ value: db.row.value, version: db.row.version }] : [] };
        if (sql.startsWith("SELECT version")) return { rows: db.row ? [{ version: db.row.version }] : [] };
        if (sql.startsWith("UPDATE beast_store")) {
          if (!db.row || db.row.version !== params[2]) return { rows: [] };
          db.row = { value: JSON.parse(params[0]), version: db.row.version + 1 };
          return { rows: [{ version: db.row.version }] };
        }
        throw new Error("unexpected query " + sql);
      } finally { db.active--; }
    },
  });
  return { db, poolFactory };
}

test("pg pool: bounded whole-doc clients, server timeouts, keepalive", () => {
  const c = pgPoolConfig(SUPA);
  assert.equal(c.max, 2);
  assert.equal(c.connectionTimeoutMillis, 5000);
  assert.equal(c.query_timeout, 12000);
  assert.equal(c.statement_timeout, 10000);
  assert.equal(c.lock_timeout, 5000);
  assert.equal(c.keepAlive, true);
  assert.equal(isTransientDbError(new Error("Query read timeout")), true);
  assert.equal(isTransientDbError(Object.assign(new Error("too many clients"), { code: "53300" })), true);
  assert.equal(isTransientDbError(Object.assign(new Error("password authentication failed"), { code: "28P01" })), false);
});

test("transient timeout: warm store degrades, no hammering, recovery merges", async () => {
  const { db, poolFactory } = fakePg();
  let clock = 1_000_000;
  const a = new PostgresStore(SUPA, { pgPoolFactory: poolFactory, fallbackPath: fallback(), now: () => clock });
  await a.ready();
  a.insert("missions", { factory: "main-office", title: "before outage", status: "queued" });
  await a.flush();
  db.down = true;
  a.insert("missions", { factory: "code", title: "during outage", status: "queued" });
  await a.flush(); // degraded success, not throw/503
  assert.equal(a.degraded, true);
  assert.equal(a.degradedKind, "transient");
  assert.equal(a.all("missions").length, 2);
  const q0 = db.queries.length;
  await Promise.all([a.refresh(), a.refresh(), a.flush(), a.ready()]);
  assert.equal(db.queries.length, q0, "circuit open: zero probe hammering");
  db.down = false; clock += 16_000; // first transient probe due (15s)
  await a.refresh();
  assert.equal(a.degraded, false);
  assert.deepEqual(db.row.value.missions.map((m) => m.title).sort(), ["before outage", "during outage"]);
  await a.close();
});

test("refresh/persist single-flight: concurrent polls share queries, writes serialize", async () => {
  const { db, poolFactory } = fakePg();
  const a = new PostgresStore(SUPA, { pgPoolFactory: poolFactory, fallbackPath: fallback(), refreshTtlMs: 0 });
  await a.ready();
  db.queries.length = 0; db.delayMs = 25;
  await Promise.all([a.refresh(), a.refresh(), a.refresh(), a.refresh()]);
  assert.equal(db.queries.filter((q) => q.startsWith("SELECT version")).length, 1);
  db.queries.length = 0;
  for (let i = 0; i < 5; i++) a.insert("missions", { factory: "code", title: `burst ${i}`, status: "queued" });
  await Promise.all([a.flush(), a.flush(), a.persist(), a.flush()]);
  assert.equal(db.maxActive, 1, "whole-document queries never overlap in-process");
  assert.equal(db.row.value.missions.length, 5);
  await a.close();
});

test("supervisor candidate respects nextResumeAt backoff even for stale sandbox", () => {
  const now = Date.now();
  const root = { id: "root", status: "running", createdAt: new Date(now).toISOString(),
    lease: { owner: "old", heartbeatAt: now - 300000, expiresAt: now - 1000 },
    orchestration: { state: "running", nextResumeAt: new Date(now + 60000).toISOString(), steps: [{ n: 1, status: "running" }] } };
  const child = { id: "child", parentMissionId: "root", rootMissionId: "root", status: "running",
    antigravity: { interactionId: "int-1", lastPolledAt: new Date(now - 180000).toISOString() } };
  assert.equal(selectSupervisorCandidate([root, child], { now }), null);
});

function invoke(app, url, { method = "GET", body = null, headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter(); req.url = url; req.method = method; req.headers = body ? { "content-type": "application/json", ...headers } : headers;
    const chunks = [];
    const res = { status: null, writableEnded: false, writeHead(code) { this.status = code; },
      write(c) { chunks.push(String(c)); },
      end(c) { if (c) chunks.push(String(c)); this.writableEnded = true; resolve({ status: this.status, body: chunks.join("") }); } };
    app.handler(req, res);
    setImmediate(() => { if (body) req.emit("data", Buffer.from(JSON.stringify(body))); req.emit("end"); });
  });
}

test("server degraded: health 200, state serves, run-next storage_wait, tick pauses", async () => {
  const { db, poolFactory } = fakePg();
  // createApp cannot inject pg pool; use a real PostgresStore instance.
  const store = new PostgresStore(SUPA, { pgPoolFactory: poolFactory, fallbackPath: fallback() });
  await store.ready();
  const mission = store.insert("missions", { factory: "main-office", title: "Fresh chai", objective: "build", status: "queued",
    plan: { steps: [{ owner: "main-office" }, { owner: "code" }, { owner: "qa" }] } });
  await store.flush();
  db.down = true;
  store.insert("missions", { factory: "code", title: "probe outage", status: "queued" });
  await store.flush();
  assert.equal(store.degraded, true);
  const app = createApp({ store, env: { BEAST_MOCK: "1", BEAST_ACCESS_KEY: "k" } });
  const health = await invoke(app, "/healthz");
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.body).degraded, true);
  const state = await invoke(app, "/api/state?light=1", { headers: { "x-access-key": "k" } });
  assert.equal(state.status, 200);
  assert.equal(JSON.parse(state.body).server.storageDegraded, true);
  const run = await invoke(app, "/api/run-next", { method: "POST", headers: { "x-access-key": "k" },
    body: { missionId: mission.id } });
  assert.equal(run.status, 202);
  assert.equal(JSON.parse(run.body).reason, "storage_wait");
  const submitted = await invoke(app, "/api/missions", { method: "POST", headers: { "x-access-key": "k" },
    body: { factory: "main-office", title: "Degraded submit", objective: "build a chai page", idempotencyKey: "degraded-submit-1" } });
  assert.equal(submitted.status, 202);
  assert.equal(JSON.parse(submitted.body).reason, "storage_wait");
  assert.equal(JSON.parse(submitted.body).plan, null);
  const tick = await app.supervisorTick();
  assert.equal(tick.reason, "storage_wait");
  assert.equal(tick.candidate, null);
  assert.equal(store.get("missions", mission.id).status, "queued", "no child/root claim while degraded");
  app.stopSupervisor(); await store.close();
});

test("Railway fallback + UI storage pause are wired", () => {
  const server = ["../src/server/storage-health.js", "../src/server/supervisor.js"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
  const app = readAppJs();
  assert.match(server, /Fallback snapshot on EVERY Postgres deployment/);
  assert.match(server, /reason: "storage_wait"/);
  assert.match(app, /state\.server\?\.storageDegraded/);
  assert.match(app, /Storage is temporarily unavailable/);
});
