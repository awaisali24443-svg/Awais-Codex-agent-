// Fix-agent C (push gate) regressions: f1 pipeline every-mission gate,
// f2 GitHub-boundary recompute, f3 no fallback upsert on conflict/timeout.
// Mock fetch only — no real GitHub call, no real token, nothing pushed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { createClientProject, pushGateMissing, pushProjectArtifactsToGitHub } from "../modules/pipeline/backend.js";
import { pushProjectToGitHub, recomputePushGate, isAtomicCommitFallbackEligible } from "../modules/github/backend.js";

const env = { GITHUB_TOKEN: "github_pat_FAKEFAKEFAKE0123456789" };
const jsonRes = (status, obj) => ({ ok: status < 300, status, statusText: "", text: async () => JSON.stringify(obj) });
const FACTORIES = ["code", "qa", "security", "video", "deploy"];

// Complete project: spec+deploy approvals recorded, every factory done,
// code artifact with a real body. `mutate(store, project, missions)` may
// add duplicates / break completeness before the gate is checked.
function completeProject(mutate) {
  const store = new Store(null);
  const { project } = createClientProject(store, {
    clientName: "Clinic", projectName: "Clinic Manager", intake: { features: ["Patients"] } });
  store.update("projects", project.id, { stage: "deploy-approval" });
  const missions = {};
  for (const factory of FACTORIES) {
    missions[factory] = store.insert("missions", { projectId: project.id, factory,
      title: `${factory}: Patients`, status: "done",
      evidence: { status: "done", summary: "ok", artifacts: ["app.js"] } });
  }
  store.insert("approvals", { projectId: project.id, gate: "spec", decision: "approved", byWhom: "Awais" });
  store.insert("approvals", { projectId: project.id, gate: "deploy", decision: "approved", byWhom: "Awais" });
  store.insert("artifacts", { name: "app.js", content: "console.log('clinic');\n", summary: "app",
    summaryOnly: false, missionId: missions.code.id, projectId: project.id, factory: "code", version: 1 });
  if (mutate) mutate(store, project, missions);
  return { store, project, missions };
}
const addMission = (store, project, factory, status, extra = {}) =>
  store.insert("missions", { projectId: project.id, factory, title: `${factory} duplicate`,
    status, ...extra });

// Mock GitHub: atomic commit succeeds unless `override(call)` returns a
// response (or throws) for a call. Records every call for upsert checks.
function githubMock(override = () => null) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const call = { method: opts.method || "GET", path: u.pathname,
      body: opts.body ? JSON.parse(opts.body) : null };
    calls.push(call);
    const o = override(call);
    if (o) return o;
    const p = call.path;
    if (p === "/user") return jsonRes(200, { login: "awais", id: 1, html_url: "https://github.com/awais" });
    if (call.method === "GET" && p === "/repos/awais/clinic-manager")
      return jsonRes(200, { name: "clinic-manager", private: true,
        description: "WAIS Studio client project: Clinic Manager",
        html_url: "https://github.com/awais/clinic-manager", default_branch: "main", owner: { login: "awais" } });
    if (call.method === "GET" && p.includes("/branches/"))
      return jsonRes(200, { name: "b", commit: { sha: "base1" } });
    if (call.method === "GET" && p.endsWith("/git/commits/base1"))
      return jsonRes(200, { sha: "base1", tree: { sha: "tree0" } });
    if (call.method === "POST" && p.endsWith("/git/blobs")) return jsonRes(201, { sha: "blob1" });
    if (call.method === "POST" && p.endsWith("/git/trees")) return jsonRes(201, { sha: "tree1" });
    if (call.method === "POST" && p.endsWith("/git/commits")) return jsonRes(201, { sha: "commit1" });
    if (call.method === "PATCH" && p.includes("/git/refs/heads/"))
      return jsonRes(200, { ref: "refs/heads/wais-studio/clinic-manager", object: { sha: "commit1" } });
    if (call.method === "GET" && p.endsWith("/pulls")) return jsonRes(200, []);
    if (call.method === "POST" && p.endsWith("/pulls"))
      return jsonRes(201, { number: 3, html_url: "https://github.com/awais/clinic-manager/pull/3", state: "open" });
    if (call.method === "GET" && p.includes("/contents/")) return jsonRes(404, { message: "Not Found" });
    if (call.method === "PUT" && p.includes("/contents/"))
      return jsonRes(201, { commit: { sha: "upsert1" }, content: {} });
    return jsonRes(404, { message: "Not Found" });
  };
  return { calls, fetchImpl };
}
const upserts = (calls) => calls.filter((c) => c.method === "PUT" && c.path.includes("/contents/"));
const FILES = [{ path: "app.js", content: "console.log('clinic');\n" }];

// ---- f1: pipeline push gate requires EVERY non-superseded mission -------

test("f1: complete project has empty push gate", () => {
  const { store, project } = completeProject();
  assert.deepEqual(pushGateMissing(store, project.id), []);
});

test("f1: blocked/failed/queued duplicate of any factory blocks push despite a done mission", () => {
  for (const factory of FACTORIES) {
    for (const status of ["blocked", "failed", "queued", "verify", "running"]) {
      const { store, project } = completeProject((s, p) => addMission(s, p, factory, status));
      const missing = pushGateMissing(store, project.id);
      assert.ok(missing.some((m) => m.startsWith(`${factory} not verified`)
        && m.includes(`"${factory} duplicate" ${status}`)),
        `${factory}/${status} must block with a clear reason, got: ${missing.join("; ")}`);
    }
  }
});

test("f1: superseded duplicate does not block; non-pipeline missions do not block", () => {
  const { store, project } = completeProject((s, p, missions) => {
    addMission(s, p, "qa", "superseded", { supersededBy: missions.qa.id, supersededReason: "stale duplicate" });
    addMission(s, p, "deploy", "superseded", { supersededBy: missions.deploy.id });
    addMission(s, p, "code", "blocked", { kind: "change-request" });
    addMission(s, p, "qa", "failed", { kind: "regression" });
  });
  assert.deepEqual(pushGateMissing(store, project.id), []);
});

test("f1: only superseded mission for a factory still counts as missing", () => {
  const store = new Store(null);
  const { project } = createClientProject(store, {
    clientName: "C", projectName: "P", intake: { features: ["X"] } });
  store.insert("approvals", { projectId: project.id, gate: "spec", decision: "approved", byWhom: "Awais" });
  addMission(store, project, "qa", "superseded");
  assert.ok(pushGateMissing(store, project.id).includes("qa not verified (no mission)"));
});

test("f1: real pipeline push blocked by duplicate, no GitHub call", async () => {
  const { store, project } = completeProject((s, p) => addMission(s, p, "security", "blocked"));
  let called = false;
  await assert.rejects(
    () => pushProjectArtifactsToGitHub(store, project.id,
      { env, fetchImpl: async () => { called = true; throw new Error("must not call"); } }),
    (e) => e.statusCode === 409 && e.code === "push_gate_incomplete"
      && e.missing.some((m) => /security not verified/.test(m) && /blocked/.test(m)));
  assert.equal(called, false);
});

// ---- f2: GitHub boundary recomputes completeness -------------------------

test("f2: direct push omitting missingMissions/summaryOnly/approval cannot bypass incomplete QA/security/video/deploy", async () => {
  for (const factory of ["qa", "security", "video", "deploy", "code"]) {
    const { store, project } = completeProject((s, p) => addMission(s, p, factory, "blocked"));
    let called = false;
    await assert.rejects(
      () => pushProjectToGitHub(store, project.id,
        { env, files: FILES, fetchImpl: async () => { called = true; throw new Error("must not call"); } }),
      (e) => e.statusCode === 409 && e.code === "push_gate_incomplete"
        && e.missing.some((m) => m.startsWith(`${factory} not verified`)),
      `${factory} duplicate must block a direct push with omitted arguments`);
    assert.equal(called, false);
  }
});

test("f2: lying caller arguments (missing=[], summaryOnly=false, approval callback true) do not bypass", async () => {
  // No deploy approval recorded + security unfinished, caller claims all good.
  const { store, project } = completeProject((s, p) => {
    addMission(s, p, "security", "queued");
    s.data.approvals = s.all("approvals", (a) => a.gate !== "deploy");
  });
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id, { env, files: FILES,
      missingMissions: [], summaryOnly: false, hasDeployApproval: () => true,
      fetchImpl: async () => { throw new Error("must not call"); } }),
    (e) => e.statusCode === 409 && e.code === "deploy_approval_required"
      && e.missing.some((m) => /security not verified/.test(m)));
});

test("f2: summaryOnly=false lie does not bypass summary-only artifacts", async () => {
  const store = new Store(null);
  const { project } = createClientProject(store, {
    clientName: "Clinic", projectName: "Clinic Manager", intake: { features: ["Patients"] } });
  let code;
  for (const factory of FACTORIES) {
    const m = store.insert("missions", { projectId: project.id, factory, title: factory, status: "done",
      evidence: { status: "done", summary: "ok", artifacts: ["app.js"] } });
    if (factory === "code") code = m;
  }
  store.insert("approvals", { projectId: project.id, gate: "spec", decision: "approved", byWhom: "Awais" });
  store.insert("approvals", { projectId: project.id, gate: "deploy", decision: "approved", byWhom: "Awais" });
  store.insert("artifacts", { name: "app.js", content: "", summary: "only summary", summaryOnly: true,
    missionId: code.id, projectId: project.id, factory: "code", version: 1 });
  assert.equal(recomputePushGate(store, project.id).summaryOnly, true);
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id, { env, files: FILES,
      missingMissions: [], summaryOnly: false, hasDeployApproval: () => true,
      fetchImpl: async () => { throw new Error("must not call"); } }),
    (e) => e.statusCode === 409 && e.missing.some((m) => /code artifact body missing/.test(m)));
  const preview = await pushProjectToGitHub(store, project.id,
    { env, files: FILES, dryRun: true, summaryOnly: false, missingMissions: [] });
  assert.equal(preview.summaryOnly, true, "dry-run preview reports recomputed summaryOnly");
  assert.equal(preview.partial, true);
});

test("f2: dry-run omitting arguments is labelled partial with recomputed missing", async () => {
  const { store, project } = completeProject((s, p) => addMission(s, p, "video", "failed"));
  const preview = await pushProjectToGitHub(store, project.id, { env, files: FILES, dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.partial, true);
  assert.ok(preview.missing.some((m) => /video not verified/.test(m) && /failed/.test(m)));
  assert.match(preview.note, /partial preview/);
});

test("f2: complete project direct push with omitted optional arguments still succeeds (API compatible)", async () => {
  const { store, project } = completeProject();
  const { calls, fetchImpl } = githubMock();
  const r = await pushProjectToGitHub(store, project.id, { env, files: FILES, fetchImpl });
  assert.equal(r.dryRun, false);
  assert.equal(r.atomic, true);
  assert.equal(r.commitSha, "commit1");
  assert.equal(r.summaryOnly, false);
  assert.equal(upserts(calls).length, 0);
});

test("f2: caller-supplied missingMissions can only add blockers (union, fail-closed)", async () => {
  const { store, project } = completeProject();
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id, { env, files: FILES,
      missingMissions: ["extra caller blocker"],
      fetchImpl: async () => { throw new Error("must not call"); } }),
    (e) => e.code === "push_gate_incomplete" && e.missing.includes("extra caller blocker"));
});

// ---- f3: no fallback upsert on conflict/timeout/unknown ------------------

test("f3: fallback eligibility classifier — only known pre-commit incompatibilities", () => {
  const err = (props) => Object.assign(new Error(props.message || "x"), props);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "pre-commit", githubStatus: 404 })), true);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "pre-commit", githubStatus: 405 })), true);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "pre-commit", githubStatus: 501 })), true);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "pre-commit", githubStatus: 409, message: "Git Repository is empty." })), true);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "pre-commit", statusCode: 409, message: "branch wais-studio/x has no commit" })), true);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "pre-commit", githubStatus: 422, message: "Update is not a fast forward" })), false);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "pre-commit", githubStatus: 409, message: "conflict" })), false);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "pre-commit", githubStatus: 500 })), false);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "pre-commit", githubStatus: 403 })), false);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "pre-commit", statusCode: 502, message: "GitHub request failed: timeout" })), false);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "ref-update", githubStatus: 404 })), false);
  assert.equal(isAtomicCommitFallbackEligible(err({ githubStatus: 404 })), false);
  assert.equal(isAtomicCommitFallbackEligible(err({ commitPhase: "pre-commit", githubStatus: 404, code: "secret_scan_refused" })), false);
});

test("f3: known pre-commit incompatibility (Git Data 404) still falls back to Contents upserts", async () => {
  const { store, project } = completeProject();
  const { calls, fetchImpl } = githubMock((c) =>
    c.method === "GET" && c.path.endsWith("/git/commits/base1")
      ? jsonRes(404, { message: "Not Found" }) : null);
  const r = await pushProjectToGitHub(store, project.id, { env, files: FILES, fetchImpl });
  assert.equal(r.dryRun, false);
  assert.equal(r.atomic, false);
  assert.equal(r.commitSha, "upsert1");
  assert.equal(upserts(calls).length, 1);
});

test("f3: empty-repository 409 pre-commit still falls back to Contents upserts", async () => {
  const { store, project } = completeProject();
  const { calls, fetchImpl } = githubMock((c) =>
    c.method === "POST" && c.path.endsWith("/git/trees")
      ? jsonRes(409, { message: "Git Repository is empty." }) : null);
  const r = await pushProjectToGitHub(store, project.id, { env, files: FILES, fetchImpl });
  assert.equal(r.atomic, false);
  assert.equal(upserts(calls).length, 1);
});

test("f3: non-fast-forward ref conflict fails honestly, no upserts, nothing recorded", async () => {
  const { store, project } = completeProject();
  const { calls, fetchImpl } = githubMock((c) =>
    c.method === "PATCH" && c.path.includes("/git/refs/heads/")
      ? jsonRes(422, { message: "Update is not a fast forward" }) : null);
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id, { env, files: FILES, fetchImpl }),
    (e) => e.code === "atomic_commit_conflict" && e.githubStatus === 422
      && /no Contents-API fallback was attempted/.test(e.message));
  assert.equal(upserts(calls).length, 0, "no partial overwriting upserts on conflict");
  assert.equal(store.get("projects", project.id).github, undefined);
});

test("f3: timeout after ref update (commit may have landed) — no duplicate upserts", async () => {
  const { store, project } = completeProject();
  const { calls, fetchImpl } = githubMock((c) => {
    if (c.method === "PATCH" && c.path.includes("/git/refs/heads/")) {
      const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e;
    }
    return null;
  });
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id, { env, files: FILES, fetchImpl }),
    (e) => e.code === "atomic_commit_outcome_unknown"
      && /commit1 may already be on branch/.test(e.message)
      && /Check the branch before retrying/.test(e.message));
  assert.equal(upserts(calls).length, 0, "no duplicate commits after timeout-after-success");
  assert.equal(calls.filter((c) => c.method === "POST" && c.path.endsWith("/git/commits")).length, 1);
  assert.equal(store.get("projects", project.id).github, undefined);
});

test("f3: unknown pre-commit errors (5xx, network) fail honestly, no upserts", async () => {
  { // blob creation 500
    const { store, project } = completeProject();
    const { calls, fetchImpl } = githubMock((c) =>
      c.method === "POST" && c.path.endsWith("/git/blobs")
        ? jsonRes(500, { message: "boom" }) : null);
    await assert.rejects(
      () => pushProjectToGitHub(store, project.id, { env, files: FILES, fetchImpl }),
      (e) => e.githubStatus === 500 && /no Contents-API fallback was attempted/.test(e.message));
    assert.equal(upserts(calls).length, 0);
    assert.equal(store.get("projects", project.id).github, undefined);
  }
  { // network failure creating tree
    const { store, project } = completeProject();
    const { calls, fetchImpl } = githubMock((c) => {
      if (c.method === "POST" && c.path.endsWith("/git/trees")) throw new Error("socket hang up");
      return null;
    });
    await assert.rejects(
      () => pushProjectToGitHub(store, project.id, { env, files: FILES, fetchImpl }),
      (e) => /socket hang up/.test(e.message) && /no Contents-API fallback was attempted/.test(e.message));
    assert.equal(upserts(calls).length, 0);
  }
});
