// Missions — dedupe/tenancy tests (bugfix 2026-12-31).
// Regression: createMission deduped on the raw idempotency key BEFORE the
// tenancy check, so a colliding key returned another client's mission
// (cross-tenant leak) and a tenancy violation was never raised. Dedupe
// must be tenant-scoped (project > client > personal) and tenancy must
// be checked first, in both createMission and confirmMissionDedupe.
// Run: node --test modules/missions/test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../storage/backend.js";
import { Engine, missionDedupeScope, sameMissionDedupeScope } from "./backend.js";

const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };
const clientProject = (store, name) => {
  const client = store.insert("clients", { name });
  const project = store.insert("projects", { clientId: client.id, name: `${name} project`, stage: "intake", intake: {} });
  return { client, project };
};
const task = (extra = {}) => ({ factory: "code", title: "Build site", objective: "build it", ...extra });

test("missions dedupe scope: project wins, then client, then personal", () => {
  assert.equal(missionDedupeScope({ clientId: "c1", projectId: "p1" }), "project:p1");
  assert.equal(missionDedupeScope({ clientId: "c1" }), "client:c1");
  assert.equal(missionDedupeScope({}), "personal");
  assert.equal(missionDedupeScope({ clientId: "", projectId: null }), "personal");
  assert.equal(missionDedupeScope(), "personal");
  assert.ok(sameMissionDedupeScope({ projectId: "p1", clientId: "c1" }, { projectId: "p1", clientId: null }));
  assert.ok(!sameMissionDedupeScope({ clientId: "c1" }, { clientId: "c2" }));
  assert.ok(!sameMissionDedupeScope({ clientId: "c1" }, {}));
});

test("missions dedupe: same explicit key under two clients creates two missions, no leak", () => {
  const { store, engine } = fresh();
  const a = clientProject(store, "A"), b = clientProject(store, "B");
  const ma = engine.createMission(task({ clientId: a.client.id, idempotencyKey: "submit-1" }));
  const mb = engine.createMission(task({ clientId: b.client.id, idempotencyKey: "submit-1" }));
  assert.equal(ma.deduplicated, false);
  assert.equal(mb.deduplicated, false, "client B must not dedupe onto client A's mission");
  assert.notEqual(ma.mission.id, mb.mission.id);
  assert.equal(mb.mission.clientId, b.client.id);
  assert.equal(ma.mission.idempotencyScope, `client:${a.client.id}`);
  assert.equal(mb.mission.idempotencyScope, `client:${b.client.id}`);
  assert.equal(ma.mission.idempotencyKey, "submit-1", "stored key stays verbatim");
  // Each tenant still dedupes onto its OWN mission on resubmission.
  assert.equal(engine.createMission(task({ clientId: a.client.id, idempotencyKey: "submit-1" })).mission.id, ma.mission.id);
  const rb = engine.createMission(task({ clientId: b.client.id, idempotencyKey: "submit-1" }));
  assert.equal(rb.mission.id, mb.mission.id); assert.equal(rb.deduplicated, true);
  assert.equal(store.all("missions").length, 2);
});

test("missions dedupe: personal and client scopes never share a key", () => {
  const { store, engine } = fresh();
  const a = clientProject(store, "A");
  const personal = engine.createMission(task({ idempotencyKey: "k" }));
  const client = engine.createMission(task({ clientId: a.client.id, idempotencyKey: "k" }));
  assert.equal(client.deduplicated, false);
  assert.notEqual(personal.mission.id, client.mission.id);
  assert.equal(personal.mission.idempotencyScope, "personal");
  assert.equal(engine.createMission(task({ idempotencyKey: "k" })).mission.id, personal.mission.id);
  assert.equal(engine.createMission(task({ clientId: a.client.id, idempotencyKey: "k" })).mission.id, client.mission.id);
});

test("missions dedupe: same key in two projects (even same client) stays isolated per project", () => {
  const { store, engine } = fresh();
  const a = clientProject(store, "A"), b = clientProject(store, "B");
  const a2 = store.insert("projects", { clientId: a.client.id, name: "A second", stage: "intake", intake: {} });
  const m1 = engine.createMission(task({ projectId: a.project.id, idempotencyKey: "stage-1" }));
  const m2 = engine.createMission(task({ projectId: b.project.id, idempotencyKey: "stage-1" }));
  const m3 = engine.createMission(task({ projectId: a2.id, idempotencyKey: "stage-1" }));
  assert.equal(m2.deduplicated, false); assert.equal(m3.deduplicated, false);
  assert.equal(new Set([m1.mission.id, m2.mission.id, m3.mission.id]).size, 3);
  assert.equal(m1.mission.clientId, a.client.id, "client resolved from project");
  assert.equal(m2.mission.clientId, b.client.id);
  assert.equal(m3.mission.projectId, a2.id);
  // Resubmission inside the same project dedupes, with or without clientId.
  assert.equal(engine.createMission(task({ projectId: a.project.id, idempotencyKey: "stage-1" })).mission.id, m1.mission.id);
  assert.equal(engine.createMission(task({ clientId: a.client.id, projectId: a.project.id, idempotencyKey: "stage-1" })).mission.id, m1.mission.id);
  assert.equal(store.all("missions").length, 3);
});

test("missions tenancy: checked before dedupe — colliding key cannot bypass it", () => {
  const { store, engine } = fresh();
  const a = clientProject(store, "A"), b = clientProject(store, "B");
  const mb = engine.createMission(task({ projectId: b.project.id, idempotencyKey: "shared-key" })).mission;
  // Explicit-key collision + another client's project: must throw, not
  // return B's mission.
  assert.throws(
    () => engine.createMission(task({ clientId: a.client.id, projectId: b.project.id, idempotencyKey: "shared-key" })),
    /tenancy violation/);
  // Derived-key collision (same factory/title/objective on B's project).
  assert.throws(
    () => engine.createMission(task({ clientId: a.client.id, projectId: b.project.id })),
    /tenancy violation/);
  // Unknown project + colliding key: must throw, not return the dup.
  assert.throws(
    () => engine.createMission(task({ clientId: a.client.id, projectId: "no-such-project", idempotencyKey: "shared-key" })),
    /project not found/);
  assert.equal(store.all("missions").length, 1, "no mission created by refused calls");
  assert.equal(store.get("missions", mb.id).status, "queued", "B's mission untouched");
});

test("missions dedupe: derived key isolates clients with identical title/objective", () => {
  const { store, engine } = fresh();
  const a = clientProject(store, "A"), b = clientProject(store, "B");
  const ma = engine.createMission(task({ clientId: a.client.id }));
  const mb = engine.createMission(task({ clientId: b.client.id }));
  assert.equal(mb.deduplicated, false);
  assert.notEqual(ma.mission.id, mb.mission.id);
  const again = engine.createMission(task({ clientId: a.client.id }));
  assert.equal(again.mission.id, ma.mission.id); assert.equal(again.deduplicated, true);
});

test("missions dedupe: explicit key dedupes forever only inside its own tenant", () => {
  const { store, engine } = fresh();
  const a = clientProject(store, "A"), b = clientProject(store, "B");
  const ma = engine.createMission(task({ clientId: a.client.id, idempotencyKey: "done-key" })).mission;
  store.update("missions", ma.id, { status: "done" });
  // Same tenant, finished mission: explicit key still dedupes (no rerun).
  const ra = engine.createMission(task({ clientId: a.client.id, idempotencyKey: "done-key" }));
  assert.equal(ra.mission.id, ma.id); assert.equal(ra.deduplicated, true);
  // Other tenant: fresh mission, never A's finished one.
  const rb = engine.createMission(task({ clientId: b.client.id, idempotencyKey: "done-key" }));
  assert.equal(rb.deduplicated, false); assert.notEqual(rb.mission.id, ma.id);
  assert.equal(rb.mission.status, "queued");
});

test("missions dedupe: legacy mission without idempotencyScope scopes by its client/project fields", () => {
  const { store, engine } = fresh();
  const a = clientProject(store, "A"), b = clientProject(store, "B");
  const legacy = store.insert("missions", { clientId: a.client.id, projectId: null, factory: "code",
    title: "Build site", objective: "build it", status: "queued", idempotencyKey: "legacy-1",
    idempotencyExplicit: true, lease: null });
  const rb = engine.createMission(task({ clientId: b.client.id, idempotencyKey: "legacy-1" }));
  assert.equal(rb.deduplicated, false, "B must not dedupe onto A's legacy mission");
  assert.notEqual(rb.mission.id, legacy.id);
  const ra = engine.createMission(task({ clientId: a.client.id, idempotencyKey: "legacy-1" }));
  assert.equal(ra.mission.id, legacy.id); assert.equal(ra.deduplicated, true);
});

test("missions confirmDedupe: cross-client same key neither returns nor supersedes the other tenant", async () => {
  const { store, engine } = fresh();
  const a = clientProject(store, "A"), b = clientProject(store, "B");
  const ma = engine.createMission(task({ clientId: a.client.id, idempotencyKey: "race-1" })).mission;
  const mb = engine.createMission(task({ clientId: b.client.id, idempotencyKey: "race-1" })).mission;
  const rb = await engine.confirmMissionDedupe(mb.id);
  assert.equal(rb.confirmed, true); assert.equal(rb.deduplicated, false);
  assert.equal(rb.mission.id, mb.id, "B confirms its own mission, not A's earlier one");
  assert.equal(store.get("missions", ma.id).status, "queued", "A's mission not superseded");
  assert.equal(store.get("missions", mb.id).status, "queued");
  const ra = await engine.confirmMissionDedupe(ma.id);
  assert.equal(ra.confirmed, true); assert.equal(ra.mission.id, ma.id);
  assert.equal(store.get("missions", mb.id).status, "queued", "B's mission not superseded");
});

test("missions confirmDedupe: same-tenant loser still superseded, other tenant untouched", async () => {
  const { store, engine } = fresh();
  const a = clientProject(store, "A"), b = clientProject(store, "B");
  const ma = engine.createMission(task({ clientId: a.client.id, idempotencyKey: "race-2" })).mission;
  const mb = engine.createMission(task({ clientId: b.client.id, idempotencyKey: "race-2" })).mission;
  // Cross-instance duplicate inside tenant A only, created earlier.
  const earlier = store.insert("missions", { clientId: a.client.id, projectId: null, factory: "code",
    title: "Build site", objective: "build it", status: "queued", idempotencyKey: "race-2",
    idempotencyExplicit: true, lease: null });
  earlier.createdAt = new Date(Date.now() - 5000).toISOString();
  const r = await engine.confirmMissionDedupe(ma.id);
  assert.equal(r.confirmed, false); assert.equal(r.deduplicated, true);
  assert.equal(r.mission.id, earlier.id, "earliest same-tenant mission survives");
  assert.equal(store.get("missions", ma.id).status, "superseded");
  assert.equal(store.get("missions", mb.id).status, "queued", "other tenant never a victim");
});

test("missions confirmDedupe: keyless mission is confirmed, never grouped with other keyless missions", async () => {
  const { store, engine } = fresh();
  const m1 = store.insert("missions", { factory: "code", title: "One", objective: "x", status: "queued", lease: null });
  const m2 = store.insert("missions", { factory: "code", title: "Two", objective: "y", status: "queued", lease: null });
  const r = await engine.confirmMissionDedupe(m2.id);
  assert.equal(r.confirmed, true); assert.equal(r.mission.id, m2.id);
  assert.equal(store.get("missions", m1.id).status, "queued");
  assert.equal(store.get("missions", m2.id).status, "queued");
});
