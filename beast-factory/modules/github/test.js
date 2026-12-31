// GitHub push binding regressions (bugfix4-02; bugs-3 github/push.js:107
// + related github findings). Run: node --test modules/github/test.js
// Mock fetch only — no real GitHub call, no real token, nothing pushed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Store } from "../storage/backend.js";
import { createClientProject, pushProjectArtifactsToGitHub } from "../pipeline/backend.js";
import { createGitHubClient, pushProjectToGitHub, verifiedPushFiles, bindPushFiles } from "./backend.js";
import { assertPushableFile, cleanBranch, scanForSecrets } from "./guards.js";

const env = { GITHUB_TOKEN: "github_pat_FAKEFAKEFAKE0123456789" };
const jsonRes = (status, obj) => ({ ok: status < 300, status, statusText: "", text: async () => JSON.stringify(obj) });
const sha = (s) => createHash("sha256").update(s).digest("hex");
const APP = "console.log('clinic');\n";

function completeProject(mutate) {
  const store = new Store(null);
  const { project } = createClientProject(store, {
    clientName: "Clinic", projectName: "Clinic Manager", intake: { features: ["Patients"] } });
  const missions = {};
  for (const factory of ["code", "qa", "security", "video", "deploy"]) {
    missions[factory] = store.insert("missions", { projectId: project.id, factory,
      title: `${factory}: Patients`, status: "done",
      evidence: { status: "done", summary: "ok", artifacts: ["app.js"] } });
  }
  store.insert("approvals", { projectId: project.id, gate: "spec", decision: "approved", byWhom: "Awais" });
  store.insert("approvals", { projectId: project.id, gate: "deploy", decision: "approved", byWhom: "Awais" });
  const artifact = store.insert("artifacts", { name: "app.js", content: APP, summary: "app",
    summaryOnly: false, missionId: missions.code.id, projectId: project.id, factory: "code",
    version: 1, sha256: sha(APP), bytes: Buffer.byteLength(APP) });
  if (mutate) mutate(store, project, missions, artifact);
  return { store, project, missions, artifact };
}

function githubMock({ repoExists = true } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const call = { method: opts.method || "GET", path: u.pathname,
      body: opts.body ? JSON.parse(opts.body) : null };
    calls.push(call);
    const p = call.path;
    if (p === "/user") return jsonRes(200, { login: "awais", id: 1, html_url: "https://github.com/awais" });
    if (call.method === "GET" && p === "/repos/awais/clinic-manager")
      return repoExists
        ? jsonRes(200, { name: "clinic-manager", private: true,
            description: "WAIS Studio client project: Clinic Manager",
            html_url: "https://github.com/awais/clinic-manager", default_branch: "main", owner: { login: "awais" } })
        : jsonRes(404, { message: "Not Found" });
    if (call.method === "POST" && p === "/user/repos")
      return jsonRes(201, { name: call.body.name, private: true, description: call.body.description,
        html_url: `https://github.com/awais/${call.body.name}`, default_branch: "main", owner: { login: "awais" } });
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
    return jsonRes(404, { message: "Not Found" });
  };
  return { calls, fetchImpl };
}
const writes = (calls) => calls.filter((c) => c.method !== "GET");

// ---- the HIGH finding: caller files bound to verified artifacts ---------

test("binding: arbitrary caller file refused under a fully verified gate, nothing created/pushed", async () => {
  const { store, project } = completeProject();
  const { calls, fetchImpl } = githubMock({ repoExists: false });
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id,
      { env, fetchImpl, files: [{ path: "evil.js", content: "process.exit(1)\n" }] }),
    (e) => e.statusCode === 409 && e.code === "unverified_push_files"
      && e.unverifiedFiles.includes("evil.js") && !e.message.includes("process.exit"));
  assert.deepEqual(writes(calls), [], "no repo/branch/blob/commit writes on binding refusal");
  assert.equal(store.get("projects", project.id).github, undefined);
});

test("binding: tampered content at the verified path refused; exact body succeeds with provenance", async () => {
  const { store, project, artifact } = completeProject();
  const bad = githubMock();
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id,
      { env, fetchImpl: bad.fetchImpl, files: [{ path: "app.js", content: APP + "// tampered\n" }] }),
    (e) => e.code === "unverified_push_files");
  assert.deepEqual(writes(bad.calls), []);
  const { fetchImpl } = githubMock();
  const r = await pushProjectToGitHub(store, project.id,
    { env, fetchImpl, files: [{ path: "app.js", content: APP }] });
  assert.equal(r.dryRun, false);
  assert.deepEqual(r.artifactBinding,
    [{ path: "app.js", sha256: sha(APP), generated: false, artifactId: artifact.id, missionId: artifact.missionId }]);
  assert.deepEqual(store.get("projects", project.id).github.artifactBinding, r.artifactBinding);
});

test("binding: verified content under a renamed path refused (path is bound too)", () => {
  const { store, project } = completeProject();
  assert.throws(() => bindPushFiles(store, project.id, [{ path: "renamed.js", content: APP }]),
    (e) => e.code === "unverified_push_files" && e.unverifiedFiles.includes("renamed.js"));
  assert.equal(bindPushFiles(store, project.id, [{ path: "app.js", content: APP }]).length, 1);
});

test("binding: legitimate pipeline bundle (generated README/WAIS + artifact) still pushes", async () => {
  const { store, project } = completeProject();
  const { fetchImpl } = githubMock();
  const r = await pushProjectArtifactsToGitHub(store, project.id, { env, fetchImpl });
  assert.equal(r.dryRun, false);
  assert.deepEqual(r.files, ["README.md", "WAIS-ARTIFACTS.md", "app.js"]);
  assert.deepEqual(r.artifactBinding.map((b) => [b.path, b.generated]),
    [["README.md", true], ["WAIS-ARTIFACTS.md", true], ["app.js", false]]);
  // ...but invented README content is not exempt from binding.
  const bad = githubMock();
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id,
      { env, fetchImpl: bad.fetchImpl, files: [{ path: "README.md", content: "# pwned\n" }] }),
    (e) => e.code === "unverified_push_files");
  assert.deepEqual(writes(bad.calls), []);
});

test("binding: stale artifact version refused, latest version binds", async () => {
  const { store, project, missions } = completeProject((s, p, m) => {
    s.insert("artifacts", { name: "app.js", content: "console.log('v2');\n", summary: "app v2",
      summaryOnly: false, missionId: m.code.id, projectId: p.id, factory: "code", version: 2,
      sha256: sha("console.log('v2');\n"), bytes: 19 });
  });
  assert.ok(missions.code);
  const { calls, fetchImpl } = githubMock();
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id, { env, fetchImpl, files: [{ path: "app.js", content: APP }] }),
    (e) => e.code === "unverified_push_files");
  assert.deepEqual(writes(calls), []);
  const ok = githubMock();
  const r = await pushProjectToGitHub(store, project.id,
    { env, fetchImpl: ok.fetchImpl, files: [{ path: "app.js", content: "console.log('v2');\n" }] });
  assert.equal(r.dryRun, false);
});

test("binding: another project's artifact and foreign-owned record do not bind here", async () => {
  const { store, project, missions } = completeProject();
  const other = createClientProject(store, { clientName: "X", projectName: "Other", intake: {} }).project;
  const otherMission = store.insert("missions", { projectId: other.id, factory: "code",
    title: "code", status: "done", evidence: { status: "done", summary: "ok", artifacts: ["secret.js"] } });
  store.insert("artifacts", { name: "secret.js", content: "other project body\n", summaryOnly: false,
    missionId: otherMission.id, projectId: other.id, factory: "code", version: 1 });
  assert.throws(
    () => bindPushFiles(store, project.id, [{ path: "secret.js", content: "other project body\n" }]),
    (e) => e.code === "unverified_push_files");
  // Record claiming this project's done mission but owned by another
  // project poisons its name instead of binding.
  store.insert("artifacts", { name: "app.js", content: "foreign body\n", summaryOnly: false,
    missionId: missions.code.id, projectId: other.id, factory: "code", version: 99 });
  assert.throws(() => bindPushFiles(store, project.id, [{ path: "app.js", content: "foreign body\n" }]),
    (e) => e.code === "unverified_push_files");
  assert.throws(() => bindPushFiles(store, project.id, [{ path: "app.js", content: APP }]),
    (e) => e.code === "unverified_push_files", "poisoned name does not fall back to the older body");
});

test("binding: store record edited after verification (sha/evidence mismatch) refused", async () => {
  { // content changed, recorded sha256 now stale
    const { store, project, artifact } = completeProject();
    store.update("artifacts", artifact.id, { content: "console.log('edited');\n", bytes: 24 });
    const { calls, fetchImpl } = githubMock();
    await assert.rejects(
      () => pushProjectToGitHub(store, project.id,
        { env, fetchImpl, files: [{ path: "app.js", content: "console.log('edited');\n" }] }),
      (e) => e.code === "unverified_push_files");
    assert.deepEqual(writes(calls), []);
  }
  { // mission evidence ref disagrees with the artifact body
    const { store, project, missions, artifact } = completeProject();
    store.update("missions", missions.code.id, { evidence: { status: "done", summary: "ok",
      artifacts: ["app.js"], artifactRefs: [{ id: artifact.id, name: "app.js", sha256: sha("different") }] } });
    assert.throws(() => bindPushFiles(store, project.id, [{ path: "app.js", content: APP }]),
      (e) => e.code === "unverified_push_files");
  }
});

test("binding: dry-run reports unverified files without pushing; verified preview is clean", async () => {
  const { store, project } = completeProject();
  const preview = await pushProjectToGitHub(store, project.id,
    { env, dryRun: true, files: [{ path: "evil.js", content: "x\n" }] });
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.unverifiedFiles, ["evil.js"]);
  assert.equal(preview.partial, true);
  assert.match(preview.note, /unverified file\(s\) a real push would refuse/);
  const clean = await pushProjectToGitHub(store, project.id,
    { env, dryRun: true, files: [{ path: "app.js", content: APP }] });
  assert.deepEqual(clean.unverifiedFiles, []);
  assert.equal(clean.partial, false);
  assert.deepEqual(verifiedPushFiles(store, project.id).files.map((f) => f.path),
    ["README.md", "WAIS-ARTIFACTS.md", "app.js"]);
});

// ---- related github findings ---------------------------------------------

test("related: recorded repo + different owner refused before any GitHub call", async () => {
  const { store, project } = completeProject();
  store.update("projects", project.id, { github: { owner: "awais", repo: "clinic-manager", branch: "wais-studio/clinic-manager" } });
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id,
      { env, owner: "someone-else", fetchImpl: async () => { throw new Error("must not call"); },
        files: [{ path: "app.js", content: APP }] }),
    (e) => e.statusCode === 409 && e.code === "github_owner_mismatch");
});

test("related: branch main on a not-yet-created repo refused before repo creation", async () => {
  const { store, project } = completeProject();
  const { calls, fetchImpl } = githubMock({ repoExists: false });
  await assert.rejects(
    () => pushProjectToGitHub(store, project.id,
      { env, fetchImpl, branch: "main", files: [{ path: "app.js", content: APP }] }),
    (e) => e.code === "default_branch_refused");
  assert.deepEqual(writes(calls), [], "no orphan repo created");
});

test("related: nested .git path and git-invalid branch names refused", () => {
  assert.throws(() => assertPushableFile("foo/.git/config", "x"), /refused push path/);
  assert.throws(() => assertPushableFile("foo/.GIT/config", "x"), /refused push path/);
  for (const bad of ["-evil", "a//b", "a/@{b}", "a/.hidden", "a.lock", "trailing.", "@", "a b", "a~b"])
    assert.throws(() => cleanBranch(bad), /invalid branch/, bad);
  assert.equal(cleanBranch("wais-studio/clinic-manager"), "wais-studio/clinic-manager");
  assert.equal(cleanBranch("main"), "main");
});

test("related: secret scan widened (stripe/slack/sk-/jwt/encrypted key/short assignment)", () => {
  assert.ok(scanForSecrets("k = 'sk_live_" + "A".repeat(24) + "'"));
  assert.ok(scanForSecrets("xoxb-" + "1234567890-abcdefghij"));
  assert.ok(scanForSecrets("sk-proj-" + "A".repeat(30)));
  assert.ok(scanForSecrets("eyJ" + "a".repeat(15) + ".eyJ" + "b".repeat(15) + "." + "c".repeat(15)));
  assert.ok(scanForSecrets("-----BEGIN ENCRYPTED PRIVATE KEY-----"));
  assert.ok(scanForSecrets("-----BEGIN DSA PRIVATE KEY-----"));
  assert.ok(scanForSecrets("DB_PASSWORD = hunter2hunter2"));
  // Env lookups / placeholders are not credential values.
  assert.equal(scanForSecrets("GEMINI_API_KEY = process.env.GEMINI_API_KEY"), null);
  assert.equal(scanForSecrets("API_KEY = your-api-key-here-please"), null);
  assert.equal(scanForSecrets("const greeting = 'hello clinic patients';"), null);
});

test("related: structured GitHub errors are scrubbed; PR files truncation is flagged", async () => {
  const secret = "github_pat_" + "Z".repeat(30);
  const gh = createGitHubClient({ env, fetchImpl: async () =>
    jsonRes(422, { message: "Validation Failed", errors: [{ message: `bad ${secret}` }] }) });
  await assert.rejects(() => gh.createPullRequest("o", "r", { title: "t", head: "b", base: "main" }),
    (e) => !JSON.stringify(e.errors).includes(secret) && !e.message.includes(secret));
  const page = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.js`, status: "added",
    additions: 1, deletions: 0, changes: 1 }));
  const full = createGitHubClient({ env, fetchImpl: async () => jsonRes(200, page) });
  const files = await full.listPullRequestFiles("o", "r", 1);
  assert.equal(files.length, 1000);
  assert.equal(files.truncated, true);
  const short = createGitHubClient({ env, fetchImpl: async () => jsonRes(200, page.slice(0, 3)) });
  const few = await short.listPullRequestFiles("o", "r", 1);
  assert.equal(few.length, 3);
  assert.equal(few.truncated, undefined);
});
