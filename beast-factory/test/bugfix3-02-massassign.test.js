// bugfix3-02: mass assignment / validation / async-submit stranding in
// routes-missions.js + routes-projects.js (bugs-2 H2, M1, M9, L9, L10).
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { createApp } from "../src/server.js";
import { missionCreateInput } from "../src/server/routes-missions.js";
import { projectCreateInput } from "../src/server/routes-projects.js";

const H = { "x-access-key": "k", "content-type": "application/json" };
async function serve(env = { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" }) {
  const store = new Store(null);
  const app = createApp({ store, env });
  await new Promise((r) => app.server.listen(0, r));
  return { ...app, store, base: `http://127.0.0.1:${app.server.address().port}`,
    close: () => { app.stopSupervisor?.(); app.server.close(); } };
}
const post = (base, path, body, headers = H) =>
  fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });

const FORGED_MISSION = {
  id: "forged-id", status: "done", lease: { owner: "x", token: "t" },
  parentMissionId: "p1", rootMissionId: "r1", serviceRequestId: "s1",
  teamDepth: 9, teamService: "svc",
  submission: { state: "done" }, budget: { maxModelCalls: 9999 },
  approved: true, attempts: 99, evidence: { summary: "fake" },
  estimate: 0, lane: "free", voiceNotes: [{ dataUrl: "data:audio/x" }],
};

test("bugfix3-02 unit: missionCreateInput allowlists and validates", () => {
  const { input, error } = missionCreateInput({
    factory: "code", title: "T", objective: "O", context: "c",
    kind: "task", clientId: " client-1 ", idempotencyKey: " key-1 ",
    ...FORGED_MISSION });
  assert.equal(error, undefined);
  assert.deepEqual(Object.keys(input).sort(),
    ["clientId", "context", "factory", "idempotencyKey", "kind", "modelId", "objective", "projectId", "title"]);
  assert.equal(input.clientId, "client-1");
  assert.equal(input.idempotencyKey, "key-1");
  assert.equal(input.projectId, null);
  // Validation: object clientId (L9 "[object Object]" dedupe collisions),
  // non-boolean plan, unknown kind/factory/model, oversize ids.
  assert.match(missionCreateInput({ title: "T", objective: "O", clientId: {} }).error, /bad clientId/);
  assert.match(missionCreateInput({ title: "T", objective: "O", clientId: "x".repeat(201) }).error, /bad clientId/);
  assert.match(missionCreateInput({ title: "T", objective: "O", projectId: 42 }).error, /bad projectId/);
  assert.match(missionCreateInput({ title: "T", objective: "O", plan: "false" }).error, /plan must be/);
  assert.match(missionCreateInput({ title: "T", objective: "O", kind: "root" }).error, /unknown mission kind/);
  assert.match(missionCreateInput({ factory: {}, title: "T", objective: "O" }).error, /unknown factory/);
  assert.match(missionCreateInput({ title: "T", objective: "O", modelId: "nope-9000" }).error, /unknown model/);
  assert.match(missionCreateInput({ title: "T", objective: "O", context: {} }).error, /context must be text/);
});

test("bugfix3-02 unit: projectCreateInput allowlists incl. nested intake", () => {
  const { input, error } = projectCreateInput({
    clientName: "Acme", business: "Bakery", contact: "a@b.c", projectName: "Site",
    id: "forged", stage: "handover", spec: { x: 1 }, github: { owner: "evil", repo: "r" },
    kind: "studio", rootMissionId: "r1", clientId: "c1",
    intake: { features: ["Menu"], later: [], users: [], notes: "n", evil: "x".repeat(5000) } });
  assert.equal(error, undefined);
  assert.deepEqual(Object.keys(input).sort(),
    ["business", "clientName", "contact", "intake", "projectName"]);
  assert.deepEqual(Object.keys(input.intake).sort(), ["features", "later", "notes", "users"]);
  assert.match(projectCreateInput({ clientName: {}, projectName: "P" }).error, /clientName must be text/);
  assert.match(projectCreateInput({ clientName: "A" }).error, /projectName is required/);
  assert.match(projectCreateInput({ clientName: "A", projectName: "P", intake: [] }).error, /intake must be an object/);
  assert.match(projectCreateInput({ clientName: "A", projectName: "P", business: 7 }).error, /business must be text/);
});

test("bugfix3-02 HTTP: forged mission fields never reach the stored mission (direct + planned)", async () => {
  const app = await serve();
  try {
    const direct = await post(app.base, "/api/missions",
      { factory: "code", title: "Direct", objective: "build it", plan: false, ...FORGED_MISSION });
    assert.equal(direct.status, 201);
    const dm = app.store.get("missions", (await direct.json()).mission.id);
    assert.notEqual(dm.id, "forged-id");
    assert.equal(dm.status, "queued");
    assert.equal(dm.lease, null);
    assert.equal(dm.parentMissionId, null);
    assert.equal(dm.rootMissionId, null);
    assert.equal(dm.serviceRequestId, null);
    assert.equal(dm.teamDepth, 0);
    assert.equal(dm.teamService, null);
    assert.equal(dm.plan, undefined);
    assert.equal(dm.submission, undefined);
    assert.equal(dm.attempts, 0);
    assert.equal(dm.estimate, 1);
    assert.notEqual(dm.budget.maxModelCalls, 9999);
    assert.deepEqual(dm.voiceNotes, []);

    const planned = await post(app.base, "/api/missions",
      { factory: "main-office", title: "Planned shop", objective: "Build a website for my shop",
        idempotencyKey: "planned-forge-1", ...FORGED_MISSION });
    assert.equal(planned.status, 201);
    const pm = app.store.get("missions", (await planned.json()).mission.id);
    assert.equal(pm.status, "queued");
    assert.equal(pm.parentMissionId, null);
    assert.equal(pm.rootMissionId, null);
    assert.ok(pm.plan?.steps?.length >= 3, "server-generated plan, not the forged one");
    assert.notEqual(pm.submission?.state, "done");

    // A forged plan object collides with the plan control flag: 400,
    // never stored as the mission's plan.
    assert.equal((await post(app.base, "/api/missions",
      { factory: "code", title: "X", objective: "y", plan: { steps: [] } })).status, 400);
    // Object clientId is a 400 now, not a "[object Object]" dedupe key.
    const badClient = await post(app.base, "/api/missions",
      { factory: "code", title: "X", objective: "y", plan: false, clientId: { id: 1 } });
    assert.equal(badClient.status, 400);
  } finally { app.close(); }
});

test("bugfix3-02 HTTP: derived-key resubmit after terminal creates fresh; explicit key dedupes forever", async () => {
  const app = await serve();
  try {
    const body = { factory: "main-office", title: "Bakery site", objective: "Build a website for my bakery" };
    const first = await (await post(app.base, "/api/missions", body)).json();
    app.store.update("missions", first.mission.id, { status: "done" });
    // Same task, extra internal whitespace: normalized derived key finds
    // the terminal mission and creates a FRESH one instead of returning
    // the dead card forever (L9).
    const again = await post(app.base, "/api/missions",
      { ...body, title: "Bakery   site", objective: "Build  a website for my bakery" });
    assert.equal(again.status, 201);
    const againBody = await again.json();
    assert.equal(againBody.deduplicated, false);
    assert.notEqual(againBody.mission.id, first.mission.id);
    // While the fresh one is active, resubmission dedupes onto it.
    const third = await (await post(app.base, "/api/missions", body)).json();
    assert.equal(third.deduplicated, true);
    assert.equal(third.mission.id, againBody.mission.id);

    // Explicit idempotency key: same submission returns its mission even
    // after it finished (true idempotency, defined semantics).
    const keyed = { factory: "code", title: "Keyed", objective: "do it", plan: false, idempotencyKey: "explicit-1" };
    const k1 = await (await post(app.base, "/api/missions", keyed)).json();
    app.store.update("missions", k1.mission.id, { status: "done" });
    const k2 = await (await post(app.base, "/api/missions", keyed)).json();
    assert.equal(k2.deduplicated, true);
    assert.equal(k2.mission.id, k1.mission.id);
  } finally { app.close(); }
});

test("bugfix3-02 HTTP: async submit does not strand when supervisor is off (M1); still acks when available", async () => {
  // Production + BEAST_SUPERVISOR=off: previously 202 "supervisor is
  // planning" with no supervisor ever running. Now plans inline.
  const off = await serve({ BEAST_ACCESS_KEY: "k", NODE_ENV: "production",
    BEAST_SUPERVISOR: "off", BEAST_ASYNC_SUBMIT: "1" });
  try {
    const r = await post(off.base, "/api/missions",
      { factory: "main-office", title: "Clinic site", objective: "Build a website for my clinic",
        idempotencyKey: "async-off-1" });
    assert.equal(r.status, 201, "planned inline, not stranded behind a 202");
    const body = await r.json();
    assert.ok(body.plan?.steps?.length >= 3);
    const m = off.store.get("missions", body.mission.id);
    assert.notEqual(m.submission?.state, "planning");
  } finally { off.close(); }

  // Supervisor available (long-lived, not off): async ack preserved.
  const on = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", BEAST_ASYNC_SUBMIT: "1" });
  try {
    const r = await post(on.base, "/api/missions",
      { factory: "main-office", title: "Chai site", objective: "Build a website for my chai dhaba",
        idempotencyKey: "async-on-1" });
    assert.equal(r.status, 202);
    assert.equal((await r.json()).accepted, true);
  } finally { on.close(); }
});

test("bugfix3-02 HTTP: run-next rejects malformed selectors instead of running something else", async () => {
  const app = await serve();
  try {
    for (const [body, pattern] of [
      [{ missionId: { id: "x" } }, /bad missionId/],
      [{ missionId: 123 }, /bad missionId/],
      [{ projectId: ["p"] }, /bad projectId/],
      [{ factory: "no-such-factory" }, /unknown factory/],
      [{ factory: {} }, /unknown factory/],
      [{ manual: "true" }, /manual must be/],
      [{ idempotencyKey: {} }, /bad idempotencyKey/],
    ]) {
      const r = await post(app.base, "/api/run-next", body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match((await r.json()).error, pattern);
    }
    const ok = await post(app.base, "/api/run-next", {});
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).reason, "queue_empty");
  } finally { app.close(); }
});

test("bugfix3-02 HTTP: forged project fields stripped; create idempotency covers full input", async () => {
  const app = await serve();
  try {
    const payload = { clientName: "Acme", business: "Bakery", projectName: "Site",
      intake: { features: "Menu, Orders", evil: "junk" },
      id: "forged", stage: "handover", spec: { approved: true },
      github: { owner: "evil", repo: "r", branch: "main" }, kind: "studio",
      rootMissionId: "r1", clientId: "someone-else", idempotencyKey: "proj-1" };
    const r = await post(app.base, "/api/projects", payload);
    assert.equal(r.status, 201);
    const { client, project } = await r.json();
    const stored = app.store.get("projects", project.id);
    assert.notEqual(stored.id, "forged");
    assert.equal(stored.stage, "intake");
    assert.equal(stored.spec, null);
    assert.equal(stored.github, undefined);
    assert.equal(stored.kind, undefined);
    assert.equal(stored.rootMissionId, undefined);
    assert.equal(stored.clientId, client.id);
    assert.deepEqual(Object.keys(stored.intake).sort(), ["features", "later", "notes", "users"]);

    const replay = await post(app.base, "/api/projects", payload);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).project.id, project.id);
    // Same key, different business: mismatch, not a silent replay.
    const mismatch = await post(app.base, "/api/projects", { ...payload, business: "Other" });
    assert.equal(mismatch.status, 409);

    assert.equal((await post(app.base, "/api/projects",
      { clientName: {}, projectName: "P" })).status, 400);
    assert.equal((await post(app.base, "/api/projects",
      { clientName: "A", projectName: "P", intake: "features" })).status, 400);
  } finally { app.close(); }
});

test("bugfix3-02 HTTP: project sub-routes validate + dedupe (M9/L10)", async () => {
  const app = await serve();
  try {
    const { project } = await (await post(app.base, "/api/projects",
      { clientName: "Acme", projectName: "Site", intake: { features: ["Menu"] } })).json();
    const pid = project.id;

    // Strict booleans: "false" must not step/auto-approve/submit.
    for (const [path, body] of [
      [`/api/projects/${pid}/run-pipeline`, { step: "false" }],
      [`/api/projects/${pid}/run-pipeline`, { autoApprove: "false" }],
      [`/api/projects/${pid}/repo-edit`, { edits: [], approved: "false" }],
      [`/api/projects/${pid}/pr-review`, { submit: "false", approved: true }],
      [`/api/projects/${pid}/github-push`, { dryRun: "true" }],
    ]) assert.equal((await post(app.base, path, body)).status, 400, path);

    // Repo-edit shape validation before any GitHub call.
    assert.equal((await post(app.base, `/api/projects/${pid}/repo-edit`,
      { edits: "x" })).status, 400);
    assert.equal((await post(app.base, `/api/projects/${pid}/repo-edit`,
      { edits: [{ path: "a.js", content: "x" }], message: {} })).status, 400);

    // Change-request validation + idempotent replay (one CR, 2 missions).
    assert.equal((await post(app.base, `/api/projects/${pid}/change-requests`,
      { kind: "root", detail: "x" })).status, 400);
    assert.equal((await post(app.base, `/api/projects/${pid}/change-requests`,
      { kind: "bug", detail: {} })).status, 400);
    const crBody = { kind: "bug", detail: "Menu page broken", idempotencyKey: "cr-1" };
    const cr1 = await post(app.base, `/api/projects/${pid}/change-requests`, crBody);
    assert.equal(cr1.status, 201);
    const cr1Body = await cr1.json();
    const missionsAfterCr = app.store.all("missions").length;
    const cr2 = await post(app.base, `/api/projects/${pid}/change-requests`, crBody);
    assert.equal(cr2.status, 200);
    assert.equal((await cr2.json()).changeRequest.id, cr1Body.changeRequest.id);
    assert.equal(app.store.all("missions").length, missionsAfterCr, "no duplicate CR missions");

    // Gate validation + honest attribution (no hardcoded person).
    assert.equal((await post(app.base, `/api/projects/${pid}/approve`,
      { gate: "everything" })).status, 400);
    assert.equal((await post(app.base, `/api/projects/${pid}/approve`,
      { gate: "spec", byWhom: {} })).status, 400);
    app.store.update("projects", pid, { stage: "spec" });
    app.store.insert("missions", { projectId: pid, factory: "architect", kind: "task", status: "done" });
    const approved = await post(app.base, `/api/projects/${pid}/approve`, { gate: "spec" });
    assert.equal(approved.status, 200);
    assert.equal((await approved.json()).approval.byWhom, "owner (authenticated session)");
  } finally { app.close(); }
});

test("bugfix3-02 HTTP: run-pipeline idempotency key replays instead of re-running (M9)", async () => {
  const app = await serve();
  try {
    const { project } = await (await post(app.base, "/api/projects",
      { clientName: "Acme", projectName: "Site", intake: { features: ["Menu"] } })).json();
    const body = { step: true, idempotencyKey: "pipe-1" };
    const first = await post(app.base, `/api/projects/${project.id}/run-pipeline`, body);
    assert.equal(first.status, 200);
    await first.json();
    const missionsAfter = app.store.all("missions").length;
    const second = await post(app.base, `/api/projects/${project.id}/run-pipeline`, body);
    assert.equal(second.status, 200);
    assert.equal((await second.json()).idempotentReplay, true);
    assert.equal(app.store.all("missions").length, missionsAfter, "pipeline not re-run");
  } finally { app.close(); }
});
