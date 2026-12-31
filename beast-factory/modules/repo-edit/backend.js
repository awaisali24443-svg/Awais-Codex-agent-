// Repo-wide edit + PR review (Cursor/Devin gap, 2026-12-30).
// Pure planning/review logic here; GitHub I/O stays in modules/github.
// Safety: edits are find/replace with occurrence proof (never blind
// overwrite), every result secret-scanned + push-path guarded, apply is
// project-scoped to the recorded repo/branch and approval-gated in the
// route. Review is deterministic evidence, not a model opinion: blocking
// findings force REQUEST_CHANGES, approval is impossible with blockers.
import { assertPushableFile, scanForSecrets, createGitHubClient, redactGithubError } from "../github/backend.js";

const MAX_EDITS = 50, MAX_FILES = 100;
const err = (m, code = 400) => { const e = new Error(m); e.statusCode = code; return e; };
const countOccurrences = (hay, needle) => {
  let n = 0, i = 0;
  while ((i = hay.indexOf(needle, i)) !== -1) { n++; i += needle.length; }
  return n;
};
// Line diff counts via LCS on lines (files are capped; O(n*m) with a
// guard — huge files fall back to changed-line estimate, labelled).
export function diffStats(before, after) {
  const a = String(before).split("\n"), b = String(after).split("\n");
  if (a.length * b.length > 400_000) {
    const setA = new Map(); for (const l of a) setA.set(l, (setA.get(l) || 0) + 1);
    let common = 0; for (const l of b) { const c = setA.get(l) || 0; if (c) { common++; setA.set(l, c - 1); } }
    return { added: b.length - common, removed: a.length - common, approximate: true };
  }
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const common = dp[0][0];
  return { added: b.length - common, removed: a.length - common, approximate: false };
}

// edits: [{path, find, replace, expectedOccurrences?}] and/or
//        [{path, content}] for a full-file set (new file or rewrite).
// files: [{path, content}] current repo contents for edited paths.
// Returns changed files only + per-edit proof. Throws on any mismatch —
// a partial plan is never returned.
export function planRepoEdit({ files = [], edits = [] } = {}) {
  if (!Array.isArray(edits) || !edits.length) throw err("edits required: at least one {path, find, replace} or {path, content}");
  if (edits.length > MAX_EDITS) throw err(`too many edits (max ${MAX_EDITS})`);
  const current = new Map();
  for (const f of files) if (f && typeof f.path === "string") current.set(f.path, String(f.content ?? ""));
  const working = new Map(current), proof = [];
  for (const [i, e] of edits.entries()) {
    const path = assertPushableFile(e?.path, typeof e?.content === "string" ? e.content : e?.replace);
    if (typeof e.content === "string") {
      working.set(path, e.content);
      proof.push({ index: i, path, kind: current.has(path) ? "rewrite" : "create" });
      continue;
    }
    if (typeof e.find !== "string" || !e.find || typeof e.replace !== "string")
      throw err(`edit ${i} (${path}): find (non-empty) and replace strings required`);
    if (!working.has(path)) throw err(`edit ${i}: ${path} not in repo contents — fetch it first or use {path, content} to create`, 404);
    const body = working.get(path), found = countOccurrences(body, e.find);
    const expected = e.expectedOccurrences === undefined ? 1 : e.expectedOccurrences;
    if (!Number.isInteger(expected) || expected < 1) throw err(`edit ${i} (${path}): expectedOccurrences must be a positive integer`);
    if (found !== expected)
      throw err(`edit ${i} (${path}): find text occurs ${found} time(s), expected ${expected} — refusing ambiguous/stale edit`, 409);
    working.set(path, body.split(e.find).join(e.replace));
    proof.push({ index: i, path, kind: "find-replace", occurrences: found });
  }
  const changed = [];
  for (const [path, content] of working) {
    const before = current.get(path);
    if (before === content) continue;
    assertPushableFile(path, content); // final body secret scan
    changed.push({ path, content, created: before === undefined,
      ...diffStats(before ?? "", content) });
  }
  if (!changed.length) throw err("edits produced no change", 409);
  if (changed.length > MAX_FILES) throw err(`too many changed files (max ${MAX_FILES})`);
  return { changed, proof,
    totals: { files: changed.length,
      added: changed.reduce((s, c) => s + c.added, 0),
      removed: changed.reduce((s, c) => s + c.removed, 0) } };
}

// ---- PR review -------------------------------------------------------
// Parse added lines with new-file line numbers from a unified patch.
export function addedLines(patch) {
  const out = []; let line = 0;
  for (const raw of String(patch || "").split("\n")) {
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { line = Number(hunk[1]); continue; }
    if (raw.startsWith("+") && !raw.startsWith("+++")) out.push({ line: line++, text: raw.slice(1) });
    else if (!raw.startsWith("-") && !raw.startsWith("\\")) line++;
  }
  return out;
}
const RISKY = [
  ["eval / Function constructor", /\beval\s*\(|new Function\s*\(/, "blocker"],
  ["innerHTML assignment (XSS risk)", /\.innerHTML\s*=/, "warning"],
  ["shell exec with interpolation", /\bexec(?:Sync)?\s*\(\s*`[^`]*\$\{/, "blocker"],
  ["TLS verification disabled", /rejectUnauthorized\s*:\s*false/, "warning"],
  ["debug console.log", /\bconsole\.log\s*\(/, "info"],
  ["TODO/FIXME left in code", /\b(?:TODO|FIXME)\b/, "info"],
];
// files: GitHub PR files [{filename,status,additions,deletions,patch}]
export function reviewPullRequestFiles(files = []) {
  const list = Array.isArray(files) ? files : [];
  const findings = [];
  const add = (severity, path, line, message) =>
    findings.push({ severity, path, ...(line ? { line } : {}), message });
  let srcChanged = false, testChanged = false;
  for (const f of list) {
    const path = String(f.filename || f.path || "");
    if (!path) continue;
    if (/(^|\/)(test|tests|__tests__)\//.test(path) || /\.test\.[a-z]+$/.test(path)) testChanged = true;
    else if (/\.(js|mjs|cjs|ts|tsx|jsx|py)$/.test(path) && f.status !== "removed") srcChanged = true;
    const base = path.split("/").pop().toLowerCase();
    if (path.startsWith(".github/workflows/")) add("blocker", path, null, "workflow file changed — CI can run with repo secrets; owner must review manually");
    if (base.startsWith(".env") && !/\.(example|sample|template)$/.test(base)) add("blocker", path, null, ".env file in PR — secrets belong in server env only");
    if (f.status === "removed") add("warning", path, null, "file deleted in this PR");
    if ((f.additions || 0) > 1000) add("warning", path, null, `very large change (+${f.additions} lines) — split or justify`);
    if (f.patch === undefined && f.status !== "removed" && (f.additions || 0) > 0)
      add("warning", path, null, "no patch returned by GitHub (binary or too large) — not reviewed line-by-line");
    for (const { line, text } of addedLines(f.patch)) {
      const secret = scanForSecrets(text);
      if (secret) add("blocker", path, line, `credential-shaped value added (${secret}) — remove and rotate if real`);
      for (const [label, re, sev] of RISKY) if (re.test(text)) add(sev, path, line, label);
    }
  }
  if (srcChanged && !testChanged)
    add("warning", "(pr)", null, "source changed with no test file changed — add/extend tests");
  if (!list.length) add("warning", "(pr)", null, "PR has no files — nothing to review");
  const blockers = findings.filter((f) => f.severity === "blocker").length;
  const warnings = findings.filter((f) => f.severity === "warning").length;
  const verdict = blockers ? "REQUEST_CHANGES" : "APPROVE";
  const comments = findings.filter((f) => f.line && f.path !== "(pr)")
    .slice(0, 30).map((f) => ({ path: f.path, line: f.line, side: "RIGHT",
      body: `[WAIS Studio review · ${f.severity}] ${f.message}` }));
  const body = `WAIS Studio deterministic PR review: ${list.length} file(s), `
    + `${blockers} blocker(s), ${warnings} warning(s), `
    + `${findings.length - blockers - warnings} info. Verdict: ${verdict}.`
    + (findings.length ? "\n\n" + findings.slice(0, 40)
        .map((f) => `- [${f.severity}] ${f.path}${f.line ? `:${f.line}` : ""} — ${f.message}`).join("\n") : "\nNo findings.");
  return { verdict, blockers, warnings, findings, comments, body, filesReviewed: list.length };
}

// ---- project-scoped orchestration ------------------------------------
// Target repo/branch/PR come ONLY from the project's recorded github
// record — an HTTP caller can never point this at an arbitrary repo.
function recordedTarget(store, projectId) {
  const project = store.get("projects", projectId);
  if (!project) throw err("project not found", 404);
  const gh = project.github;
  if (!gh?.owner || !gh?.repo || !gh?.branch)
    throw err("project has no recorded GitHub repo yet — push to GitHub first, then repo-edit/PR-review unlock", 409);
  return { project, owner: gh.owner, repo: gh.repo, branch: gh.branch, pr: gh.pr || null };
}

export async function repoEditProject(store, projectId, { env = process.env, fetchImpl, edits, message, approved = false, dryRun = false } = {}) {
  // Strict-boolean gates (bugfix4-06): only the boolean true approves a
  // commit. Truthy non-booleans — "false", "true", 1, {}, [] — are NOT
  // approval and fall back to preview; likewise only dryRun === true is
  // a dry run. Never use truthiness here: approved:"false" must not commit.
  const isApproved = approved === true;
  const isDryRun = dryRun === true;
  const { project, owner, repo, branch } = recordedTarget(store, projectId);
  const gh = createGitHubClient({ env, fetchImpl });
  const paths = [...new Set((Array.isArray(edits) ? edits : []).map((e) => e?.path).filter(Boolean))];
  const files = [];
  for (const path of paths) {
    try { files.push(await gh.getFile(owner, repo, path, branch)); }
    catch (e) { if (e.githubStatus !== 404) throw e; } // create-edit may add it
  }
  const plan = planRepoEdit({ files, edits });
  const summary = { owner, repo, branch, totals: plan.totals, proof: plan.proof,
    changed: plan.changed.map(({ content, ...c }) => c) };
  if (isDryRun || !isApproved)
    return { dryRun: true, ...summary,
      note: isApproved ? "dry-run — nothing committed" : "preview only — set approved:true to commit to the recorded branch and update the PR" };
  const r = await gh.commitFiles(owner, repo, { branch,
    files: plan.changed.map(({ path, content }) => ({ path, content })),
    message: String(message || `WAIS Studio repo-edit: ${project.name}`).slice(0, 200) });
  const repoInfo = await gh.getRepo(owner, repo);
  let pr = null, prError = null;
  try { pr = await gh.ensurePullRequest(owner, repo, { title: `WAIS Studio: ${project.name}`,
    head: branch, base: repoInfo.defaultBranch, body: `Repo-wide edit by WAIS Studio (${plan.totals.files} file(s), +${plan.totals.added}/-${plan.totals.removed}).` }); }
  catch (e) { prError = redactGithubError(e, env); }
  store.update("projects", projectId, { github: { ...project.github, commitSha: r.commitSha,
    ...(pr ? { pr } : {}), ...(prError ? { prError } : {}), at: new Date().toISOString() } });
  store.log("github.repo-edit", { projectId, repo: `${owner}/${repo}`, branch, commitSha: r.commitSha, files: plan.totals.files });
  return { dryRun: false, ...summary, commitSha: r.commitSha, ...(pr ? { pr } : {}), ...(prError ? { prError } : {}) };
}

export async function reviewProjectPullRequest(store, projectId, { env = process.env, fetchImpl, submit = false, approved = false } = {}) {
  const { owner, repo, pr } = recordedTarget(store, projectId);
  if (!pr?.number) throw err("project has no recorded PR yet — push to GitHub first", 409);
  const gh = createGitHubClient({ env, fetchImpl });
  const [prInfo, files] = await Promise.all([
    gh.getPullRequest(owner, repo, pr.number),
    gh.listPullRequestFiles(owner, repo, pr.number),
  ]);
  const review = reviewPullRequestFiles(files);
  const out = { owner, repo, pr: prInfo, ...review };
  // Strict-boolean gates (bugfix4-06), same rule as repoEditProject:
  // submit/approved must be the boolean true — "false", "true", 1, {}
  // neither submit nor approve a review.
  if (submit !== true) return { submitted: false, ...out, note: "review preview — submit:true + approved:true posts it to GitHub" };
  if (approved !== true) throw err("approved:true required to post a PR review", 409);
  const posted = await gh.createReview(owner, repo, pr.number,
    { event: review.verdict, body: review.body, comments: review.comments });
  store.log("github.pr-review", { projectId, repo: `${owner}/${repo}`, pr: pr.number, verdict: review.verdict, blockers: review.blockers });
  return { submitted: true, ...out, posted };
}
