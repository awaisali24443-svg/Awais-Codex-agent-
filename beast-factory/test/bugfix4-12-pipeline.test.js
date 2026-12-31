// BUG-FIX 12/14 — pipeline duplicate reconciliation (bugs-3-beast-modules.md).
// HIGH pipeline/planning.js:49 reconcileProjectDuplicates did not filter
// isPipelineMission, so a done regression/change-request mission could
// supersede the real pipeline mission (and vice versa). Reconciliation
// must be idempotent and create no duplicates.
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import {
  createClientProject, planMissions, reconcileProjectDuplicates,
  createChangeRequest, runProjectPipeline,
} from "../modules/pipeline/backend.js";

function fresh(features = ["Core"]) {
  const store = new Store(null);
  const engine = new Engine(store);
  const { project } = createClientProject(store, {
    clientName: "T", projectName: "recon-test", intake: { features },
  });
  return { store, engine, project: store.get("projects", project.id) };
}
const doneEvidence = { status: "done", summary: "ok", artifacts: ["a"], evidence: ["e"] };
function insertMission(store, project, fields) {
  return store.insert("missions", {
    projectId: project.id, clientId: project.clientId, title: "x", objective: "x",
    status: "queued", requestCount: 0, requests: [], ...fields,
  });
}

test("recon-1: done regression/change-request never supersedes the real pipeline mission", () => {
  const { store, engine, project } = fresh();
  const planned = planMissions(engine, project);
  const qa = planned.find((m) => m.factory === "qa");
  const arch = planned.find((m) => m.factory === "architect");
  // Maintenance missions finish first (the HIGH scenario).
  const regression = insertMission(store, project, {
    factory: "qa", kind: "regression", title: "Regression QA: recon-test", status: "done",
    evidence: doneEvidence, idempotencyKey: "cr-qa:1",
  });
  const change = insertMission(store, project, {
    factory: "architect", kind: "change-request", title: "Change (feature): x", status: "done",
    evidence: doneEvidence, idempotencyKey: "cr:1",
  });
  assert.deepEqual(reconcileProjectDuplicates(engine, project.id), [],
    "non-pipeline done missions are not verified stage missions");
  assert.equal(store.get("missions", qa.id).status, "queued", "real QA mission untouched");
  assert.equal(store.get("missions", arch.id).status, "queued", "real architect mission untouched");
  assert.equal(store.get("missions", regression.id).status, "done");
  assert.equal(store.get("missions", change.id).status, "done");
  // Idempotent: a second run also changes nothing.
  assert.deepEqual(reconcileProjectDuplicates(engine, project.id), []);
});

test("recon-2: verified pipeline mission does not supersede maintenance duplicates", () => {
  const { store, engine, project } = fresh();
  const planned = planMissions(engine, project);
  const qa = planned.find((m) => m.factory === "qa");
  store.update("missions", qa.id, { status: "done", evidence: doneEvidence });
  const regression = insertMission(store, project, {
    factory: "qa", kind: "regression", title: "Regression QA: recon-test", status: "queued",
    idempotencyKey: "cr-qa:2",
  });
  const teamService = insertMission(store, project, {
    factory: "qa", kind: "team-service", title: "Regression check service", status: "verify",
    evidence: doneEvidence, idempotencyKey: "svc:1",
  });
  const dup = insertMission(store, project, {
    factory: "qa", kind: "task", title: "QA: recon-test", status: "queued",
    idempotencyKey: "legacy-qa-dup",
  });
  assert.deepEqual(reconcileProjectDuplicates(engine, project.id), [dup.id],
    "only the pipeline duplicate is superseded");
  assert.equal(store.get("missions", regression.id).status, "queued", "regression work preserved");
  assert.equal(store.get("missions", teamService.id).status, "verify", "team-service work preserved");
  assert.equal(store.get("missions", dup.id).supersededBy, qa.id);
  assert.deepEqual(reconcileProjectDuplicates(engine, project.id), [], "idempotent second run");
  assert.equal(store.get("missions", regression.id).status, "queued");
});

test("recon-3: legacy kind-less pipeline duplicate still reconciled; running untouched", () => {
  const { store, engine, project } = fresh();
  const planned = planMissions(engine, project);
  const deploy = planned.find((m) => m.factory === "deploy");
  store.update("missions", deploy.id, { status: "done", evidence: doneEvidence });
  const legacy = insertMission(store, project, {
    factory: "deploy", title: "Deploy check: recon-test", status: "blocked",
    idempotencyKey: "legacy-no-kind",
  });
  delete store.get("missions", legacy.id).kind;
  const running = insertMission(store, project, {
    factory: "deploy", kind: "task", title: "Deploy check: recon-test", status: "running",
    idempotencyKey: "legacy-running",
  });
  assert.deepEqual(reconcileProjectDuplicates(engine, project.id), [legacy.id]);
  assert.equal(store.get("missions", running.id).status, "running");
  assert.deepEqual(reconcileProjectDuplicates(engine, project.id), [], "idempotent");
});

test("recon-4: verified code mission supersedes same-title duplicate, not other features", () => {
  const { store, engine, project } = fresh(["Billing", "Reports"]);
  const planned = planMissions(engine, project);
  const billing = planned.find((m) => m.title === "Build: Billing");
  const reports = planned.find((m) => m.title === "Build: Reports");
  store.update("missions", billing.id, { status: "done", evidence: doneEvidence });
  const dup = insertMission(store, project, {
    factory: "code", kind: "task", title: "Build: Billing", status: "queued",
    idempotencyKey: "legacy-code-dup",
  });
  const changeCode = insertMission(store, project, {
    factory: "code", kind: "change-request", title: "Build: Billing", status: "queued",
    idempotencyKey: "cr:code",
  });
  assert.deepEqual(reconcileProjectDuplicates(engine, project.id), [dup.id]);
  assert.equal(store.get("missions", reports.id).status, "queued", "other feature untouched");
  assert.equal(store.get("missions", changeCode.id).status, "queued", "change-request untouched");
  assert.deepEqual(reconcileProjectDuplicates(engine, project.id), [], "idempotent");
});

test("recon-5: long features sharing an 80-char prefix get distinct missions and keys", () => {
  const prefix = "x".repeat(90);
  const { store, engine, project } = fresh([`${prefix}-alpha`, `${prefix}-beta`]);
  const planned = planMissions(engine, project);
  const code = planned.filter((m) => m.factory === "code");
  assert.equal(code.length, 2, "distinct long features are not collapsed by a truncated key");
  assert.notEqual(code[0].id, code[1].id);
  assert.notEqual(code[0].idempotencyKey, code[1].idempotencyKey);
  // Re-planning is idempotent: no new missions, same ids returned.
  const before = store.all("missions", (m) => m.projectId === project.id).length;
  const again = planMissions(engine, store.get("projects", project.id));
  assert.equal(store.all("missions", (m) => m.projectId === project.id).length, before);
  assert.deepEqual(again.map((m) => m.id).sort(), planned.map((m) => m.id).sort());

  // Same index, feature replaced by another long feature sharing the
  // 80-char prefix: the truncated key collided and planning returned the
  // old feature's mission instead of creating the new one.
  const s2 = fresh([`${prefix}-alpha`]);
  const firstPlan = planMissions(s2.engine, s2.project);
  const alpha = firstPlan.find((m) => m.factory === "code");
  s2.store.update("projects", s2.project.id, {
    intake: { features: [`${prefix}-beta`], later: [], users: [], notes: "" },
  });
  const secondPlan = planMissions(s2.engine, s2.store.get("projects", s2.project.id));
  const beta = secondPlan.find((m) => m.factory === "code");
  assert.notEqual(beta.id, alpha.id, "replaced long feature gets its own mission");
  assert.equal(beta.title, `Build: ${prefix}-beta`);
});

test("recon-6: change-request retry is idempotent; partial failure resumes, no duplicates", () => {
  const { store, engine, project } = fresh();
  const first = createChangeRequest(engine, { projectId: project.id, kind: "bug", detail: "Receipt total wrong" });
  const retry = createChangeRequest(engine, { projectId: project.id, kind: "bug", detail: "Receipt total wrong" });
  assert.equal(retry.changeRequest.id, first.changeRequest.id, "retry returns the same change request");
  assert.deepEqual(retry.missions.map((m) => m.id), first.missions.map((m) => m.id));
  assert.equal(store.all("changeRequests").length, 1, "no duplicate change request");
  assert.equal(store.all("missions", (m) => m.projectId === project.id).length, 2, "no duplicate missions");

  // Partial failure: regression mission creation throws after the work
  // mission exists. The CR is marked incomplete (not orphaned as open),
  // and a retry resumes it instead of duplicating CR + work mission.
  const s2 = fresh();
  const realCreate = s2.engine.createMission.bind(s2.engine);
  let calls = 0;
  s2.engine.createMission = (args) => {
    calls++;
    if (calls === 2) throw new Error("simulated create failure");
    return realCreate(args);
  };
  assert.throws(
    () => createChangeRequest(s2.engine, { projectId: s2.project.id, kind: "feature", detail: "add export" }),
    /simulated create failure/);
  const crs = s2.store.all("changeRequests");
  assert.equal(crs.length, 1);
  assert.equal(crs[0].status, "incomplete", "partial failure is recorded honestly");
  s2.engine.createMission = realCreate;
  const resumed = createChangeRequest(s2.engine, { projectId: s2.project.id, kind: "feature", detail: "add export" });
  assert.equal(resumed.changeRequest.id, crs[0].id, "retry resumes the same CR");
  assert.equal(resumed.changeRequest.status, "open");
  assert.equal(s2.store.all("changeRequests").length, 1, "still one CR");
  assert.equal(s2.store.all("missions", (m) => m.projectId === s2.project.id).length, 2,
    "work mission reused, regression created once");
});

test("recon-7: runner is not held by, and does not requeue, maintenance missions", async () => {
  const { store, engine, project } = fresh();
  const planned = planMissions(engine, project);
  for (const m of planned) store.update("missions", m.id, { status: "done", evidence: doneEvidence });
  store.update("projects", project.id, { stage: "qa" });
  // Blocked regression + verify change-request would previously hold QA
  // and be requeued by the pipeline runner.
  const regression = insertMission(store, project, {
    factory: "qa", kind: "regression", title: "Regression QA: recon-test", status: "blocked",
    blockedReason: "maintenance blocker", idempotencyKey: "cr-qa:held",
  });
  const change = insertMission(store, project, {
    factory: "code", kind: "change-request", title: "Change (bug): x", status: "verify",
    evidence: doneEvidence, idempotencyKey: "cr:held",
  });
  const report = await runProjectPipeline(engine, project.id, { env: {}, autoApprove: true });
  assert.equal(report.stage, "handover", `pipeline completes: ${report.steps.join(" | ")}`);
  assert.equal(store.get("missions", regression.id).status, "blocked", "maintenance mission not requeued by pipeline");
  assert.equal(store.get("missions", change.id).status, "verify", "maintenance mission untouched");
  assert.equal(report.handover.draft, false, "final handover bundle is not labelled draft");
  assert.equal(store.get("projects", project.id).handover.draft, false, "persisted bundle not draft");
});
