// GitHub integration — push verified project artifacts to GitHub after the
// deploy approval gate, and read back repo / workflow / deployment status.
//
// Security contract (non-negotiable):
// - Token comes ONLY from server env GITHUB_TOKEN (Vercel env in prod).
//   It is never stored in the store, never logged, never returned, and is
//   redacted from every error this module throws.
// - Missing token = fail closed (503-class error), never a fake success.
// - Repos are created PRIVATE unless the caller explicitly says otherwise.
// - This module never deploys anything; it pushes code and reads status.
//   Deployment stays behind Awais's deploy approval + the host (Vercel).

import { redactSecrets } from "../security/backend.js";
const API_BASE = "https://api.github.com";
const MAX_FILE_BYTES = 900_000; // Contents API practical ceiling per file
const MAX_FILES = 100;

export const githubConfigured = (env = process.env) =>
  typeof env.GITHUB_TOKEN === "string" && env.GITHUB_TOKEN.trim().length > 0;

// Boolean only — no token, no last-4 hint leaves this module.
export function githubStatus(env = process.env) {
  return { configured: githubConfigured(env), tokenSource: githubConfigured(env) ? "env:GITHUB_TOKEN" : null };
}

export function redactGithubError(err, env = process.env) {
  const token = typeof env.GITHUB_TOKEN === "string" ? env.GITHUB_TOKEN.trim() : "";
  // Exact token + every secret shape (shared redactSecrets).
  return redactSecrets(String(err?.message || err || "unknown GitHub error"), [token]);
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
function cleanName(v, label) {
  const s = typeof v === "string" ? v.trim() : "";
  if (!NAME_RE.test(s) || s.includes("..")) {
    const e = new Error(`invalid ${label}: use letters, digits, dot, dash, underscore (max 100)`);
    e.statusCode = 400; throw e;
  }
  return s;
}
function cleanBranch(v) {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s.length > 200 || s.includes("..") || s.startsWith("/") || s.endsWith("/") ||
      /[\s~^:?*[\]\\]/.test(s) || s.endsWith(".lock")) {
    const e = new Error("invalid branch name"); e.statusCode = 400; throw e;
  }
  return s;
}
function cleanPath(v) {
  const s = typeof v === "string" ? v.trim().replace(/^\/+/, "") : "";
  if (!s || s.length > 400 || s.split("/").some((p) => !p || p === "." || p === "..") || /[\0-\x1f]/.test(s)) {
    const e = new Error(`invalid file path: ${String(v).slice(0, 80)}`); e.statusCode = 400; throw e;
  }
  return s;
}
// Push blast-radius guards: workflow files can run arbitrary CI with repo
// secrets, .git/** is never content. Secret scan refuses credential-shaped
// values, listing the PATH only — the value never reaches an error/log.
const SECRET_PATTERNS = [
  ["github fine-grained PAT", /github_pat_[A-Za-z0-9_]{20,}/],
  ["github token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ["bearer token", /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/],
  ["google api key", /AIza[0-9A-Za-z_-]{20,}/],
  ["private key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["credential assignment", /(?:^|\n)\s*(?:export\s+)?[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH)[A-Za-z0-9_]*\s*[:=]\s*["']?(?!example|placeholder|changeme|your[-_]|xxx|<)[A-Za-z0-9._~+/=-]{20,}/i],
  ["database url with credentials", /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s/:@]+:(?!pass(?:word)?@|changeme@|example@|xxx|<|your[-_])[^\s/@]+@/i],
  ["aws access key", /\bAKIA[0-9A-Z]{16}\b/],
];
export function scanForSecrets(content) {
  const text = String(content ?? "");
  for (const [label, re] of SECRET_PATTERNS) if (re.test(text)) return label;
  return null;
}
export function assertPushableFile(path, content) {
  const p = cleanPath(path);
  const base = p.split("/").pop().toLowerCase();
  if (p === ".git" || p.startsWith(".git/") || p === ".github/workflows" || p.startsWith(".github/workflows/")
      || (base.startsWith(".env") && !/\.(example|sample|template)$/.test(base))) {
    const e = new Error(`secret scan refused push path: ${p} (.github/workflows/**, .git/** and .env* are never pushed by WAIS Studio)`);
    e.statusCode = 400; e.code = "blocked_push_path"; throw e;
  }
  if (typeof content === "string") {
    const label = scanForSecrets(content);
    if (label) {
      const e = new Error(`secret scan refused push: ${p} contains a credential-shaped value (${label}) — remove it, secrets live in server env only`);
      e.statusCode = 400; e.code = "secret_scan_refused"; throw e;
    }
  }
  return p;
}
export const slugifyRepo = (name) =>
  String(name || "wais-studio-project").toLowerCase().replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "").slice(0, 100) || "wais-studio-project";

export function createGitHubClient({ env = process.env, fetchImpl } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  const token = () => (typeof env.GITHUB_TOKEN === "string" ? env.GITHUB_TOKEN.trim() : "");

  async function request(method, path, body) {
    if (!githubConfigured(env)) {
      const e = new Error("GitHub not configured: GITHUB_TOKEN is not set on the server (Vercel env). Nothing was pushed.");
      e.statusCode = 503; e.code = "github_not_configured"; throw e;
    }
    let res;
    try {
      res = await doFetch(`${API_BASE}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token()}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "user-agent": "WAIS-Studio",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
    } catch (err) {
      const e = new Error(`GitHub request failed: ${redactGithubError(err, env)}`);
      e.statusCode = 502; throw e;
    }
    const text = await res.text().catch(() => "");
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON error body */ }
    if (!res.ok) {
      const detail = data?.message || text.slice(0, 200) || res.statusText || "error";
      const e = new Error(redactGithubError(`GitHub ${method} ${path} -> ${res.status}: ${detail}`, env));
      e.statusCode = res.status === 401 || res.status === 403 ? 502 : (res.status === 404 ? 404 : 502);
      e.githubStatus = res.status;
      if (data?.errors !== undefined) {
        // Preserve GitHub's structured errors (e.g. PR 422 detail), scrubbed.
        try { e.errors = JSON.parse(redactGithubError(JSON.stringify(data.errors), env)); }
        catch { e.errors = data.errors; }
        e.githubErrors = e.errors;
      }
      throw e;
    }
    return data;
  }

  const repoPath = (owner, repo) => `/repos/${cleanName(owner, "owner")}/${cleanName(repo, "repo")}`;

  return {
    configured: () => githubConfigured(env),
    status: () => githubStatus(env),

    async getAuthenticatedUser() {
      const u = await request("GET", "/user");
      return { login: u.login, id: u.id, htmlUrl: u.html_url };
    },
    async getRepo(owner, repo) {
      const r = await request("GET", repoPath(owner, repo));
      return { owner: r.owner?.login, name: r.name, fullName: r.full_name, private: r.private,
        description: r.description || "", htmlUrl: r.html_url, defaultBranch: r.default_branch, cloneUrl: r.clone_url };
    },
    // Private by default — a client repo is never public by accident.
    async createRepo({ name, description = "", private: isPrivate = true, autoInit = true } = {}) {
      const r = await request("POST", "/user/repos", {
        name: cleanName(name, "repo name"),
        description: String(description || "").slice(0, 350),
        private: isPrivate !== false,
        auto_init: autoInit !== false,
      });
      return { owner: r.owner?.login, name: r.name, fullName: r.full_name, private: r.private,
        description: r.description || "", htmlUrl: r.html_url, defaultBranch: r.default_branch };
    },
    async getBranch(owner, repo, branch) {
      const b = await request("GET", `${repoPath(owner, repo)}/branches/${encodeURIComponent(cleanBranch(branch))}`);
      return { name: b.name, commitSha: b.commit?.sha || null };
    },
    async createBranch(owner, repo, branch, fromBranch) {
      const base = await this.getBranch(owner, repo, fromBranch);
      if (!base.commitSha) { const e = new Error(`base branch ${fromBranch} has no commit`); e.statusCode = 409; throw e; }
      const r = await request("POST", `${repoPath(owner, repo)}/git/refs`, {
        ref: `refs/heads/${cleanBranch(branch)}`, sha: base.commitSha,
      });
      return { ref: r.ref, commitSha: r.object?.sha || base.commitSha };
    },
    // Contents API upsert: GET existing sha (update) or create fresh.
    async upsertFile(owner, repo, { path, content, message, branch } = {}) {
      const p = assertPushableFile(path, content);
      if (typeof content !== "string") { const e = new Error(`file content must be text: ${p}`); e.statusCode = 400; throw e; }
      if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) {
        const e = new Error(`file too large for Contents API (max ${MAX_FILE_BYTES} bytes): ${p}`); e.statusCode = 400; throw e;
      }
      const br = branch ? cleanBranch(branch) : null;
      let sha = null;
      try {
        const existing = await request("GET",
          `${repoPath(owner, repo)}/contents/${p.split("/").map(encodeURIComponent).join("/")}${br ? `?ref=${encodeURIComponent(br)}` : ""}`);
        sha = existing?.sha || null;
      } catch (e) {
        if (e.githubStatus !== 404) throw e; // only "not there yet" means create
      }
      const r = await request("PUT", `${repoPath(owner, repo)}/contents/${p.split("/").map(encodeURIComponent).join("/")}`, {
        message: String(message || `WAIS Studio: ${sha ? "update" : "add"} ${p}`).slice(0, 200),
        content: Buffer.from(content, "utf8").toString("base64"),
        ...(br ? { branch: br } : {}),
        ...(sha ? { sha } : {}),
      });
      return { path: p, created: !sha, commitSha: r.commit?.sha || null, htmlUrl: r.content?.html_url || null };
    },
    // GitHub Pages (sprint P3 deploy target). POST creates, PUT updates;
    // 409 = already enabled. Returns the Pages html_url GitHub confirms.
    async enablePages(owner, repo, { branch = "main", path = "/" } = {}) {
      const body = { source: { branch: cleanBranch(branch), path } };
      try {
        const r = await request("POST", `${repoPath(owner, repo)}/pages`, body);
        return { htmlUrl: r.html_url || null, status: r.status || "built" };
      } catch (e) {
        if (e.githubStatus !== 409) throw e;
        await request("PUT", `${repoPath(owner, repo)}/pages`, body);
        const r = await request("GET", `${repoPath(owner, repo)}/pages`);
        return { htmlUrl: r.html_url || null, status: r.status || "built" };
      }
    },
    async createPullRequest(owner, repo, { title, head, base, body = "" } = {}) {
      const t = String(title || "").trim().slice(0, 200);
      if (!t) { const e = new Error("PR title required"); e.statusCode = 400; throw e; }
      const r = await request("POST", `${repoPath(owner, repo)}/pulls`, {
        title: t, head: cleanBranch(head), base: cleanBranch(base), body: String(body || "").slice(0, 5000),
      });
      return { number: r.number, htmlUrl: r.html_url, state: r.state };
    },
    // PR after push (docs: https://docs.github.com/en/rest/pulls/pulls):
    // list open PRs for head owner:branch -> base first (idempotent
    // re-push), create only if none; a 422 on create (race / already
    // exists) lists again before giving up.
    async listPullRequests(owner, repo, { head, base, state = "open" } = {}) {
      const q = new URLSearchParams({ state });
      if (head) q.set("head", `${cleanName(owner, "owner")}:${cleanBranch(head)}`);
      if (base) q.set("base", cleanBranch(base));
      const r = await request("GET", `${repoPath(owner, repo)}/pulls?${q}`);
      return (Array.isArray(r) ? r : []).map((pr) => ({ number: pr.number, url: pr.html_url, state: pr.state }));
    },
    async ensurePullRequest(owner, repo, { title, head, base, body = "" } = {}) {
      const existing = await this.listPullRequests(owner, repo, { head, base });
      if (existing.length) return { ...existing[0], existing: true };
      try {
        const pr = await this.createPullRequest(owner, repo, { title, head, base, body });
        return { number: pr.number, url: pr.htmlUrl, state: pr.state, existing: false };
      } catch (e) {
        if (e.githubStatus === 422) {
          const again = await this.listPullRequests(owner, repo, { head, base }).catch(() => []);
          if (again.length) return { ...again[0], existing: true };
        }
        throw e;
      }
    },
    // Atomic multi-file commit via Git Data API (research P1-6):
    // ref -> base commit/tree -> blobs -> tree -> commit -> update ref.
    // One commit for all files; Contents API remains single-file fallback.
    async commitFiles(owner, repo, { branch, files, message } = {}) {
      const br = cleanBranch(branch);
      const list = Array.isArray(files) ? files : [];
      if (!list.length) { const e = new Error("no files to commit"); e.statusCode = 400; throw e; }
      if (list.length > MAX_FILES) { const e = new Error(`too many files (max ${MAX_FILES})`); e.statusCode = 400; throw e; }
      // Validate EVERY file (path, secret scan, size, duplicates) before
      // creating any blob — a late refusal must not leave partial work.
      const seenPaths = new Set();
      for (const f of list) {
        const p = assertPushableFile(f?.path, f?.content);
        if (seenPaths.has(p.toLowerCase())) { const e = new Error(`duplicate file path in push: ${p}`); e.statusCode = 400; throw e; }
        seenPaths.add(p.toLowerCase());
        if (typeof f.content !== "string") { const e = new Error(`file content must be text: ${p}`); e.statusCode = 400; throw e; }
        if (Buffer.byteLength(f.content, "utf8") > MAX_FILE_BYTES) { const e = new Error(`file too large (max ${MAX_FILE_BYTES} bytes): ${p}`); e.statusCode = 400; throw e; }
      }
      const head = await this.getBranch(owner, repo, br);
      if (!head.commitSha) { const e = new Error(`branch ${br} has no commit`); e.statusCode = 409; throw e; }
      const baseCommit = await request("GET", `${repoPath(owner, repo)}/git/commits/${head.commitSha}`);
      const tree = [];
      for (const f of list) {
        const p = assertPushableFile(f?.path, f?.content);
        if (typeof f.content !== "string") { const e = new Error(`file content must be text: ${p}`); e.statusCode = 400; throw e; }
        if (Buffer.byteLength(f.content, "utf8") > MAX_FILE_BYTES) { const e = new Error(`file too large (max ${MAX_FILE_BYTES} bytes): ${p}`); e.statusCode = 400; throw e; }
        const blob = await request("POST", `${repoPath(owner, repo)}/git/blobs`, {
          content: Buffer.from(f.content, "utf8").toString("base64"), encoding: "base64" });
        tree.push({ path: p, mode: "100644", type: "blob", sha: blob.sha });
      }
      const newTree = await request("POST", `${repoPath(owner, repo)}/git/trees`, {
        base_tree: baseCommit.tree?.sha, tree });
      const commit = await request("POST", `${repoPath(owner, repo)}/git/commits`, {
        message: String(message || "WAIS Studio: verified artifacts").slice(0, 200),
        tree: newTree.sha, parents: [head.commitSha] });
      await request("PATCH", `${repoPath(owner, repo)}/git/refs/heads/${br.split("/").map(encodeURIComponent).join("/")}`, {
        sha: commit.sha, force: false });
      return { commitSha: commit.sha, files: tree.map((t) => t.path), atomic: true };
    },
    // Repo-wide read: recursive tree + single file body (text only,
    // size-capped). Binary/oversize files are refused honestly.
    async getTree(owner, repo, ref) {
      const r = await request("GET", `${repoPath(owner, repo)}/git/trees/${encodeURIComponent(cleanBranch(ref))}?recursive=1`);
      return { truncated: r.truncated === true,
        entries: (r.tree || []).filter((t) => t.type === "blob")
          .map((t) => ({ path: t.path, size: t.size ?? null, sha: t.sha })) };
    },
    async getFile(owner, repo, path, ref) {
      const p = cleanPath(path);
      const r = await request("GET",
        `${repoPath(owner, repo)}/contents/${p.split("/").map(encodeURIComponent).join("/")}${ref ? `?ref=${encodeURIComponent(cleanBranch(ref))}` : ""}`);
      if (Array.isArray(r) || r.type !== "file") { const e = new Error(`not a file: ${p}`); e.statusCode = 400; throw e; }
      if ((r.size || 0) > MAX_FILE_BYTES) { const e = new Error(`file too large to edit (max ${MAX_FILE_BYTES} bytes): ${p}`); e.statusCode = 400; throw e; }
      const content = Buffer.from(String(r.content || "").replace(/\n/g, ""), "base64").toString("utf8");
      if (content.includes("\0")) { const e = new Error(`binary file cannot be text-edited: ${p}`); e.statusCode = 400; throw e; }
      return { path: p, content, sha: r.sha, size: r.size };
    },
    async getPullRequest(owner, repo, number) {
      const n = Number(number);
      if (!Number.isInteger(n) || n < 1) { const e = new Error("invalid PR number"); e.statusCode = 400; throw e; }
      const r = await request("GET", `${repoPath(owner, repo)}/pulls/${n}`);
      return { number: r.number, title: r.title, state: r.state, url: r.html_url,
        head: r.head?.ref, base: r.base?.ref, draft: r.draft === true,
        additions: r.additions, deletions: r.deletions, changedFiles: r.changed_files };
    },
    async listPullRequestFiles(owner, repo, number) {
      const n = Number(number);
      if (!Number.isInteger(n) || n < 1) { const e = new Error("invalid PR number"); e.statusCode = 400; throw e; }
      const out = [];
      for (let page = 1; page <= 10; page++) {
        const r = await request("GET", `${repoPath(owner, repo)}/pulls/${n}/files?per_page=100&page=${page}`);
        const batch = Array.isArray(r) ? r : [];
        out.push(...batch.map((f) => ({ filename: f.filename, status: f.status,
          additions: f.additions, deletions: f.deletions, changes: f.changes,
          ...(typeof f.patch === "string" ? { patch: f.patch } : {}) })));
        if (batch.length < 100) break;
      }
      return out;
    },
    // Post a PR review. Event is allowlisted; inline comments capped.
    async createReview(owner, repo, number, { event, body, comments = [] } = {}) {
      const n = Number(number);
      if (!Number.isInteger(n) || n < 1) { const e = new Error("invalid PR number"); e.statusCode = 400; throw e; }
      if (!["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(event)) {
        const e = new Error("review event must be APPROVE, REQUEST_CHANGES or COMMENT"); e.statusCode = 400; throw e; }
      const safeComments = (Array.isArray(comments) ? comments : []).slice(0, 30)
        .filter((c) => c && Number.isInteger(c.line) && c.line > 0)
        .map((c) => ({ path: cleanPath(c.path), line: c.line, side: "RIGHT",
          body: String(c.body || "").slice(0, 1000) }));
      const r = await request("POST", `${repoPath(owner, repo)}/pulls/${n}/reviews`, {
        event, body: String(body || "").slice(0, 10000), comments: safeComments });
      return { id: r.id, state: r.state, url: r.html_url };
    },
    async listWorkflowRuns(owner, repo, { branch, perPage = 10 } = {}) {
      const q = new URLSearchParams({ per_page: String(Math.min(50, Math.max(1, perPage | 0 || 10))) });
      if (branch) q.set("branch", cleanBranch(branch));
      const r = await request("GET", `${repoPath(owner, repo)}/actions/runs?${q}`);
      return (r.workflow_runs || []).map((w) => ({ id: w.id, name: w.name, status: w.status,
        conclusion: w.conclusion, branch: w.head_branch, commitSha: w.head_sha, htmlUrl: w.html_url, createdAt: w.created_at }));
    },
    async listDeployments(owner, repo, { perPage = 10 } = {}) {
      const r = await request("GET", `${repoPath(owner, repo)}/deployments?per_page=${Math.min(50, Math.max(1, perPage | 0 || 10))}`);
      return (Array.isArray(r) ? r : []).map((d) => ({ id: d.id, environment: d.environment,
        ref: d.ref, commitSha: d.sha, createdAt: d.created_at }));
    },
  };
}

// Push one project's verified artifacts to GitHub. The caller (pipeline)
// owns the approval check; this function ALSO refuses without it so no
// route can bypass the gate by calling the module directly.
export async function pushProjectToGitHub(store, projectId, {
  env = process.env, fetchImpl, owner, repo, branch, files, hasDeployApproval, dryRun = false,
  missingMissions = [], summaryOnly = false, artifactWarnings = [],
} = {}) {
  const project = store.get("projects", projectId);
  if (!project) { const e = new Error("project not found"); e.statusCode = 404; throw e; }
  const missing = Array.isArray(missingMissions) ? missingMissions : [];
  const approved = typeof hasDeployApproval === "function" && hasDeployApproval(store, projectId, "deploy");
  // Explicit dry-run preview is allowed before gates complete, labelled
  // partial with the missing list. A REAL push needs deploy approval AND
  // qa+security+video+deploy verified (pipeline computes missingMissions;
  // 2026-12-27 live push succeeded before Security verified under the old
  // approval-only gate — this closes it).
  if (!dryRun && !approved) {
    const e = new Error("deploy approval required before GitHub push — approve the deploy gate first");
    e.statusCode = 409; e.code = "deploy_approval_required"; e.missing = missing; throw e;
  }
  if (!dryRun && githubConfigured(env) && missing.length) {
    const e = new Error(`push gate incomplete: ${missing.join("; ")} — verify those missions before a real push (dry-run preview is available)`);
    e.statusCode = 409; e.code = "push_gate_incomplete"; e.missing = missing; throw e;
  }
  // Re-push keeps the recorded repo/branch (no collision re-check).
  const recorded = project.github?.repo ? project.github : null;
  const keepRecorded = recorded && (!repo || repo === recorded.repo);
  let repoName = cleanName(keepRecorded ? recorded.repo : (repo || slugifyRepo(project.name)), "repo name");
  const branchName = cleanBranch(branch || (keepRecorded && recorded.branch) || `wais-studio/${slugifyRepo(project.name)}`);
  const list = Array.isArray(files) ? files : [];
  if (!list.length) { const e = new Error("no files to push: verified artifacts required"); e.statusCode = 400; throw e; }
  if (list.length > MAX_FILES) { const e = new Error(`too many files (max ${MAX_FILES})`); e.statusCode = 400; throw e; }
  const paths = list.map((f) => assertPushableFile(f?.path, f?.content));
  if (new Set(paths.map((p) => p.toLowerCase())).size !== paths.length) {
    const e = new Error("duplicate file path in push"); e.statusCode = 400; throw e;
  }
  for (const [i, f] of list.entries())
    if (typeof f?.content !== "string") { const e = new Error(`file content must be text: ${paths[i]}`); e.statusCode = 400; throw e; }

  if (dryRun || !githubConfigured(env)) {
    // Honest preview: names exactly what WOULD happen; pushes nothing.
    const partial = missing.length > 0 || !approved || summaryOnly;
    return { dryRun: true, configured: githubConfigured(env), projectId,
      repo: repoName, branch: branchName, files: paths, partial, missing, summaryOnly, artifactWarnings,
      ...(!approved ? { deployApprovalMissing: true } : {}),
      note: (summaryOnly ? "SUMMARY-ONLY preview - no real artifact file bodies; README/WAIS-ARTIFACTS.md are summaries, not the product. A real push is blocked until real files exist. " : "") + (partial && !summaryOnly ? `partial preview — missing: ${[...(!approved ? ["deploy approval"] : []), ...missing].join("; ")}. ` : "")
        + (githubConfigured(env)
          ? "dry-run preview — nothing pushed"
          : "GITHUB_TOKEN not set on the server — preview only, nothing pushed. Add the PAT to Vercel env GITHUB_TOKEN and redeploy.") };
  }

  const gh = createGitHubClient({ env, fetchImpl });
  const login = owner ? cleanName(owner, "owner")
    : (keepRecorded && recorded.owner) || (await gh.getAuthenticatedUser()).login;
  const expectedDescription = `WAIS Studio client project: ${project.name}`;
  const otherProjectUses = (name) => store.all("projects",
    (x) => x.id !== projectId && x.github?.repo === name && (!x.github.owner || x.github.owner === login)).length > 0;
  let repoInfo = null;
  // Duplicate-name collision: an existing repo that is not recognisably
  // THIS project (description mismatch, no github record here) or is
  // recorded by another project must not receive this project's files —
  // fall back to slug + "-" + projectId prefix instead.
  for (const candidate of keepRecorded ? [repoName]
      : [repoName, `${repoName.slice(0, 93)}-${projectId.slice(0, 6)}`, `${repoName.slice(0, 87)}-${projectId.slice(0, 12)}`]) {
    repoName = cleanName(candidate, "repo name");
    try { repoInfo = await gh.getRepo(login, repoName); }
    catch (e) {
      if (e.githubStatus !== 404) throw e;
      repoInfo = await gh.createRepo({ name: repoName, private: true, description: expectedDescription });
      break;
    }
    if (keepRecorded || (repoInfo.description === expectedDescription && !otherProjectUses(repoName))) break;
    repoInfo = null; // collision: try the suffixed name
  }
  if (!repoInfo) { const e = new Error(`repo name collision for ${repoName}: could not find a free WAIS Studio repo name`); e.statusCode = 409; throw e; }
  if (branchName === repoInfo.defaultBranch) {
    const e = new Error(`refused push to default branch "${branchName}" — WAIS Studio pushes to a wais-studio/* branch and opens a PR`);
    e.statusCode = 409; e.code = "default_branch_refused"; throw e;
  }
  try { await gh.getBranch(login, repoName, branchName); }
  catch (e) {
    if (e.githubStatus !== 404) throw e;
    await gh.createBranch(login, repoName, branchName, repoInfo.defaultBranch);
  }
  // Atomic single commit for all files; on Git Data failure fall back to
  // per-file Contents upserts and record which path landed (honest).
  let pushed, commitSha, atomic = true;
  try {
    const r = await gh.commitFiles(login, repoName, { branch: branchName, files: list,
      message: `WAIS Studio: ${project.name} - ${summaryOnly ? "summary index (no artifact bodies)" : "verified artifact files"}` });
    commitSha = r.commitSha;
    pushed = r.files.map((path) => ({ path, commitSha, atomic: true }));
  } catch (e) {
    if (e.code === "secret_scan_refused" || e.code === "blocked_push_path") throw e;
    atomic = false; pushed = [];
    for (const f of list) pushed.push(await gh.upsertFile(login, repoName, {
      path: f.path, content: f.content, branch: branchName,
      message: `WAIS Studio: ${project.name} — ${cleanPath(f.path)}` }));
    commitSha = pushed[pushed.length - 1]?.commitSha || null;
  }
  // PR after push: failure is partial (prError), never a throw after files
  // already landed — the push record must still be saved honestly.
  let pr = null, prError = null;
  try {
    pr = await gh.ensurePullRequest(login, repoName, {
      title: `WAIS Studio: ${project.name}`, head: branchName, base: repoInfo.defaultBranch,
      body: summaryOnly ? `SUMMARY-ONLY bundle for ${project.name}: no real artifact file bodies included - summaries only, do not merge as a deliverable.` : `Verified WAIS Studio artifact files for ${project.name} (real bodies, latest per name; WAIS-ARTIFACTS.md is the summary index). Spec + deploy approvals recorded; code/QA/security/video/deploy verified. Secrets live in server env only.${artifactWarnings.length ? ` Summary-only, not pushed as files: ${artifactWarnings.join("; ")}` : ""}`,
    });
  } catch (e) { prError = redactGithubError(e, env); }
  const record = { owner: login, repo: repoName, branch: branchName,
    url: repoInfo.htmlUrl, commitSha, files: paths, atomic, summaryOnly, artifactWarnings, at: new Date().toISOString(),
    ...(pr ? { pr } : {}), ...(prError ? { prError } : {}) };
  store.update("projects", projectId, { github: record });
  store.log("github.pushed", { projectId, repo: `${login}/${repoName}`, branch: branchName, commitSha, files: paths.length,
    pr: pr?.number || null, prError: prError || null });
  return { dryRun: false, configured: true, projectId, ...record, pushed };
}
