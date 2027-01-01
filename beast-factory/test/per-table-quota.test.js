import test from "node:test"; import assert from "node:assert/strict";
import { readAppJs } from "./app-js-source.js";
import { readFileSync } from "node:fs";
import { shadowSync, deletedRecords, parityReport } from "../modules/storage/per-table.js";
import { emptyState, NeonStore } from "../modules/storage/backend.js";

test("per-table quota: batched upsert, DDL once, zero queries when unchanged", async () => {
  const calls = [];
  const store = { query: async (sql, params) => { calls.push({ sql, params }); return []; } };
  const base = emptyState(), data = emptyState();
  for (let i = 0; i < 250; i++) data.missions.push({ id: `m${i}`, title: "t" });
  const r = await shadowSync(store, base, data);
  assert.equal(r.synced, 250);
  // 1 DDL + ceil(250/100)=3 upserts — was 251 queries before the audit fix
  assert.equal(r.queries, 4); assert.equal(calls.length, 4);
  assert.match(calls[1].sql, /unnest/);
  assert.equal(calls[1].params[0].length, 100);
  const r2 = await shadowSync(store, data, data);
  assert.deepEqual([r2.synced, r2.queries], [0, 0]); // unchanged: no Neon call at all
  const data2 = emptyState(); data2.missions.push({ id: "mX", title: "new" });
  const r3 = await shadowSync(store, data, data2);
  assert.equal(r3.deleted, 250); assert.equal(r3.synced, 1);
  assert.ok(!calls.some((c, i) => i > 0 && /CREATE TABLE/.test(c.sql)), "DDL only once per instance");
});

test("per-table quota: pruned records deleted from shadow, parity counts extras", () => {
  const base = emptyState(), data = emptyState();
  base.runLog.push({ id: "r1" }); data.missions.push({ id: "m1", title: "t" });
  assert.deepEqual(deletedRecords(base, data), [{ collection: "runLog", id: "r1" }]);
  const p = parityReport(data, [
    { collection: "missions", id: "m1", value: { id: "m1", title: "t" } },
    { collection: "runLog", id: "r1", value: { id: "r1" } }]);
  assert.equal(p.extra, 1); assert.equal(p.ok, false);
});

test("per-table quota: failed shadow keeps shadowBase so diff retries", async () => {
  const src = readFileSync(new URL("../modules/storage/persist.js", import.meta.url), "utf8");
  assert.match(src, /this\.shadowBase \?\? this\.base/);
  assert.match(src, /this\.shadowBase = snapshot; this\.shadowError = null/);
  // defaults: refresh version-check throttled 4s, save burst coalesced 4s (Disk IO)
  const s = new NeonStore("postgres://u:p@host/db", { fetchImpl: async () => { throw new Error("x"); } });
  assert.equal(s.refreshTtlMs, 4000); assert.equal(s.coalesceMs, 4000);
  const app = readAppJs();
  assert.match(app, /liveThinking\?\.live\) \? 2000/); // thinking poll 2s, mobile-data friendly
});
