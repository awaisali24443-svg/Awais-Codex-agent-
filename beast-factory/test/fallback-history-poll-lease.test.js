// Fallback mission-not-found, history loss, Code poll freeze/lease.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NeonStore, mergeStates, emptyState } from "../modules/storage/backend.js";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { pollAntigravityMission } from "../modules/workers/backend.js";

const URL_ = "postgresql://u:pw123@ep-test.aws.neon.tech/db";
const tmp = () => join(mkdtempSync(join(tmpdir(), "wais-fb-")), "fallback.json");

test("fallback: stale cache write never erases missions/history in snapshot file", async () => {
  const path = tmp();
  const snap = emptyState();
  snap.missions = [{ id: "m-old", title: "old work", status: "done" }];
  snap.runLog = [{ id: "r1", type: "mission.transition" }];
  const a = new NeonStore(URL_, { fetchImpl: async () => { throw new Error("down"); }, fallbackPath: path });
  writeFileSync(path, JSON.stringify(snap));
  // Snapshot must carry this DB's fingerprint meta or it is unverified
  // and must not be merged/served (bugfix4-08).
  writeFileSync(`${path}.meta.json`, JSON.stringify({ dbFingerprint: a.dbFingerprint, unpersisted: true }));
  a.degraded = true;
  a.insert("missions", { factory: "code", title: "new work", status: "queued" });
  a.writeFallback(true);
  const file = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(file.missions.map((m) => m.title).sort(), ["new work", "old work"]);
  assert.equal(file.runLog.length, 1);
  assert.ok(a.get("missions", "m-old"), "snapshot mission must be found, not 'mission not found'");
});

test("fallback: local mission created before degradation survives loadFallback merge", async () => {
  const path = tmp();
  const snap = emptyState();
  snap.missions = [{ id: "m-snap", title: "snapshot", status: "verify" }];
  const a = new NeonStore(URL_, { fetchImpl: async () => { throw new Error("down"); }, fallbackPath: path });
  writeFileSync(path, JSON.stringify(snap));
  writeFileSync(`${path}.meta.json`, JSON.stringify({ dbFingerprint: a.dbFingerprint, unpersisted: true }));
  const local = a.insert("missions", { factory: "code", title: "local first", status: "queued" });
  a.loadFallback();
  assert.ok(a.get("missions", local.id), "local mission lost by fallback replace");
  assert.ok(a.get("missions", "m-snap"));
});

test("merge: cap-trimmed local history does not delete remote history", () => {
  const base = emptyState(), local = emptyState(), remote = emptyState();
  for (const st of [base, remote]) {
    st.runLog = [{ id: "r1" }, { id: "r2" }];
    st.missionEvents = [{ id: "e1" }, { id: "e2" }];
    st.artifacts = [{ id: "a1" }, { id: "a2" }];
  }
  local.runLog = [{ id: "r2" }]; local.missionEvents = [{ id: "e2" }]; local.artifacts = [{ id: "a2" }];
  const out = mergeStates(base, local, remote);
  assert.equal(out.runLog.length, 2);
  assert.equal(out.missionEvents.length, 2);
  assert.equal(out.artifacts.length, 2);
});

test("code poll: lease is bounded by poll window, not a fixed 120s freeze", async () => {
  const store = new Store(null);
  const engine = new Engine(store);
  const { mission: m } = engine.createMission({ factory: "code", title: "build page", objective: "build a landing page" });
  const claimed = engine.claimMission(m.id, "w1");
  store.update("missions", m.id, { antigravity: { interactionId: "int-1", status: "running", polls: 0 } });
  const env = { GEMINI_API_KEY: "test-key" };
  const fetchImpl = async () => ({ ok: true, json: async () => ({ id: "int-1", status: "running", steps: [] }), text: async () => "{}" });
  const before = Date.now();
  const r = await pollAntigravityMission(engine, m.id, { env, fetchImpl, pollWindowMs: 0, pollIntervalMs: 1 });
  assert.equal(r.reason, "antigravity_running");
  const after = store.get("missions", m.id);
  assert.ok(after.lease.expiresAt <= Date.now(), "still-building poll must leave lease expired for resume");
  assert.ok(before > 0 && claimed);
});
