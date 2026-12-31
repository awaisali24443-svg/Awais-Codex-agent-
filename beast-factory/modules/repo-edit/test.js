// Repo-edit approval gates — tests (bugfix4-06).
// Run: node --test modules/repo-edit/test.js
// (Not yet in the package.json suite glob, which is outside this
// module's ownership — same note as modules/planner/test.js.)
//
// Regression: approval was truthiness-based, so approved:"false"
// committed to the recorded branch and submit:"false" posted a PR
// review. Only the boolean true may approve/submit now.
import { test } from "node:test";
import assert from "node:assert/strict";
import { repoEditProject, reviewProjectPullRequest } from "./backend.js";

const ENV = { GITHUB_TOKEN: "test-token" };
const EDITS = [{ path: "README.md", find: "hello", replace: "goodbye" }];
// Every truthy non-boolean a JSON/form caller might plausibly send.
const TRUTHY_NON_BOOLEANS = ["false", "true", "TRUE", "yes", 1, {}, []];

function makeStore() {
  const project = { name: "Demo",
    github: { owner: "octo", repo: "demo", branch: "wais/demo", pr: { number: 7 } } };
  return { project, updates: [], logs: [],
    get: (kind, id) => (kind === "projects" && id === "p1" ? project : null),
    update(kind, id, patch) { this.updates.push({ kind, id, patch }); },
    log(kind, detail) { this.logs.push({ kind, detail }); } };
}

// Minimal GitHub REST mock: records every call, answers just enough
// for getFile / commitFiles / getRepo / ensurePullRequest / PR review.
function makeFetch(calls) {
  const json = (data, status = 200) => ({ ok: status < 300, status,
    statusText: "", text: async () => JSON.stringify(data) });
  return async (url, opts = {}) => {
    const method = opts.method || "GET";
    const path = new URL(url).pathname;
    calls.push({ method, path });
    if (method === "GET" && path.endsWith("/contents/README.md"))
      return json({ type: "file", sha: "filesha", size: 12,
        content: Buffer.from("hello world\n", "utf8").toString("base64") });
    if (method === "GET" && path.includes("/branches/"))
      return json({ name: "wais/demo", commit: { sha: "basesha" } });
    if (method === "GET" && path.endsWith("/git/commits/basesha"))
      return json({ tree: { sha: "basetree" } });
    if (method === "POST" && path.endsWith("/git/blobs")) return json({ sha: "blob1" });
    if (method === "POST" && path.endsWith("/git/trees")) return json({ sha: "newtree" });
    if (method === "POST" && path.endsWith("/git/commits")) return json({ sha: "commitsha" });
    if (method === "PATCH" && path.includes("/git/refs/heads/")) return json({});
    if (method === "GET" && path === "/repos/octo/demo")
      return json({ owner: { login: "octo" }, name: "demo", full_name: "octo/demo",
        private: true, default_branch: "main", html_url: "https://example.invalid/octo/demo" });
    if (method === "GET" && path.endsWith("/pulls")) return json([]);
    if (method === "POST" && path.endsWith("/pulls"))
      return json({ number: 8, html_url: "https://example.invalid/pr/8", state: "open" });
    if (method === "GET" && path.endsWith("/pulls/7"))
      return json({ number: 7, title: "Demo", state: "open",
        html_url: "https://example.invalid/pr/7", head: { ref: "wais/demo" },
        base: { ref: "main" }, draft: false, additions: 1, deletions: 0, changed_files: 1 });
    if (method === "GET" && path.endsWith("/pulls/7/files"))
      return json([{ filename: "README.md", status: "modified", additions: 1, deletions: 0,
        changes: 1, patch: "@@ -1 +1 @@\n-hello world\n+goodbye world" }]);
    if (method === "POST" && path.endsWith("/pulls/7/reviews"))
      return json({ id: 42, state: "APPROVED", html_url: "https://example.invalid/pr/7#r42" });
    return json({ message: `unmocked ${method} ${path}` }, 404);
  };
}
const mutating = (calls) => calls.filter((c) => c.method !== "GET");

test("repo-edit: truthy non-boolean approved never commits (preview only)", async () => {
  for (const approved of [...TRUTHY_NON_BOOLEANS, false, undefined, null, 0]) {
    const calls = [], store = makeStore();
    const r = await repoEditProject(store, "p1",
      { env: ENV, fetchImpl: makeFetch(calls), edits: EDITS, approved });
    assert.equal(r.dryRun, true, `approved=${JSON.stringify(approved)} must preview`);
    assert.equal(r.commitSha, undefined);
    assert.match(r.note, /preview only/);
    assert.deepEqual(mutating(calls), [],
      `approved=${JSON.stringify(approved)} must not mutate GitHub`);
    assert.deepEqual(store.updates, []);
  }
});

test("repo-edit: approved === true commits; dryRun === true still vetoes", async () => {
  const calls = [], store = makeStore();
  const r = await repoEditProject(store, "p1",
    { env: ENV, fetchImpl: makeFetch(calls), edits: EDITS, approved: true });
  assert.equal(r.dryRun, false);
  assert.equal(r.commitSha, "commitsha");
  assert.ok(mutating(calls).some((c) => c.method === "PATCH" && c.path.includes("/git/refs/heads/")));

  const dryCalls = [];
  const dry = await repoEditProject(makeStore(), "p1",
    { env: ENV, fetchImpl: makeFetch(dryCalls), edits: EDITS, approved: true, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.match(dry.note, /dry-run/);
  assert.deepEqual(mutating(dryCalls), []);
});

test("repo-edit: dryRun is strict too — dryRun:\"false\" is not a dry run", async () => {
  // Matches the route, which already passes dryRun: b.dryRun === true.
  // Approval still requires approved === true, so this cannot commit
  // without explicit boolean approval (covered above).
  const calls = [];
  const r = await repoEditProject(makeStore(), "p1",
    { env: ENV, fetchImpl: makeFetch(calls), edits: EDITS, approved: true, dryRun: "false" });
  assert.equal(r.dryRun, false);
  assert.equal(r.commitSha, "commitsha");
});

test("pr-review: truthy non-boolean submit never posts (preview only)", async () => {
  for (const submit of [...TRUTHY_NON_BOOLEANS, false, undefined, null, 0]) {
    const calls = [], store = makeStore();
    const r = await reviewProjectPullRequest(store, "p1",
      { env: ENV, fetchImpl: makeFetch(calls), submit, approved: true });
    assert.equal(r.submitted, false, `submit=${JSON.stringify(submit)} must preview`);
    assert.deepEqual(mutating(calls), [],
      `submit=${JSON.stringify(submit)} must not post a review`);
    assert.deepEqual(store.logs, []);
  }
});

test("pr-review: submit:true + non-boolean approved is rejected (409, no post)", async () => {
  for (const approved of [...TRUTHY_NON_BOOLEANS, false, undefined, null, 0]) {
    const calls = [], store = makeStore();
    await assert.rejects(
      reviewProjectPullRequest(store, "p1",
        { env: ENV, fetchImpl: makeFetch(calls), submit: true, approved }),
      (e) => e.statusCode === 409 && /approved:true required/.test(e.message),
      `approved=${JSON.stringify(approved)} must be rejected`);
    assert.deepEqual(mutating(calls), [],
      `approved=${JSON.stringify(approved)} must not post a review`);
    assert.deepEqual(store.logs, []);
  }
});

test("pr-review: submit === true + approved === true posts exactly once", async () => {
  const calls = [], store = makeStore();
  const r = await reviewProjectPullRequest(store, "p1",
    { env: ENV, fetchImpl: makeFetch(calls), submit: true, approved: true });
  assert.equal(r.submitted, true);
  assert.equal(r.posted.id, 42);
  assert.deepEqual(mutating(calls).map((c) => `${c.method} ${c.path}`),
    ["POST /repos/octo/demo/pulls/7/reviews"]);
});
