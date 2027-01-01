import test from "node:test"; import assert from "node:assert";
import { planCleanup, trimState, needsTrim, STATE_CAPS, stateMaxBytes } from "../modules/storage/cleanup.js";
import { mergeStates } from "../modules/storage/merge.js";
import { emptyState } from "../modules/storage/state.js";

const iso = (t) => new Date(t).toISOString();
function bigState(nMissions = 253, pad = 0) {
  const now = Date.now(), s = emptyState();
  s.missions = Array.from({ length: nMissions }, (_, i) => ({
    id: `m${i}`, status: i === 0 ? "running" : "done",
    createdAt: iso(now - i * 3600e3), updatedAt: iso(now - i * 3600e3),
    ...(pad ? { blob: "x".repeat(pad) } : {}),
  }));
  s.artifacts = s.missions.map((m, i) => ({ id: `a${i}`, missionId: m.id, createdAt: m.createdAt }));
  s.missionEvents = Array.from({ length: 1000 }, (_, i) => ({ id: `e${i}`, missionId: `m${i % nMissions}`, createdAt: iso(now - i * 60e3) }));
  s.runLog = Array.from({ length: 500 }, (_, i) => ({ id: `r${i}`, at: iso(now - i * 60e3) }));
  s.checkpoints = Array.from({ length: 200 }, (_, i) => ({ id: `c${i}`, missionId: `m${i % nMissions}`, createdAt: iso(now - i * 60e3) }));
  s.settings.globalModelId = "keep-me";
  s.appRecords = [{ id: "app1" }];
  return s;
}

test("hardCap: latest 50 + running, recency keeps nothing extra", () => {
  const s = bigState(253); // all <14 days old, like live 2027-01-01
  const soft = planCleanup(s, { keepMissions: 50 });
  assert.equal(soft.data.missions.length, 253); // protective union = no trim
  const hard = planCleanup(s, { keepMissions: 50, hardCap: true });
  assert.equal(hard.data.missions.length, 50);
  assert.ok(hard.data.missions.some(m => m.status === "running"));
  assert.equal(hard.data.settings.globalModelId, "keep-me");
  assert.equal(hard.data.appRecords.length, 1);
  assert.ok(hard.data.artifacts.every(a => hard.data.missions.some(m => m.id === a.missionId)));
});

test("hardCap keeps active + published above the cap", () => {
  const s = bigState(80);
  s.missions[79].status = "blocked"; // oldest, waiting on user
  s.deployments = [{ id: "d1", missionId: "m78", published: true }];
  const { data } = planCleanup(s, { keepMissions: 50, hardCap: true });
  assert.ok(data.missions.some(m => m.id === "m79"));
  assert.ok(data.missions.some(m => m.id === "m78"));
  assert.ok(data.artifacts.some(a => a.id === "a78"));
});

test("trimState count caps: missions capped, active kept, settings intact", () => {
  const s = bigState(253);
  assert.ok(needsTrim(s));
  const t = trimState(s);
  assert.ok(t.trimmed);
  assert.ok(t.data.missions.length <= STATE_CAPS.missions + 1);
  assert.ok(t.data.missions.some(m => m.status === "running"));
  assert.equal(t.data.settings.globalModelId, "keep-me");
  assert.equal(t.counts.missions.before, 253);
  assert.ok(t.bytesAfter < t.bytesBefore);
});

test("trimState size cap: oversized document shrinks under ceiling", () => {
  const s = bigState(253, 60_000); // ~15 MB of blobs
  const t = trimState(s, { maxBytes: 4_000_000 });
  assert.ok(t.bytesBefore > 4_000_000);
  assert.ok(t.bytesAfter <= 4_000_000, `bytesAfter=${t.bytesAfter}`);
  assert.equal(t.overCap, false);
  assert.ok(t.data.missions.some(m => m.status === "running"));
});

test("trimState never deletes protected work to fit; reports overCap", () => {
  const s = bigState(60, 60_000);
  for (const m of s.missions) m.status = "blocked"; // all protected
  const t = trimState(s, { maxBytes: 500_000 });
  assert.equal(t.data.missions.length, 60);
  assert.equal(t.overCap, true);
});

test("trimState is a no-op under caps", () => {
  const s = bigState(10);
  s.missionEvents = []; s.runLog = []; s.checkpoints = [];
  assert.equal(needsTrim(s), false);
  const t = trimState(s);
  assert.equal(t.trimmed, false);
  assert.equal(t.data, s);
});

test("merge does not resurrect trimmed missions above cap", () => {
  const remote = bigState(253);
  const base = structuredClone(remote);
  const local = trimState(structuredClone(remote)).data;
  const merged = mergeStates(base, local, remote);
  assert.ok(merged.missions.length <= STATE_CAPS.missions + 1, `merged=${merged.missions.length}`);
});

test("stateMaxBytes floor + env override", () => {
  assert.equal(stateMaxBytes({}), 4_000_000);
  assert.equal(stateMaxBytes({ BEAST_STATE_MAX_BYTES: "10" }), 500_000);
  assert.equal(stateMaxBytes({ BEAST_STATE_MAX_BYTES: "8000000" }), 8_000_000);
});
