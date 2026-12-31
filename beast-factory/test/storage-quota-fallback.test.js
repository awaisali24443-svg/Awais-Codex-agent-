// Neon 402 quota exceeded (live 2026-12-30): app must serve degraded
// fallback instead of 503-ing everything, stop hammering Neon, and
// merge fallback writes back on recovery — never clobber remote.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { NeonStore, isQuotaDbError, emptyState } from "../modules/storage/backend.js";
import { createApp } from "../src/server.js";

const URL_ = "postgresql://beastuser:s3cret-pw@ep-test-123.aws.neon.tech/neondb?sslmode=require";
const QUOTA = () => ({ ok: false, status: 402,
  text: async () => JSON.stringify({ message: "Your account or project has exceeded the quota. Upgrade your plan to increase limits." }) });

function fakeNeon() {
  const db = { row: null, queries: [], quota: false };
  const fetchImpl = async (endpoint, opts) => {
    const { query, params } = JSON.parse(opts.body);
    db.queries.push(query);
    if (db.quota) return QUOTA();
    const ok = (rows) => ({ ok: true, status: 200, text: async () => JSON.stringify({ rows }) });
    if (query.startsWith("CREATE TABLE")) return ok([]);
    if (query.startsWith("INSERT INTO beast_store")) {
      if (!db.row) db.row = { value: JSON.parse(params[1]), version: 1 };
      return ok([]);
    }
    if (query.startsWith("SELECT value, version")) return ok(db.row ? [{ value: db.row.value, version: db.row.version }] : []);
    if (query.startsWith("SELECT version")) return ok(db.row ? [{ version: db.row.version }] : []);
    if (query.startsWith("UPDATE beast_store")) {
      if (!db.row || db.row.version !== params[2]) return ok([]);
      db.row = { value: JSON.parse(params[0]), version: db.row.version + 1 };
      return ok([{ version: db.row.version }]);
    }
    throw new Error("unexpected query: " + query);
  };
  return { db, fetchImpl };
}
const tmpFallback = () => join(mkdtempSync(join(tmpdir(), "wais-fallback-")), "fallback.json");

test("quota: isQuotaDbError matches 402 quota, not other errors", () => {
  assert.equal(isQuotaDbError(Object.assign(new Error("Postgres error 402: exceeded the quota"), { status: 402 })), true);
  assert.equal(isQuotaDbError(new Error("Postgres error 500: boom")), false);
  assert.equal(isQuotaDbError(new Error("Postgres unreachable: ENOTFOUND")), false);
});

test("quota cold start: ready/flush serve degraded, fallback file, no hammering, recovery merges", async () => {
  const { db, fetchImpl } = fakeNeon();
  // Remote already has work the fallback instance has never seen.
  const remote = emptyState();
  remote.missions = [{ id: "remote-1", title: "remote work", status: "done" }];
  db.row = { value: remote, version: 7 };
  db.quota = true;
  let clock = 1_000_000;
  const fallbackPath = tmpFallback();
  const a = new NeonStore(URL_, { fetchImpl, fallbackPath, now: () => clock });
  await a.ready(); // must resolve degraded, not throw 503
  assert.equal(a.degraded, true);
  assert.match(a.degradedReason, /402/);
  assert.ok(!a.degradedReason.includes("s3cret-pw"));
  const m = a.insert("missions", { factory: "code", title: "fallback work", status: "queued" });
  await a.flush(); // success = cache + fallback file
  assert.ok(existsSync(fallbackPath));
  assert.equal(JSON.parse(readFileSync(fallbackPath, "utf8")).missions[0].title, "fallback work");
  // No hammering: repeated refresh/flush before probe time = zero queries.
  const q0 = db.queries.length;
  await a.refresh(); await a.refresh(); await a.flush();
  assert.equal(db.queries.length, q0);
  // Quota returns after probe time: fallback edit merges onto remote.
  db.quota = false; clock += 61_000;
  await a.refresh();
  assert.equal(a.degraded, false);
  const titles = db.row.value.missions.map((x) => x.title).sort();
  assert.deepEqual(titles, ["fallback work", "remote work"]); // neither clobbered
  assert.equal(db.row.value.missions.find((x) => x.id === "remote-1").status, "done");
  assert.equal(a.get("missions", m.id).title, "fallback work");
});

test("quota warm: UPDATE 402 keeps edits, flush resolves degraded, recovery persists", async () => {
  const { db, fetchImpl } = fakeNeon();
  let clock = 2_000_000;
  const a = new NeonStore(URL_, { fetchImpl, fallbackPath: tmpFallback(), now: () => clock });
  await a.ready();
  a.insert("missions", { factory: "code", title: "before quota", status: "queued" });
  await a.flush();
  assert.equal(db.row.value.missions.length, 1);
  db.quota = true;
  a.insert("missions", { factory: "qa", title: "during quota", status: "queued" });
  await a.flush(); // resolves degraded instead of throwing
  assert.equal(a.degraded, true);
  assert.equal(a.all("missions").length, 2); // edits kept in cache
  assert.equal(db.row.value.missions.length, 1); // not yet in Postgres, honestly
  db.quota = false; clock += 61_000;
  await a.flush(); // probe due: recover + persist
  assert.equal(a.degraded, false);
  assert.equal(db.row.value.missions.length, 2);
});

test("quota burn guards: refresh version-only+throttled, save burst coalesced to one UPDATE", async () => {
  const { db, fetchImpl } = fakeNeon();
  const a = new NeonStore(URL_, { fetchImpl, coalesceMs: 20 });
  await a.ready();
  assert.equal(db.queries.filter((q) => q.startsWith("CREATE")).length, 1); // seed path only
  const b = new NeonStore(URL_, { fetchImpl, coalesceMs: 20 });
  db.queries.length = 0;
  await b.ready(); // warm row exists: single SELECT, no CREATE/INSERT
  assert.deepEqual(db.queries.map((q) => q.slice(0, 6)), ["SELECT"]);
  db.queries.length = 0;
  for (let i = 0; i < 5; i++) await b.refresh(); // UI polls within TTL
  assert.ok(db.queries.length <= 1, `polls issued ${db.queries.length} queries`);
  assert.ok(!db.queries.some((q) => q.startsWith("SELECT value")), "no whole-document SELECT on poll");
  db.queries.length = 0;
  for (let i = 0; i < 5; i++) b.insert("missions", { factory: "code", title: `burst ${i}`, status: "queued" });
  await new Promise((r) => setTimeout(r, 80)); // coalesce window passes
  assert.equal(db.queries.filter((q) => q.startsWith("UPDATE")).length, 1);
  assert.equal(db.row.value.missions.length, 5);
});

function invoke(app, url, { method = "GET", body = null, headers = {} } = {}) {
  return new Promise((resolve) => {
    const req = new EventEmitter();
    req.url = url; req.method = method; req.headers = body ? { "content-type": "application/json", ...headers } : headers;
    const chunks = [];
    const res = { status: null, writableEnded: false,
      writeHead(code) { this.status = code; },
      write(c) { chunks.push(String(c)); },
      end(c) { if (c) chunks.push(String(c)); this.writableEnded = true; resolve({ status: this.status, body: chunks.join("") }); } };
    app.handler(req, res);
    setImmediate(() => { if (body) req.emit("data", Buffer.from(JSON.stringify(body))); req.emit("end"); });
  });
}

test("server quota: healthz/state/mutation serve degraded fallback, disclosed, no 503", async () => {
  const { db, fetchImpl } = fakeNeon();
  db.quota = true;
  const app = createApp({ env: { DATABASE_URL: URL_, VERCEL: "1", BEAST_MOCK: "1", BEAST_ACCESS_KEY: "k",
    BEAST_FALLBACK_DATA: tmpFallback() }, fetchImpl });
  const health = await invoke(app, "/healthz");
  assert.equal(health.status, 200);
  const h = JSON.parse(health.body);
  assert.equal(h.ok, true); assert.equal(h.degraded, true);
  assert.equal(h.storage, "postgres-degraded-fallback");
  assert.ok(!health.body.includes("s3cret-pw"));
  const created = await invoke(app, "/api/missions", { method: "POST", headers: { "x-access-key": "k" },
    body: { factory: "research", title: "quota mission", objective: "work during database quota outage" } });
  assert.equal(created.status, 202); // saved in fallback; planning pauses before quota spend
  assert.equal(JSON.parse(created.body).reason, "storage_wait");
  const state = await invoke(app, "/api/state", { headers: { "x-access-key": "k" } });
  assert.equal(state.status, 200);
  const s = JSON.parse(state.body);
  assert.equal(s.server.storage, "postgres-degraded-fallback");
  assert.equal(s.server.storageDegraded, true);
  assert.equal(s.server.storeEphemeral, true); // honest: may reset before recovery
  assert.ok(s.missions.some((m) => m.title === "quota mission"));
});
