// bugfix4-08: storage fallback DB-fingerprint validation (no cross-DB
// serving/merging/overwriting), persist dirty-after-fallback-merge, and
// merge data-loss paths (empty-base field merge, orchestration
// rev/timestamp instead of rank).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NeonStore, PostgresStore, mergeStates, emptyState } from "../modules/storage/backend.js";

const URL_A = "postgresql://u:pw@ep-a.aws.neon.tech/db";
const URL_B = "postgresql://u:pw@ep-b.aws.neon.tech/db";
const PG_URL = "postgresql://u:pw@db.example.com:5432/db"; // pg driver (pgQueryImpl)
const tmp = () => join(mkdtempSync(join(tmpdir(), "wais-fp-")), "fallback.json");
const snapWith = (id, title) => {
  const s = emptyState();
  s.missions = [{ id, title, status: "queued" }];
  return s;
};
const seedVerified = (store, path, state, meta = {}) => {
  writeFileSync(path, JSON.stringify(state));
  writeFileSync(`${path}.meta.json`,
    JSON.stringify({ dbFingerprint: store.dbFingerprint, ...meta }));
};

test("fallback: verified snapshot lets a cold instance degrade on transient failure", () => {
  const path = tmp();
  const seed = new NeonStore(URL_A, { fallbackPath: path });
  seedVerified(seed, path, snapWith("m-a", "db A work"));
  const cold = new NeonStore(URL_A, { fallbackPath: path });
  // Previously readFallbackFile never set fallbackIdentityVerified on a
  // meta match, so this returned false and the app 503'd.
  assert.equal(cold.canDegrade(new Error("Postgres unreachable: ETIMEDOUT")), true);
  assert.equal(cold.fallbackIdentityVerified, true);
  cold.loadFallback();
  assert.equal(cold.get("missions", "m-a")?.title, "db A work");
});

test("fallback: missing meta is unverified — not served, not merged, not overwritten", () => {
  const path = tmp();
  writeFileSync(path, JSON.stringify(snapWith("m-legacy", "unknown DB work")));
  const a = new NeonStore(URL_A, { fallbackPath: path });
  assert.equal(a.canDegrade(new Error("Postgres unreachable: ETIMEDOUT")), false);
  a.loadFallback();
  assert.equal(a.get("missions", "m-legacy"), null, "unverified snapshot must not be served");
  a.degraded = true;
  const local = a.insert("missions", { factory: "code", title: "db A local", status: "queued" });
  a.writeFallback(true);
  // Legacy file preserved untouched; our snapshot went to the sibling.
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).missions.map((m) => m.id), ["m-legacy"]);
  assert.equal(existsSync(`${path}.meta.json`), false, "must not claim the unverified snapshot");
  assert.notEqual(a.path, path);
  const sibling = JSON.parse(readFileSync(a.path, "utf8"));
  assert.deepEqual(sibling.missions.map((m) => m.id), [local.id]);
  assert.equal(JSON.parse(readFileSync(`${a.path}.meta.json`, "utf8")).dbFingerprint, a.dbFingerprint);
});

test("fallback: foreign DB snapshot is never served/merged/overwritten (incl. quota degrade)", () => {
  const path = tmp();
  const b = new NeonStore(URL_B, { fallbackPath: path });
  seedVerified(b, path, snapWith("m-b", "db B secret work"), { unpersisted: true });
  const a = new NeonStore(URL_A, { fallbackPath: path });
  assert.notEqual(a.dbFingerprint, b.dbFingerprint);
  assert.equal(a.canDegrade(new Error("Postgres unreachable: ETIMEDOUT")), false);
  const quota = Object.assign(new Error("Postgres error 402: exceeded the quota"), { status: 402 });
  assert.equal(a.enterDegraded(quota), true, "quota still degrades (disclosed empty/local)");
  assert.equal(a.get("missions", "m-b"), null, "another DB's state must not be served");
  const local = a.insert("missions", { factory: "code", title: "db A local", status: "queued" });
  a.writeFallback(true);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).missions.map((m) => m.id), ["m-b"],
    "foreign snapshot must be preserved");
  assert.equal(JSON.parse(readFileSync(`${path}.meta.json`, "utf8")).dbFingerprint, b.dbFingerprint);
  assert.deepEqual(JSON.parse(readFileSync(a.path, "utf8")).missions.map((m) => m.id), [local.id]);
});

test("fallback: verified sibling snapshot is found behind a foreign primary", () => {
  const path = tmp();
  const b = new NeonStore(URL_B, { fallbackPath: path });
  seedVerified(b, path, snapWith("m-b", "db B work"));
  const a = new NeonStore(URL_A, { fallbackPath: path });
  const sibling = `${path}.${a.dbFingerprint.slice(0, 16)}`;
  seedVerified(a, sibling, snapWith("m-a", "db A work"));
  assert.equal(a.canDegrade(new Error("Postgres unreachable: ETIMEDOUT")), true);
  a.loadFallback();
  assert.equal(a.get("missions", "m-a")?.title, "db A work");
  assert.equal(a.get("missions", "m-b"), null);
});

function fakePg(remoteState) {
  const db = { row: { value: remoteState, version: 1 }, queries: [] };
  const pgQueryImpl = async (sql, params) => {
    db.queries.push(sql);
    if (sql.startsWith("SELECT value, version")) return [{ value: db.row.value, version: db.row.version }];
    if (sql.startsWith("SELECT version")) return [{ version: db.row.version }];
    if (sql.startsWith("UPDATE beast_store")) {
      if (db.row.version !== params[2]) return [];
      db.row = { value: JSON.parse(params[0]), version: db.row.version + 1 };
      return [{ version: db.row.version }];
    }
    throw new Error("unexpected query: " + sql);
  };
  return { db, pgQueryImpl };
}

test("persist: fallback edits merged during load are marked dirty and flushed to Postgres", async () => {
  const path = tmp();
  const { db, pgQueryImpl } = fakePg(emptyState());
  const a = new PostgresStore(PG_URL, { pgQueryImpl, fallbackPath: path });
  seedVerified(a, path, snapWith("m-fb", "fallback-only work"), { unpersisted: true });
  await a.ready(); // loadFromDb merges fallback via writeFallback
  assert.ok(a.get("missions", "m-fb"));
  assert.equal(a.dirty, true, "merged fallback edits must be dirty (was: flush claimed success, never persisted)");
  await a.flush();
  assert.deepEqual(db.row.value.missions.map((m) => m.id), ["m-fb"]);
  assert.equal(a.dirty, false);
});

test("persist: flush merges a newer verified snapshot instead of reporting clean success", async () => {
  const path = tmp();
  const { db, pgQueryImpl } = fakePg(emptyState());
  const a = new PostgresStore(PG_URL, { pgQueryImpl, fallbackPath: path });
  await a.ready();
  assert.equal(a.dirty, false);
  // Another instance of the same DB wrote degraded edits to the snapshot.
  seedVerified(a, path, snapWith("m-other", "other instance work"), { unpersisted: true });
  const future = new Date(Date.now() + 5000);
  utimesSync(path, future, future);
  await a.flush();
  assert.deepEqual(db.row.value.missions.map((m) => m.id), ["m-other"]);
});

test("persist: cold unpersisted snapshot merges onto remote on recovery, not discarded", async () => {
  const path = tmp();
  const remote = snapWith("m-remote", "remote work");
  const { db, pgQueryImpl } = fakePg(remote);
  const a = new PostgresStore(PG_URL, { pgQueryImpl, fallbackPath: path });
  seedVerified(a, path, snapWith("m-fb", "degraded work"), { unpersisted: true });
  a.loadFallback(); // cold degraded serving
  assert.ok(a.get("missions", "m-fb"));
  await a.ready(); // recovery load
  await a.flush();
  assert.deepEqual(db.row.value.missions.map((m) => m.id).sort(), ["m-fb", "m-remote"]);
});

test("merge: same-ID record with no base field-merges instead of dropping remote", () => {
  const base = emptyState(), local = emptyState(), remote = emptyState();
  local.missions = [{ id: "m1", title: "local title", localOnly: 1, status: "running",
    tags: ["a"], attempts: 2, updatedAt: "2026-12-31T10:00:00Z",
    antigravity: { interactionId: "int-1", polls: 2 } }];
  remote.missions = [{ id: "m1", title: "remote title", remoteOnly: 2, status: "blocked",
    tags: ["b"], attempts: 5, updatedAt: "2026-12-31T09:00:00Z",
    antigravity: { interactionId: "int-1", polls: 7, status: "running" } }];
  const out = mergeStates(base, local, remote).missions[0];
  assert.equal(out.title, "local title"); // newer updatedAt wins scalar
  assert.equal(out.localOnly, 1);
  assert.equal(out.remoteOnly, 2, "remote-only field was discarded by wholesale local return");
  assert.equal(out.status, "running"); // newer status beats blocked rank
  assert.deepEqual(out.tags.sort(), ["a", "b"]);
  assert.equal(out.attempts, 5); // counter max
  assert.equal(out.antigravity.polls, 7);
  assert.equal(out.antigravity.status, "running");
});

const orchMission = (orch, updatedAt) => ({
  id: "m1", status: "running", updatedAt, orchestration: orch,
});
const orch = (state, rev, stepStatus, attempts) => ({
  state, rev, nextResumeAt: null,
  steps: [{ n: 1, status: stepStatus, attempts, artifactBodies: [] }],
});

test("merge: newer running orchestration/step beats awaiting_approval/blocked/failed rank", () => {
  for (const staleState of ["awaiting_approval", "blocked"]) {
    const base = emptyState(), local = emptyState(), remote = emptyState();
    base.missions = [orchMission(orch(staleState, 3, "failed", 1), "2026-12-31T09:00:00Z")];
    local.missions = [orchMission(orch("running", 5, "running", 2), "2026-12-31T10:00:00Z")];
    remote.missions = [orchMission(orch(staleState, 3, "failed", 1), "2026-12-31T09:00:00Z")];
    const out = mergeStates(base, local, remote).missions[0].orchestration;
    assert.equal(out.state, "running", `${staleState} rank must not beat newer running`);
    assert.equal(out.steps[0].status, "running", "failed must not beat its retry");
    assert.equal(out.steps[0].attempts, 2);
  }
  // Approval-resume: same rev, newer parent updatedAt flips to running.
  const base = emptyState(), local = emptyState(), remote = emptyState();
  base.missions = [orchMission(orch("awaiting_approval", 3, "pending", 0), "2026-12-31T09:00:00Z")];
  local.missions = [orchMission(orch("running", 3, "pending", 0), "2026-12-31T10:00:00Z")];
  remote.missions = [orchMission(orch("awaiting_approval", 3, "pending", 0), "2026-12-31T09:00:00Z")];
  assert.equal(mergeStates(base, local, remote).missions[0].orchestration.state, "running");
  // And a genuinely newer blocked still wins over older running.
  const b2 = emptyState(), l2 = emptyState(), r2 = emptyState();
  b2.missions = [orchMission(orch("running", 3, "running", 1), "2026-12-31T09:00:00Z")];
  l2.missions = [orchMission(orch("running", 3, "running", 1), "2026-12-31T09:00:00Z")];
  r2.missions = [orchMission(orch("blocked", 6, "failed", 1), "2026-12-31T10:00:00Z")];
  const out2 = mergeStates(b2, l2, r2).missions[0].orchestration;
  assert.equal(out2.state, "blocked");
  assert.equal(out2.steps[0].status, "failed");
});

test("merge: done orchestration/step never regresses, even against newer rev", () => {
  const base = emptyState(), local = emptyState(), remote = emptyState();
  base.missions = [orchMission(orch("running", 3, "running", 1), "2026-12-31T09:00:00Z")];
  local.missions = [orchMission({ ...orch("done", 4, "done", 1), finishedAt: "2026-12-31T09:30:00Z" }, "2026-12-31T09:30:00Z")];
  remote.missions = [orchMission(orch("running", 9, "running", 3), "2026-12-31T10:00:00Z")];
  const out = mergeStates(base, local, remote).missions[0].orchestration;
  assert.equal(out.state, "done");
  assert.equal(out.steps[0].status, "done");
  assert.equal(out.steps[0].attempts, 3); // counter still max
});

test("merge: malformed idempotency rows are not collapsed; quota spent beats failed", () => {
  const base = emptyState(), local = emptyState(), remote = emptyState();
  local.idempotencyKeys = [{ id: "k1", status: "pending" }, { id: "k2", status: "done" }];
  local.quotaLedger = [{ id: "q1", idempotencyKey: "quota-1", status: "failed" }];
  remote.quotaLedger = [{ id: "q2", idempotencyKey: "quota-1", status: "spent" }];
  const out = mergeStates(base, local, remote);
  assert.equal(out.idempotencyKeys.length, 2, '"undefined:undefined" must not collapse rows');
  assert.equal(out.quotaLedger.length, 1);
  assert.equal(out.quotaLedger[0].status, "spent");
});
