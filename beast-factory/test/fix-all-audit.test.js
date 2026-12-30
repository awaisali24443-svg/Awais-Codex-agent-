// Fix-all round (ChatGPT real-code audit BF-01..BF-14) regression tests.
import test from "node:test";
import assert from "node:assert/strict";
import { Store, mergeStates, emptyState } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { claimDedupe } from "../modules/whatsapp/backend.js";
import { registerArtifact } from "../modules/evidence/backend.js";
import { createApp, httpStatusForError } from "../src/server.js";

const clone = (v) => JSON.parse(JSON.stringify(v));
async function withServer(app, fn) {
  await new Promise((r) => app.server.listen(0, r));
  try { return await fn(`http://127.0.0.1:${app.server.address().port}`); }
  finally { app.server.close(); }
}

test("BF-01 concurrent claims: first claim wins merge, loser token rejected", async () => {
  const base = emptyState();
  const mk = () => { const s = new Store(null); s.data = clone(base); return s; };
  const s0 = mk(), e0 = new Engine(s0);
  const { mission } = e0.createMission({ factory: "code", title: "Race", objective: "one winner" });
  base.missions = clone(s0.data.missions); base.runLog = clone(s0.data.runLog);
  const sA = mk(), sB = mk();
  const claimA = new Engine(sA).claimMission(mission.id, "worker-a");
  const claimB = new Engine(sB).claimMission(mission.id, "worker-b");
  claimA.lease.claimedAt = 1000; claimB.lease.claimedAt = 2000;
  const merged = mergeStates(base, sB.data, sA.data); // B merges onto A
  const winner = merged.missions.find((m) => m.id === mission.id);
  assert.equal(winner.lease.token, claimA.lease.token);
  const sC = mk(); sC.data = merged;
  assert.equal(await new Engine(sC).confirmClaim(mission.id, claimB.lease.token), null);
  assert.ok(await new Engine(sC).confirmClaim(mission.id, claimA.lease.token));
});

test("BF-02 quota: parallel reserve dedupes, phases reserved->dispatched->spent", () => {
  const store = new Store(null), engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "research", title: "Q", objective: "quota" });
  const r1 = engine.reserveQuota(mission, {});
  const r2 = engine.reserveQuota(mission, {});
  assert.equal(r2.reused, true);
  assert.equal(store.all("quotaLedger").length, 1);
  engine.dispatchQuota(mission);
  assert.equal(store.all("quotaLedger")[0].status, "dispatched");
  assert.equal(engine.reserveQuota(mission, {}).reused, true, "dispatched crash-resume reuses");
  engine.spendQuota(mission);
  assert.equal(store.all("quotaLedger")[0].status, "spent");
  assert.equal(store.all("quotaLedger")[0].phase, "confirmed");
  // duplicate rows from concurrent instances merge to one
  const base = emptyState();
  const local = clone(base), remote = clone(base);
  const row = { id: "a", missionId: mission.id, idempotencyKey: `quota:${mission.id}:req1`, status: "reserved", units: 1, lane: "workhorse", day: "2026-12-26" };
  local.quotaLedger = [{ ...row, id: "b", status: "spent" }];
  remote.quotaLedger = [row];
  const merged = mergeStates(base, local, remote);
  assert.equal(merged.quotaLedger.length, 1);
  assert.equal(merged.quotaLedger[0].status, "spent");
  assert.equal(r1.requestNumber, 1);
});

test("BF-03 same-record different-field concurrent edits both survive", () => {
  const base = emptyState();
  base.missions = [{ id: "m1", status: "running", title: "T", voiceNotes: [], requests: [], requestCount: 0, checkpoint: null, updatedAt: "2026-12-26T00:00:00Z" }];
  const local = clone(base), remote = clone(base);
  local.missions[0].voiceNotes = [{ id: "n1", transcript: "hello" }];
  local.missions[0].updatedAt = "2026-12-26T01:00:00Z";
  remote.missions[0].status = "verify";
  remote.missions[0].checkpoint = { stage: "evidence-validated", at: "2026-12-26T02:00:00Z" };
  remote.missions[0].requestCount = 1;
  const merged = mergeStates(base, local, remote);
  const m = merged.missions[0];
  assert.equal(m.status, "verify");
  assert.equal(m.voiceNotes.length, 1);
  assert.equal(m.checkpoint.stage, "evidence-validated");
  assert.equal(m.requestCount, 1);
});

test("BF-04 whatsapp dedupe separate from trimmed history", () => {
  const store = new Store(null);
  assert.equal(claimDedupe(store, "cloud:wamid.1"), true);
  assert.equal(claimDedupe(store, "cloud:wamid.1"), false);
  store.data.whatsappMessages = []; // history trimmed away
  assert.equal(claimDedupe(store, "cloud:wamid.1"), false, "replay still blocked");
});

test("BF-05/09 http errors, login fail-closed in prod, minimal healthz", async () => {
  assert.equal(httpStatusForError(new Error("mission not found")), 404);
  assert.equal(httpStatusForError(new Error("illegal transition done -> queued")), 409);
  assert.equal(httpStatusForError(new Error("quota cap: brain")), 429);
  assert.equal(httpStatusForError(new Error("Postgres unreachable")), 503);
  assert.equal(httpStatusForError(new Error("something exploded")), 500);
  // Step 1 login 2026-12-30: production without key fails closed.
  const app = createApp({ store: new Store(null), env: { VERCEL: "1", BEAST_MOCK: "1" } });
  await withServer(app, async (base) => {
    const pub = await (await fetch(base + "/healthz")).json();
    assert.deepEqual(pub, { ok: true, service: "beast-factory", skillRegistryLoaded: 25 }, "healthz liveness only, no diagnostics leak");
    const st = await fetch(base + "/api/state");
    assert.equal(st.status, 503, "prod without BEAST_ACCESS_KEY: state refused, never open");
    assert.ok(st.headers.get("x-request-id"));
  });
});

test("BF-11 artifact registry versioned hash parent + download endpoint", async () => {
  const store = new Store(null);
  const a1 = registerArtifact(store, { name: "app.js", content: "v1", missionId: "m1", factory: "code" });
  const a2 = registerArtifact(store, { name: "app.js", content: "v2 longer", missionId: "m1", factory: "code" });
  assert.equal(a2.version, 2); assert.equal(a2.parentId, a1.id);
  assert.match(a2.sha256, /^[0-9a-f]{64}$/); assert.notEqual(a1.sha256, a2.sha256);
  const app = createApp({ store, env: { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" } });
  await withServer(app, async (base) => {
    const H = { "x-access-key": "k" };
    const list = await (await fetch(base + "/api/artifacts", { headers: H })).json();
    assert.equal(list.artifacts.length, 2);
    assert.equal(list.artifacts[0].content, undefined, "list is metadata only");
    const dl = await fetch(`${base}/api/artifacts/${a2.id}/download`, { headers: H });
    assert.equal(dl.status, 200); assert.equal(await dl.text(), "v2 longer");
    assert.equal(dl.headers.get("x-artifact-sha256"), a2.sha256);
    assert.equal((await fetch(`${base}/api/artifacts/${a2.id}/download`)).status, 401, "download needs login");
  });
});

test("BF-13/14 factory descriptor integrated, safeUrl, caps", async () => {
  const { readFileSync } = await import("node:fs");
  const appJs = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  // Clean front: no specialist panel / skills page to load; every URL
  // rendered into href still goes through safeUrl (https only).
  assert.ok(!appJs.includes("loadFactoryPanel"), "no specialist panel on clean front");
  assert.match(appJs, /safeUrl\(p\.github\.url\)/);
  assert.match(appJs, /safeUrl\(p\.github\.pr\.url\)/);
  assert.ok(!appJs.includes('href="${esc(s.url)}"'));
  assert.ok(!appJs.includes('href="${esc(p.github.url)}"'), "github url never raw in href");
  const store = new Store(null);
  for (let i = 0; i < 1005; i++) store.insert("checkpoints", { missionId: "m", stage: `s${i}` });
  assert.equal(store.all("checkpoints").length, 1000);
});
