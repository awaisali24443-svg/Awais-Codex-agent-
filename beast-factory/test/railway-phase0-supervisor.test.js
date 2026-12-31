import { test } from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../modules/storage/backend.js";
import { Engine, runningWorkCount } from "../modules/missions/backend.js";
import { archiveStaleRoots, selectSupervisorCandidate, isStaleSandbox } from "../modules/supervisor/backend.js";
import { runOrchestration } from "../modules/orchestration/backend.js";
import { createApp } from "../src/server.js";
import { compliantShell } from "./compliant-page.js";

const appJs = readAppJs();
const serverJs = ["../src/server/supervisor.js", "../src/server/routes-missions.js", "../src/server/boot.js"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");

test("supervisor: stale old roots archived, fresh root kept and selected first", () => {
  const store = new Store(null), engine = new Engine(store), now = Date.now();
  const old = [];
  for (let i = 0; i < 3; i++) {
    const { mission } = engine.createMission({ factory: "main-office", title: `old ${i}`, objective: "build" });
    const at = new Date(now - 3600000).toISOString();
    store.update("missions", mission.id, { status: "running", statusAt: at,
      lease: { owner: `old:${i}`, token: "t", claimedAt: now - 3600000, heartbeatAt: now - 3600000, expiresAt: now + 600000 } });
    Object.assign(store.get("missions", mission.id), { createdAt: at, updatedAt: at });
    old.push(mission.id);
  }
  const { mission: fresh } = engine.createMission({ factory: "main-office", title: "fresh", objective: "build fresh" });
  store.update("missions", fresh.id, { submission: { state: "planning", at: new Date(now - 70000).toISOString(), attempt: 1, maxAttempts: 2 } });
  assert.deepEqual(archiveStaleRoots(store, { now }).sort(), old.sort());
  assert.equal(store.get("missions", fresh.id).status, "queued");
  assert.ok(old.every((id) => store.get("missions", id).archivedAt && store.get("missions", id).status === "superseded"));
  const cand = selectSupervisorCandidate(store.all("missions"), { now });
  assert.equal(cand.mission.id, fresh.id); assert.equal(cand.reason, "stale_planning");
});

test("claim cap: stale sandbox poll does not count as live worker", () => {
  const store = new Store(null), engine = new Engine(store), now = Date.now();
  for (let i = 0; i < 3; i++) {
    const { mission } = engine.createMission({ factory: "code", title: `sandbox ${i}`, objective: "build" });
    store.update("missions", mission.id, { status: "running",
      lease: { owner: "w", token: "t", claimedAt: now, heartbeatAt: now, expiresAt: now + 600000 },
      antigravity: { interactionId: `int-${i}`, status: "running", lastPolledAt: new Date(now - 120000).toISOString() } });
    assert.equal(isStaleSandbox(store.get("missions", mission.id), now), true);
  }
  assert.equal(runningWorkCount(store.all("missions"), now), 0);
});

test("orchestration: stale sandbox child is reused/polled, no orphan child", async () => {
  const store = new Store(null), engine = new Engine(store);
  const { mission: root } = engine.createMission({ factory: "main-office", title: "Fresh", objective: "build landing page" });
  const { mission: child } = engine.createMission({ factory: "code", title: "Step 1 Build", objective: "build",
    parentMissionId: root.id, rootMissionId: root.id });
  store.update("missions", child.id, { status: "running", requestCount: 1,
    lease: { owner: "old", token: "t", claimedAt: Date.now() - 300000, heartbeatAt: Date.now() - 300000, expiresAt: Date.now() - 1000 },
    antigravity: { interactionId: "int-stale", status: "running", polls: 3, lastPolledAt: new Date(Date.now() - 180000).toISOString() } });
  store.update("missions", root.id, { status: "running",
    plan: { planner: { used: "hydrogen" }, summary: "s", steps: [
      { n: 1, title: "Build", owner: "code", detail: "build", check: "exists" },
      { n: 2, title: "Verify", owner: "qa", detail: "verify", check: "ok" }], checks: [], risks: [], skills: [] },
    orchestration: { state: "running", startedAtMs: Date.now(), activeMs: 0, modelCalls: 1, repairs: 0, skillsLoaded: [], history: [],
      budget: { maxModelCalls: 25, maxWallMs: 1800000, maxRepairs: 12, maxCostUsd: 1 },
      steps: [
        { n: 1, title: "Build", owner: "code", detail: "build", check: "exists", dependsOn: [], status: "running", attempts: 1, childMissionId: child.id, loadedSkills: [], artifacts: [], artifactBodies: [] },
        { n: 2, title: "Verify", owner: "qa", detail: "verify", check: "ok", dependsOn: [1], status: "pending", attempts: 0, childMissionId: null, loadedSkills: [], artifacts: [], artifactBodies: [] }] } });
  const before = store.all("missions").length;
  let polledId = null;
  const runMission = async (eng, claimed) => {
    polledId ||= claimed.id;
    eng.completeToVerify(claimed.id, claimed.lease.owner,
      { status: "done", summary: "ok", artifacts: [{ name: "index.html", content: compliantShell({ title: "Chai Dhaba", objective: "chai dhaba landing page",
        sections: `<section id="menu"><h2>Menu</h2><ul><li>Doodh Patti Rs 80</li><li>Paratha Rs 60</li><li>Anda Rs 50</li></ul></section>` }) }], evidence: ["proof"], risks: [], next: "none", skills_applied: [] },
      claimed.lease.token);
    return { ok: true };
  };
  const r = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" } });
  assert.equal(polledId, child.id, "same sandbox child resumed");
  assert.equal(store.all("missions").filter((m) => m.parentMissionId === root.id && m.factory === "code").length, 1);
  assert.ok(store.all("missions").length <= before + 1, "only QA child may be new");
  assert.ok(["done","running"].includes(r.state), JSON.stringify(r)); if (r.state !== "done") { const r2 = await runOrchestration(engine, root.id, { runMission, env: { BEAST_MOCK: "1" } }); assert.equal(r2.state, "done", JSON.stringify(r2)); }
});

test("railway async submit: 202 saved card, server tick plans+runs without tab", async () => {
  const store = new Store(null);
  const app = createApp({ store, env: { BEAST_MOCK: "1", BEAST_ASYNC_SUBMIT: "1" } });
  await new Promise((r) => app.server.listen(0, r));
  try {
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const res = await fetch(`${base}/api/missions`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ factory: "main-office", title: "Chai", objective: "Build chai dhaba landing page", idempotencyKey: "railway-test-1" }) });
    assert.equal(res.status, 202);
    const body = await res.json();
    assert.equal(body.accepted, true); assert.equal(body.mission.submission.state, "planning");
    // Tick may already be running from submit; call until terminal window.
    for (let i = 0; i < 8; i++) {
      await app.supervisorTick();
      const m = store.get("missions", body.mission.id);
      if (["verify", "done", "blocked"].includes(m.status)) break;
    }
    const after = store.get("missions", body.mission.id);
    assert.equal(after.status, "verify", JSON.stringify(after.orchestration?.steps?.map((s) => [s.owner, s.status, s.error])));
    assert.ok(after.plan?.steps?.length >= 3);
  } finally { app.stopSupervisor(); app.server.close(); }
});

test("UI/server: timeout reconciles, supervisor starts on long-lived process", () => {
  assert.match(appJs, /m\.idempotencyKey === row\.id/);
  assert.match(appJs, /No need to tap again/);
  assert.match(appJs, /is still working — no tap needed/);
  assert.match(serverJs, /startSupervisor\(\)/);
  assert.match(serverJs, /BEAST_ASYNC_SUBMIT/);
  assert.match(serverJs, /archiveStaleRoots/);
});
