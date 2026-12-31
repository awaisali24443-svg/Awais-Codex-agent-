// GitHub REST client (split from backend.js; backend.js re-exports).
import { API_BASE, MAX_FILE_BYTES, MAX_FILES, githubConfigured, githubStatus,
  redactGithubError, cleanName, cleanBranch, cleanPath, assertPushableFile } from "./guards.js";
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
        catch { e.errors = [{ message: "(structured GitHub errors withheld — could not be scrubbed safely)" }]; }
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
      // Phase tracking (audit P1 f3): callers may fall back to Contents
      // upserts ONLY for known pre-commit incompatibilities. Once the
      // ref update starts, a timeout may mean the commit already
      // landed — falling back would duplicate/overwrite it.
      let commitPhase = "pre-commit", createdCommitSha = null;
      try {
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
        createdCommitSha = commit.sha; commitPhase = "ref-update";
        await request("PATCH", `${repoPath(owner, repo)}/git/refs/heads/${br.split("/").map(encodeURIComponent).join("/")}`, {
          sha: commit.sha, force: false });
        return { commitSha: commit.sha, files: tree.map((t) => t.path), atomic: true };
      } catch (e) {
        if (e && typeof e === "object") { e.commitPhase = commitPhase; if (createdCommitSha) e.commitSha = createdCommitSha; }
        throw e;
      }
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
        // 10 pages x 100 = GitHub's 1,000-file PR ceiling: a full last
        // page may mean more files exist. Flag it on the array (shape
        // stays an array for existing callers) instead of truncating
        // silently.
        if (page === 10) out.truncated = true;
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
