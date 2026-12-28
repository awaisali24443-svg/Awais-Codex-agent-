// GitHub module tests — mock fetch only; no real GitHub call, no real token.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { createGitHubClient, githubConfigured, githubStatus, redactGithubError, pushProjectToGitHub } from "../modules/github/backend.js";
import { createClientProject, approveGate, hasApproval, pushProjectArtifactsToGitHub } from "../modules/pipeline/backend.js";

const FAKE = "github_pat_FAKEFAKEFAKE0123456789";
const env = { GITHUB_TOKEN: FAKE };
const jsonRes = (status, obj) => ({ ok: status < 300, status, statusText: "", text: async () => JSON.stringify(obj) });

// Records every call; routes by "METHOD /path-prefix".
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const path = new URL(url).pathname;
    calls.push({ method: opts.method || "GET", path, headers: opts.headers || {},
      body: opts.body ? JSON.parse(opts.body) : null });
    for (const [key, reply] of Object.entries(routes)) {
      const [m, prefix] = key.split(" ");
      if ((opts.method || "GET") === m && path.startsWith(prefix))
        return typeof reply === "function" ? reply(calls[calls.length - 1]) : reply;
    }
    return jsonRes(404, { message: "Not Found" });
  };
  return { calls, fetchImpl };
}

test("github: missing token fails closed, status is boolean-only", async () => {
  assert.equal(githubConfigured({}), false);
  assert.deepEqual(githubStatus({}), { configured: false, tokenSource: null });
  assert.deepEqual(githubStatus(env), { configured: true, tokenSource: "env:GITHUB_TOKEN" });
  assert.ok(!JSON.stringify(githubStatus(env)).includes(FAKE));
  const gh = createGitHubClient({ env: {}, fetchImpl: async () => { throw new Error("must not be called"); } });
  await assert.rejects(() => gh.getRepo("o", "r"), /GITHUB_TOKEN is not set/);
});

test("github: auth header sent, token never echoed in results or errors", async () => {
  const { calls, fetchImpl } = mockFetch({
    "GET /repos/o/r": jsonRes(200, { name: "r", full_name: "o/r", private: true,
      html_url: "https://github.com/o/r", default_branch: "main", owner: { login: "o" } }),
  });
  const gh = createGitHubClient({ env, fetchImpl });
  const repo = await gh.getRepo("o", "r");
  assert.equal(calls[0].headers.authorization, `Bearer ${FAKE}`);
  assert.ok(!JSON.stringify(repo).includes(FAKE));

  const bad = createGitHubClient({ env, fetchImpl: async () =>
    jsonRes(401, { message: `Bad credentials for ${FAKE}` }) });
  await assert.rejects(() => bad.getRepo("o", "r"), (e) => {
    assert.ok(!e.message.includes(FAKE), "error must redact the token");
    assert.match(e.message, /\[redacted\]/);
    return true;
  });
  assert.ok(!redactGithubError(new Error(`x ${FAKE} ghp_0123456789abcdefghij0123456789`), env).includes("ghp_"));
});

test("github: create repo is private by default", async () => {
  const { calls, fetchImpl } = mockFetch({
    "POST /user/repos": jsonRes(201, { name: "clinic", full_name: "o/clinic", private: true,
      html_url: "https://github.com/o/clinic", default_branch: "main", owner: { login: "o" } }),
  });
  const gh = createGitHubClient({ env, fetchImpl });
  const r = await gh.createRepo({ name: "clinic" });
  assert.equal(calls[0].body.private, true);
  assert.equal(r.private, true);
  await assert.rejects(() => gh.createRepo({ name: "../evil" }), /invalid repo name/);
});

test("github: upsert creates without sha, updates with existing sha", async () => {
  let existing = false;
  const { calls, fetchImpl } = mockFetch({
    "GET /repos/o/r/contents/": () => existing
      ? jsonRes(200, { sha: "abc123" }) : jsonRes(404, { message: "Not Found" }),
    "PUT /repos/o/r/contents/": jsonRes(201, { commit: { sha: "commit1" }, content: { html_url: "u" } }),
  });
  const gh = createGitHubClient({ env, fetchImpl });
  const created = await gh.upsertFile("o", "r", { path: "src/app.js", content: "hello", branch: "wais-studio/x" });
  assert.equal(created.created, true);
  assert.equal(calls.at(-1).body.sha, undefined);
  assert.equal(Buffer.from(calls.at(-1).body.content, "base64").toString(), "hello");
  existing = true;
  const updated = await gh.upsertFile("o", "r", { path: "src/app.js", content: "hello2", branch: "wais-studio/x" });
  assert.equal(updated.created, false);
  assert.equal(calls.at(-1).body.sha, "abc123");
  await assert.rejects(() => gh.upsertFile("o", "r", { path: "../secret", content: "x" }), /invalid file path/);
});

test("github: branch + PR creation payloads", async () => {
  const { calls, fetchImpl } = mockFetch({
    "GET /repos/o/r/branches/": jsonRes(200, { name: "main", commit: { sha: "base1" } }),
    "POST /repos/o/r/git/refs": jsonRes(201, { ref: "refs/heads/wais-studio/x", object: { sha: "base1" } }),
    "POST /repos/o/r/pulls": jsonRes(201, { number: 7, html_url: "https://github.com/o/r/pull/7", state: "open" }),
  });
  const gh = createGitHubClient({ env, fetchImpl });
  await gh.createBranch("o", "r", "wais-studio/x", "main");
  assert.deepEqual(calls.at(-1).body, { ref: "refs/heads/wais-studio/x", sha: "base1" });
  const pr = await gh.createPullRequest("o", "r", { title: "Ship clinic", head: "wais-studio/x", base: "main" });
  assert.equal(pr.number, 7);
  assert.equal(calls.at(-1).body.head, "wais-studio/x");
});

function projectAtDeployGate() {
  const store = new Store(null);
  const { project } = createClientProject(store, {
    clientName: "Clinic", projectName: "Clinic Manager", intake: { features: ["Patients"] } });
  store.update("projects", project.id, { stage: "deploy-approval" });
  let codeMission;
  for (const factory of ["code", "qa", "security", "video", "deploy"]) {
    const m = store.insert("missions", { projectId: project.id, factory, title: `${factory}: Patients`,
      status: "done", evidence: { status: "done", summary: "built", artifacts: ["app.js"] } });
    if (factory === "code") codeMission = m;
  }
  store.insert("approvals", { projectId: project.id, gate: "spec", decision: "approved", byWhom: "Awais" });
  store.insert("artifacts", { name: "app.js", content: "console.log('clinic');\n", summary: "app", summaryOnly: false,
    missionId: codeMission.id, projectId: project.id, factory: "code", version: 1, bytes: 22 });
  return { store, project };
}

test("github: approval gate blocks push; dry-run preview without token", async () => {
  const { store, project } = projectAtDeployGate();
  // No approval yet -> 409, nothing pushed.
  await assert.rejects(
    () => pushProjectArtifactsToGitHub(store, project.id, { env, fetchImpl: async () => { throw new Error("no call"); } }),
    (e) => e.statusCode === 409 && /deploy approval required/.test(e.message));
  approveGate(store, project.id, "deploy", "Awais");
  assert.ok(hasApproval(store, project.id, "deploy"));
  // Approved but no token -> honest dry-run preview, no fetch.
  const preview = await pushProjectArtifactsToGitHub(store, project.id, { env: {} });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.configured, false);
  assert.deepEqual(preview.files, ["README.md", "WAIS-ARTIFACTS.md", "app.js"]);
  assert.equal(preview.repo, "clinic-manager");
  assert.equal(store.get("projects", project.id).github, undefined, "preview records nothing");
});

test("github: approved push creates private repo, branch, files; records url+sha", async () => {
  const { store, project } = projectAtDeployGate();
  approveGate(store, project.id, "deploy", "Awais");
  const { calls, fetchImpl } = mockFetch({
    "GET /user": jsonRes(200, { login: "awais", id: 1, html_url: "https://github.com/awais" }),
    "GET /repos/awais/clinic-manager/branches/": (c) => c.path.endsWith("/main")
      ? jsonRes(200, { name: "main", commit: { sha: "base1" } }) : jsonRes(404, { message: "Branch not found" }),
    "GET /repos/awais/clinic-manager/pulls": jsonRes(200, []),
    "POST /repos/awais/clinic-manager/pulls": jsonRes(201, { number: 3, html_url: "https://github.com/awais/clinic-manager/pull/3", state: "open" }),
    "GET /repos/awais/clinic-manager": jsonRes(404, { message: "Not Found" }),
    "POST /user/repos": jsonRes(201, { name: "clinic-manager", full_name: "awais/clinic-manager",
      private: true, html_url: "https://github.com/awais/clinic-manager", default_branch: "main", owner: { login: "awais" } }),
    "POST /repos/awais/clinic-manager/git/refs": jsonRes(201, { ref: "refs/heads/wais-studio/clinic-manager", object: { sha: "base1" } }),
    "GET /repos/awais/clinic-manager/contents/": jsonRes(404, { message: "Not Found" }),
    "PUT /repos/awais/clinic-manager/contents/": jsonRes(201, { commit: { sha: "commit9" }, content: {} }),
  });
  const r = await pushProjectArtifactsToGitHub(store, project.id, { env, fetchImpl });
  assert.equal(r.dryRun, false);
  assert.equal(r.url, "https://github.com/awais/clinic-manager");
  assert.equal(r.commitSha, "commit9");
  assert.equal(calls.find((c) => c.path === "/user/repos").body.private, true);
  assert.equal(store.get("projects", project.id).github.commitSha, "commit9");
  assert.deepEqual(r.pr, { number: 3, url: "https://github.com/awais/clinic-manager/pull/3", state: "open", existing: false });
  assert.ok(!JSON.stringify(store.data).includes(FAKE), "token never enters the store");
});

test("github: direct module call without approval function also refuses", async () => {
  const { store, project } = projectAtDeployGate();
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id, { env, files: [{ path: "a.txt", content: "x" }] }),
    /deploy approval required/);
});
