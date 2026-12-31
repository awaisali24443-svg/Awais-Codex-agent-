// integration-3: planner pre-dedupe scope filter (routes-missions.js) +
// storage merge dedupe grouping by scope+key (modules/storage/merge.js).
// Residuals from BUGFIX-4 (bugfix4-03 missions dedupe/tenancy): createMission
// and confirmMissionDedupe were tenant-scoped (project > client > personal),
// but the planner route's pre-dedupe and mergeStates' dedupeMissions still
// matched the raw idempotencyKey globally.
import test from "node:test";
import assert from "node:assert/strict";
import { Store, mergeStates, emptyState } from "../modules/storage/backend.js";
import { createApp } from "../src/server.js";

const H = { "x-access-key": "k", "content-type": "application/json" };
async function serve() {
  const store = new Store(null);
  const app = createApp({ store, env: { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" } });
  await new Promise((r) => app.server.listen(0, r));
  return { ...app, store, base: `http://127.0.0.1:${app.server.address().port}`,
    close: () => { app.stopSupervisor?.(); app.server.close(); } };
}
const post = (base, body) =>
  fetch(base + "/api/missions", { method: "POST", headers: H, body: JSON.stringify(body) });

test("integration-3 planner pre-dedupe: explicit key only dedupes within its scope", async () => {
  const app = await serve();
  try {
    // Planner path (no projectId, plan not false), explicit key, client c1.
    const body = { factory: "main-office", title: "Shop site",
      objective: "Build a website for my shop", idempotencyKey: "shared-key-1" };
    const c1 = await post(app.base, { ...body, clientId: "c1" });
    assert.equal(c1.status, 201);
    const c1Body = await c1.json();
    assert.equal(c1Body.deduplicated, false);

    // Same explicit key, different client: previously the raw-key
    // pre-dedupe returned c1's mission (cross-client leak). Now a
    // distinct mission in c2's scope.
    const c2 = await post(app.base, { ...body, clientId: "c2" });
    assert.equal(c2.status, 201);
    const c2Body = await c2.json();
    assert.equal(c2Body.deduplicated, false);
    assert.notEqual(c2Body.mission.id, c1Body.mission.id);
    assert.equal(app.store.get("missions", c2Body.mission.id).clientId, "c2");

    // Same key, personal scope: also distinct.
    const personal = await post(app.base, body);
    assert.equal(personal.status, 201);
    const personalBody = await personal.json();
    assert.equal(personalBody.deduplicated, false);
    assert.notEqual(personalBody.mission.id, c1Body.mission.id);
    assert.notEqual(personalBody.mission.id, c2Body.mission.id);

    // Same key, same scope (c1): still dedupes onto c1's mission.
    const c1Again = await post(app.base, { ...body, clientId: "c1" });
    assert.equal(c1Again.status, 200);
    const c1AgainBody = await c1Again.json();
    assert.equal(c1AgainBody.deduplicated, true);
    assert.equal(c1AgainBody.mission.id, c1Body.mission.id);

    // A project-scoped mission holding the key does not dedupe a
    // client-scoped planner submission (project > client, matching
    // createMission/confirmMissionDedupe), even for the same client.
    app.store.insert("missions", { factory: "code", title: "Proj", objective: "x",
      status: "queued", clientId: "c1", projectId: "p1",
      idempotencyKey: "proj-key-1", idempotencyExplicit: true, lease: null });
    const clientScoped = await post(app.base,
      { ...body, title: "Other", clientId: "c1", idempotencyKey: "proj-key-1" });
    assert.equal(clientScoped.status, 201);
    assert.equal((await clientScoped.json()).deduplicated, false);
  } finally { app.close(); }
});

const mission = (id, over = {}) => ({ id, title: id, status: "queued",
  idempotencyKey: "K", idempotencyExplicit: true, lease: null,
  clientId: null, projectId: null,
  createdAt: "2026-12-31T00:00:00.000Z", updatedAt: "2026-12-31T00:00:00.000Z", ...over });
function mergedMissions(rows) {
  const remote = emptyState(); remote.missions = rows;
  return mergeStates(emptyState(), emptyState(), remote).missions;
}

test("integration-3 storage merge: same key in different scopes is never superseded", () => {
  const out = mergedMissions([
    mission("m-c1", { clientId: "c1" }),
    mission("m-c2", { clientId: "c2", createdAt: "2026-12-31T00:01:00.000Z" }),
    mission("m-personal", { createdAt: "2026-12-31T00:02:00.000Z" }),
    // Same client as m-c1 but project-scoped: a different scope.
    mission("m-proj", { clientId: "c1", projectId: "p1", createdAt: "2026-12-31T00:03:00.000Z" }),
  ]);
  assert.equal(out.length, 4);
  for (const m of out) {
    assert.equal(m.status, "queued", `${m.id} must not be superseded by another scope's key`);
    assert.equal(m.supersededBy, undefined);
  }

  // Explicit-key dedupe-forever must not cross scopes either: c1's done
  // mission does not supersede c2's queued mission with the same key.
  const out2 = mergedMissions([
    mission("m-done", { clientId: "c1", status: "done" }),
    mission("m-queued", { clientId: "c2", createdAt: "2026-12-31T00:01:00.000Z" }),
  ]);
  assert.equal(out2.find((m) => m.id === "m-queued").status, "queued");
  assert.equal(out2.find((m) => m.id === "m-done").status, "done");
});

test("integration-3 storage merge: same scope+key still dedupes (earliest survives)", () => {
  const out = mergedMissions([
    mission("m-first", { clientId: "c1" }),
    mission("m-dup", { clientId: "c1", createdAt: "2026-12-31T00:01:00.000Z" }),
    mission("m-other-scope", { clientId: "c2", createdAt: "2026-12-31T00:02:00.000Z" }),
  ]);
  assert.equal(out.find((m) => m.id === "m-first").status, "queued");
  const dup = out.find((m) => m.id === "m-dup");
  assert.equal(dup.status, "superseded");
  assert.equal(dup.supersededBy, "m-first");
  assert.equal(out.find((m) => m.id === "m-other-scope").status, "queued");

  // Personal scope duplicates still dedupe too.
  const out2 = mergedMissions([
    mission("p-first"),
    mission("p-dup", { createdAt: "2026-12-31T00:01:00.000Z" }),
  ]);
  assert.equal(out2.find((m) => m.id === "p-dup").status, "superseded");
  assert.equal(out2.find((m) => m.id === "p-dup").supersededBy, "p-first");
});
