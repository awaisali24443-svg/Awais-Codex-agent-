// Supabase DATABASE_URL must go through the real pg driver, never the
// Neon HTTP /sql endpoint (which does not exist on Supabase hosts).
// Fake pg pool — no network, no real credentials.
import { test } from "node:test";
import assert from "node:assert/strict";
import { NeonStore, PostgresStore, databaseDriver, pgPoolConfig } from "../modules/storage/backend.js";

const SUPA = "postgresql://postgres.abc123:s3cret-pw@aws-0-ap-south-1.pooler.supabase.com:6543/postgres?pgbouncer=true";
const SUPA_DIRECT = "postgresql://postgres:s3cret-pw@db.abc123.supabase.co:5432/postgres";
const NEON = "postgresql://beastuser:s3cret-pw@ep-test-123.aws.neon.tech/neondb?sslmode=require";

// In-memory fake of a pg Pool over one beast_store row. First SELECT can
// throw 42P01 like a fresh Supabase project with no table yet.
function fakePg({ tableMissingFirst = false } = {}) {
  const db = { row: null, queries: [], configs: [], failNext: null, missing: tableMissingFirst };
  const poolFactory = async (config) => {
    db.configs.push(config);
    return {
      on() {},
      async end() {},
      async query(sql, params = []) {
        db.queries.push(sql);
        if (db.failNext) { const f = db.failNext; db.failNext = null; throw f; }
        if (db.missing && sql.startsWith("SELECT value, version")) {
          db.missing = false;
          const e = new Error('relation "beast_store" does not exist'); e.code = "42P01"; throw e;
        }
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
        throw new Error("unexpected query: " + sql);
      },
    };
  };
  return { db, poolFactory };
}
const noFetch = async () => { throw new Error("fetch must not be used for Supabase"); };

test("supabase: driver pick by host — Supabase pg, Neon http, garbage rejected", () => {
  assert.equal(databaseDriver(SUPA), "pg");
  assert.equal(databaseDriver(SUPA_DIRECT), "pg");
  assert.equal(databaseDriver(NEON), "neon-http");
  assert.equal(databaseDriver("postgres://u:p@localhost:5432/db"), "pg");
  assert.throws(() => databaseDriver("mysql://x/y"), /postgres/);
  assert.equal(NeonStore, PostgresStore); // back-compat alias
});

test("supabase: pg pool config — TLS on, prisma params stripped, verify/disable honoured", () => {
  const c = pgPoolConfig(SUPA);
  assert.deepEqual(c.ssl, { rejectUnauthorized: false });
  assert.ok(!c.connectionString.includes("pgbouncer"));
  assert.equal(c.max, 2);
  assert.deepEqual(pgPoolConfig(SUPA_DIRECT + "?sslmode=verify-full").ssl, { rejectUnauthorized: true });
  assert.equal(pgPoolConfig(SUPA_DIRECT + "?sslmode=disable").ssl, false);
  assert.equal(pgPoolConfig("postgres://u:p@localhost:5432/db").ssl, false);
});

test("supabase: fresh project (no table) seeds, insert+flush persists, cold instance loads", async () => {
  const { db, poolFactory } = fakePg({ tableMissingFirst: true });
  const a = new PostgresStore(SUPA, { fetchImpl: noFetch, pgPoolFactory: poolFactory });
  assert.equal(a.driver, "pg"); assert.equal(a.endpoint, null);
  await a.ready();
  a.insert("missions", { factory: "code", title: "supabase persist", status: "queued" });
  await a.flush();
  assert.equal(db.row.value.missions.length, 1);
  assert.equal(db.row.version, 2);
  assert.equal(db.configs.length, 1); // one pool per instance
  const b = new PostgresStore(SUPA, { fetchImpl: noFetch, pgPoolFactory: poolFactory });
  await b.ready();
  assert.equal(b.all("missions")[0].title, "supabase persist");
  await a.close(); await b.close();
});

test("supabase: version conflict over pg merges instead of losing missions", async () => {
  const { db, poolFactory } = fakePg();
  const a = new PostgresStore(SUPA, { fetchImpl: noFetch, pgPoolFactory: poolFactory }); await a.ready();
  const b = new PostgresStore(SUPA, { fetchImpl: noFetch, pgPoolFactory: poolFactory }); await b.ready();
  a.insert("missions", { factory: "qa", title: "from A", status: "queued" }); await a.flush();
  b.insert("missions", { factory: "code", title: "from B", status: "queued" }); await b.flush();
  assert.deepEqual(db.row.value.missions.map((m) => m.title).sort(), ["from A", "from B"]);
  await a.close(); await b.close();
});

test("supabase: pg errors honest + redacted; unreachable labelled", async () => {
  const { db, poolFactory } = fakePg();
  const a = new PostgresStore(SUPA, { fetchImpl: noFetch, pgPoolFactory: poolFactory });
  await a.ready();
  const boom = new Error(`password authentication failed for ${SUPA}`); boom.code = "28P01";
  db.failNext = boom;
  a.insert("missions", { factory: "code", title: "x", status: "queued" });
  // flush retries persist once; second attempt succeeds, so force both
  const orig = a.query.bind(a); let n = 0;
  a.query = async (...args) => { if (++n <= 2) { db.failNext = boom; } return orig(...args); };
  await assert.rejects(() => a.flush(), (e) => {
    assert.match(e.message, /Postgres error/);
    assert.ok(!e.message.includes("s3cret-pw") && !e.message.includes("postgres.abc123"));
    return true;
  });
  const down = new PostgresStore(SUPA_DIRECT, { fetchImpl: noFetch,
    pgQueryImpl: async () => { const e = new Error("getaddrinfo ENOTFOUND db.abc123.supabase.co"); e.code = "ENOTFOUND"; throw e; } });
  await assert.rejects(() => down.ready(), /Postgres unreachable/);
  await a.close();
});
