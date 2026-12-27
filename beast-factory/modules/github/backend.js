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
  let msg = String(err?.message || err || "unknown GitHub error");
  const token = typeof env.GITHUB_TOKEN === "string" ? env.GITHUB_TOKEN.trim() : "";
  if (token) msg = msg.split(token).join("[redacted]");
  // Belt and braces: scrub anything token-shaped even if it is not ours.
  msg = msg.replace(/github_pat_[A-Za-z0-9_]+/g, "[redacted]")
           .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[redacted]")
           .replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
  return msg;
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
        htmlUrl: r.html_url, defaultBranch: r.default_branch, cloneUrl: r.clone_url };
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
        htmlUrl: r.html_url, defaultBranch: r.default_branch };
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
      const p = cleanPath(path);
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
    async createPullRequest(owner, repo, { title, head, base, body = "" } = {}) {
      const t = String(title || "").trim().slice(0, 200);
      if (!t) { const e = new Error("PR title required"); e.statusCode = 400; throw e; }
      const r = await request("POST", `${repoPath(owner, repo)}/pulls`, {
        title: t, head: cleanBranch(head), base: cleanBranch(base), body: String(body || "").slice(0, 5000),
      });
      return { number: r.number, htmlUrl: r.html_url, state: r.state };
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
} = {}) {
  const project = store.get("projects", projectId);
  if (!project) { const e = new Error("project not found"); e.statusCode = 404; throw e; }
  if (typeof hasDeployApproval !== "function" || !hasDeployApproval(store, projectId, "deploy")) {
    const e = new Error("deploy approval required before GitHub push — approve the deploy gate first");
    e.statusCode = 409; e.code = "deploy_approval_required"; throw e;
  }
  const repoName = cleanName(repo || slugifyRepo(project.name), "repo name");
  const branchName = cleanBranch(branch || `wais-studio/${slugifyRepo(project.name)}`);
  const list = Array.isArray(files) ? files : [];
  if (!list.length) { const e = new Error("no files to push: verified artifacts required"); e.statusCode = 400; throw e; }
  if (list.length > MAX_FILES) { const e = new Error(`too many files (max ${MAX_FILES})`); e.statusCode = 400; throw e; }
  const paths = list.map((f) => cleanPath(f?.path));

  if (dryRun || !githubConfigured(env)) {
    // Honest preview: names exactly what WOULD happen; pushes nothing.
    return { dryRun: true, configured: githubConfigured(env), projectId,
      repo: repoName, branch: branchName, files: paths,
      note: githubConfigured(env)
        ? "dry-run preview — nothing pushed"
        : "GITHUB_TOKEN not set on the server — preview only, nothing pushed. Add the PAT to Vercel env GITHUB_TOKEN and redeploy." };
  }

  const gh = createGitHubClient({ env, fetchImpl });
  const login = owner ? cleanName(owner, "owner") : (await gh.getAuthenticatedUser()).login;
  let repoInfo;
  try { repoInfo = await gh.getRepo(login, repoName); }
  catch (e) {
    if (e.githubStatus !== 404) throw e;
    repoInfo = await gh.createRepo({ name: repoName, private: true,
      description: `WAIS Studio client project: ${project.name}` });
  }
  if (branchName !== repoInfo.defaultBranch) {
    try { await gh.getBranch(login, repoName, branchName); }
    catch (e) {
      if (e.githubStatus !== 404) throw e;
      await gh.createBranch(login, repoName, branchName, repoInfo.defaultBranch);
    }
  }
  const pushed = [];
  for (const f of list) {
    pushed.push(await gh.upsertFile(login, repoName, {
      path: f.path, content: f.content, branch: branchName,
      message: `WAIS Studio: ${project.name} — ${cleanPath(f.path)}`,
    }));
  }
  const commitSha = pushed[pushed.length - 1]?.commitSha || null;
  const record = { owner: login, repo: repoName, branch: branchName,
    url: repoInfo.htmlUrl, commitSha, files: paths, at: new Date().toISOString() };
  store.update("projects", projectId, { github: record });
  store.log("github.pushed", { projectId, repo: `${login}/${repoName}`, branch: branchName, commitSha, files: paths.length });
  return { dryRun: false, configured: true, projectId, ...record, pushed };
}
