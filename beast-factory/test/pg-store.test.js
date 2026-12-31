// Postgres store (Neon HTTP) with a mock fetch — no real credentials, no
// network. Covers: load/seed, write-through flush, version-conflict merge
// retry, honest errors, credential redaction, JSON fallback unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NeonStore, mergeStates, redactDbError, neonEndpoint } from "../src/pg-store.js";
import { Store, emptyState } from "../src/db.js";
import { createApp } from "../src/server.js";
import { EventEmitter } from "node:events";

const URL_ = "postgresql://beastuser:s3cret-pw@ep-test-123.aws.neon.tech/neondb?sslmode=require";

// In-memory fake of the Neon /sql endpoint + beast_store row.
function fakeNeon() {
  const db = { row: null, queries: [], failNext: null };
  const fetchImpl = async (endpoint, opts) => {
    assert.equal(endpoint, "https://ep-test-123.aws.neon.tech/sql");
    assert.equal(opts.headers["Neon-Connection-String"], URL_);
    const { query, params } = JSON.parse(opts.body);
    db.queries.push(query);
    if (db.failNext) { const f = db.failNext; db.failNext = null; return f(); }
    const ok = (rows) => ({ ok: true, status: 200, text: async () => JSON.stringify({ rows }) });
    if (query.startsWith("CREATE TABLE")) return ok([]);
    if (query.startsWith("INSERT INTO beast_store")) {
      if (!db.row) db.row = { value: JSON.parse(params[1]), version: 1 };
      return ok([]);
    }
    if (query.startsWith("SELECT value, version")) return ok(db.row ? [{ value: db.row.value, version: db.row.version }] : []);
    if (query.startsWith("SELECT version")) return ok(db.row ? [{ version: db.row.version }] : []);
    if (query.startsWith("UPDATE beast_store")) {
      if (!db.row || db.row.version !== params[2]) return ok([]); // version conflict
      db.row = { value: JSON.parse(params[0]), version: db.row.version + 1 };
      return ok([{ version: db.row.version }]);
    }
    throw new Error("unexpected query: " + query);
  };
  return { db, fetchImpl };
}

test("pg: endpoint parse + credential redaction", () => {
  assert.equal(neonEndpoint(URL_), "https://ep-test-123.aws.neon.tech/sql");
  assert.throws(() => neonEndpoint("mysql://x/y"), /postgres/);
  const msg = redactDbError(new Error(`connect failed ${URL_} pw s3cret-pw user beastuser`), URL_);
  assert.ok(!msg.includes("s3cret-pw") && !msg.includes("beastuser") && !msg.includes("postgresql://"));
});

test("pg: seed, insert, flush persists; second instance loads it (cold start)", async () => {
  const { db, fetchImpl } = fakeNeon();
  const a = new NeonStore(URL_, { fetchImpl });
  await a.ready();
  a.insert("missions", { factory: "code", title: "persist me", status: "queued" });
  await a.flush();
  assert.equal(db.row.value.missions.length, 1);
  assert.equal(db.row.version, 2);
  const b = new NeonStore(URL_, { fetchImpl }); // fresh instance = cold start
  await b.ready();
  assert.equal(b.all("missions")[0].title, "persist me");
});

test("pg: version conflict merges instead of losing missions", async () => {
  const { db, fetchImpl } = fakeNeon();
  const a = new NeonStore(URL_, { fetchImpl }); await a.ready();
  const b = new NeonStore(URL_, { fetchImpl }); await b.ready();
  a.insert("missions", { factory: "qa", title: "from A", status: "queued" });
  await a.flush(); // version 2
  // B still based on version 1 and writes its own mission + a setting.
  b.insert("missions", { factory: "code", title: "from B", status: "queued" });
  b.data.settings.globalModelId = "helium"; b.save();
  await b.flush(); // conflict -> reload -> merge -> retry
  const titles = db.row.value.missions.map((m) => m.title).sort();
  assert.deepEqual(titles, ["from A", "from B"]); // neither lost
  assert.equal(db.row.value.settings.globalModelId, "helium");
  assert.equal(b.all("missions").length, 2); // B now sees A's mission too
});

test("pg: mergeStates unit — local change wins, untouched takes remote", () => {
  const base = emptyState();
  base.missions = [{ id: "1", status: "queued" }, { id: "2", status: "queued" }];
  const local = JSON.parse(JSON.stringify(base)); local.missions[0].status = "done";
  const remote = JSON.parse(JSON.stringify(base));
  remote.missions[1].status = "running"; remote.missions.push({ id: "3", status: "queued" });
  const merged = mergeStates(base, local, remote);
  assert.deepEqual(merged.missions.map((m) => [m.id, m.status]), [["1", "done"], ["2", "running"], ["3", "queued"]]);
});

test("pg: DB error surfaces honestly on flush, no credential leak", async () => {
  const { db, fetchImpl } = fakeNeon();
  const a = new NeonStore(URL_, { fetchImpl }); await a.ready();
  const boom = () => ({ ok: false, status: 500, text: async () => JSON.stringify({ message: `boom ${URL_}` }) });
  db.failNext = () => { db.failNext = boom; return boom(); }; // persistent: flush retry also fails
  a.insert("missions", { factory: "code", title: "x", status: "queued" });
  await assert.rejects(() => a.flush(), (e) => {
    assert.match(e.message, /Postgres error 500/);
    assert.ok(!e.message.includes("s3cret-pw"));
    return true;
  });
});

test("pg: unreachable DATABASE_URL fails honestly (ready rejects)", async () => {
  const a = new NeonStore("postgresql://u:p@ep-nowhere.aws.neon.tech/db", {
    fetchImpl: async () => { throw new Error("getaddrinfo ENOTFOUND ep-nowhere.aws.neon.tech"); },
  });
  await assert.rejects(() => a.ready(), /Postgres unreachable/);
});

function invoke(app, url, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.url = url; req.method = method; req.headers = body ? { "content-type": "application/json", ...headers } : headers;
    const chunks = [];
    const res = { status: null, writableEnded: false,
      writeHead(code) { this.status = code; },
      write(c) { chunks.push(String(c)); },
      end(c) { if (c) chunks.push(String(c)); this.writableEnded = true; resolve({ status: this.status, body: chunks.join("") }); } };
    app.handler(req, res);
    // Handler awaits store.refresh() before attaching the body listener;
    // a real HTTP stream buffers until then, the fake must wait a tick.
    setImmediate(() => { if (body) req.emit("data", Buffer.from(JSON.stringify(body))); req.emit("end"); });
  });
}

test("server: DATABASE_URL -> storage postgres in state, healthz minimal, mutation flushed before reply", async () => {
  const { db, fetchImpl } = fakeNeon();
  const env = { DATABASE_URL: URL_, BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", VERCEL: "1" };
  const app = createApp({ env, fetchImpl });
  const health = await invoke(app, "/healthz", { headers: { "x-access-key": "k" } });
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body), { ok: true, service: "beast-factory", skillRegistryLoaded: 25 }, "healthz liveness only");
  assert.ok(!health.body.includes("s3cret-pw"));
  const created = await invoke(app, "/api/missions", { method: "POST", headers: { "x-access-key": "k" },
    body: { factory: "research", title: "pg mission", objective: "persist across cold start" } });
  assert.equal(created.status, 201);
  assert.equal(db.row.value.missions.length, 1); // already in Postgres when reply sent
  const state = await invoke(app, "/api/state", { headers: { "x-access-key": "k" } });
  const s = JSON.parse(state.body);
  assert.equal(s.server.storage, "postgres"); assert.equal(s.server.storeEphemeral, false);
  assert.ok(!state.body.includes("s3cret-pw"));
});

test("server: bad DATABASE_URL -> healthz 200 degraded disclosed, readyz/api 503, no fake ready", async () => {
  const env = { DATABASE_URL: "postgresql://u:p@ep-nowhere.aws.neon.tech/db", BEAST_ACCESS_KEY: "k" };
  const app = createApp({ env, fetchImpl: async () => { throw new Error("ENOTFOUND"); } });
  const health = await invoke(app, "/healthz");
  assert.equal(health.status, 200, "liveness always 200 so deploy can promote");
  const h = JSON.parse(health.body);
  assert.equal(h.ok, true); assert.equal(h.ready, false); assert.equal(h.degraded, true);
  const ready = await invoke(app, "/readyz");
  assert.equal(ready.status, 503); assert.equal(JSON.parse(ready.body).ready, false);
  const state = await invoke(app, "/api/state", { headers: { "x-access-key": "k" } });
  assert.equal(state.status, 503);
});

test("server: no DATABASE_URL -> JSON fallback unchanged (ephemeral on Vercel)", async () => {
  const app = createApp({ store: new Store(null), env: { VERCEL: "1", BEAST_ACCESS_KEY: "k" } });
  const health = await invoke(app, "/healthz", { headers: { "x-access-key": "k" } });
  assert.deepEqual(JSON.parse(health.body), { ok: true, service: "beast-factory", skillRegistryLoaded: 25 });
  const st = JSON.parse((await invoke(app, "/api/state", { headers: { "x-access-key": "k" } })).body);
  assert.equal(st.server.storage, "json-ephemeral"); assert.equal(st.server.storeEphemeral, true);
  const local = createApp({ store: new Store(null), env: {} });
  const lh = JSON.parse((await invoke(local, "/api/state")).body);
  assert.equal(lh.server.storage, "json-file"); assert.equal(lh.server.storeEphemeral, false);
});
