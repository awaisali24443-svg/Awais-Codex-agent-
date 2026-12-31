// Push-gate recompute + project push (split from backend.js; backend.js re-exports).
import { hasBody } from "../preview-deploy/backend.js";
import { MAX_FILES, githubConfigured, redactGithubError,
  cleanName, cleanBranch, cleanPath, assertPushableFile, slugifyRepo } from "./guards.js";
import { createGitHubClient } from "./client.js";
// Push-gate recompute at the GitHub boundary (audit P1 f2): completeness
// is derived from the store HERE, never trusted from caller arguments —
// omitting (or lying about) missingMissions/summaryOnly/hasDeployApproval
// must not bypass spec/code/QA/security/video/deploy verification.
// Mirrors pipeline pushGateMissing (pipeline imports this module, so the
// logic cannot be shared by import without a cycle — keep in sync):
// every non-superseded pipeline mission per factory done (superseded =
// terminal status from supersedeMission), code with a real artifact body.
export function recomputePushGate(store, projectId) {
  const hasGateApproval = (gate) => store.all("approvals",
    (a) => a.projectId === projectId && a.gate === gate && a.decision === "approved").length > 0;
  const missing = [];
  if (!hasGateApproval("spec")) missing.push("spec approval");
  const doneIds = new Set(store.all("missions",
    (m) => m.projectId === projectId && m.status === "done").map((m) => m.id));
  const arts = store.all("artifacts", (a) =>
    (a.projectId === projectId || doneIds.has(a.missionId)) && doneIds.has(a.missionId));
  const bodies = arts.filter(hasBody);
  for (const factory of ["code", "qa", "security", "video", "deploy"]) {
    const ms = store.all("missions", (m) => m.projectId === projectId && m.factory === factory
      && (!m.kind || m.kind === "task") && m.status !== "superseded");
    if (!ms.length) { missing.push(`${factory} not verified (no mission)`); continue; }
    const unfinished = ms.filter((m) => m.status !== "done");
    if (unfinished.length) {
      missing.push(`${factory} not verified (${unfinished.length} of ${ms.length} pipeline mission(s) not done: `
        + `${unfinished.map((m) => `"${m.title || m.id}" ${m.status}`).join(", ")})`);
      continue;
    }
    if (factory === "code" && !bodies.some((a) => ms.some((m) => m.id === a.missionId)))
      missing.push("code artifact body missing (summary-only — regenerate the real file)");
  }
  const namesWithBody = new Set(bodies.map((a) => a.name));
  return { missing, summaryOnly: bodies.length === 0,
    deployApproved: hasGateApproval("deploy"),
    artifactWarnings: [...new Set(arts.filter((a) => !namesWithBody.has(a.name)).map((a) => a.name))]
      .map((name) => `${name}: summary-only, no file body stored — not pushed as a file`) };
}

// Contents-API fallback eligibility (audit P1 f3): ONLY known pre-commit
// Git Data incompatibilities — Git Data/ref/tree not found (404), method
// not implemented (405/501), or an empty repository/branch with no commit
// yet (Contents API creates the first file). Non-fast-forward/conflict
// (409/422), auth/rate-limit, 5xx, timeout/network and every unknown or
// ref-update-phase error fail honestly: the atomic commit may already
// have landed, and sequential upserts would duplicate/overwrite it.
export function isAtomicCommitFallbackEligible(e) {
  if (!e || e.commitPhase !== "pre-commit") return false;
  if (e.code === "secret_scan_refused" || e.code === "blocked_push_path") return false;
  const msg = String(e.message || "");
  if (/not a fast[- ]forward|non-fast-forward|conflict/i.test(msg)) return false;
  if ([404, 405, 501].includes(e.githubStatus)) return true;
  if ([409, 422].includes(e.githubStatus) && /repository is empty|empty repository/i.test(msg)) return true;
  if (/branch .* has no commit/i.test(msg)) return true;
  return false;
}

// Push one project's verified artifacts to GitHub. This boundary
// recomputes the gate itself (above) so no route/caller can bypass it
// by calling the module directly or omitting arguments. Caller-supplied
// missingMissions can only ADD blockers (union, fail-closed); the
// hasDeployApproval callback, when given, must ALSO agree — it can
// never grant approval the store does not record.
export async function pushProjectToGitHub(store, projectId, {
  env = process.env, fetchImpl, owner, repo, branch, files, hasDeployApproval, dryRun = false,
  missingMissions = [], summaryOnly: _callerSummaryOnly = false, artifactWarnings: callerWarnings = [],
} = {}) {
  const project = store.get("projects", projectId);
  if (!project) { const e = new Error("project not found"); e.statusCode = 404; throw e; }
  const gate = recomputePushGate(store, projectId);
  const missing = [...new Set([...gate.missing,
    ...(Array.isArray(missingMissions) ? missingMissions.filter((m) => typeof m === "string" && m) : [])])];
  const summaryOnly = gate.summaryOnly;
  const artifactWarnings = Array.isArray(callerWarnings) && callerWarnings.length
    ? callerWarnings : gate.artifactWarnings;
  let callbackAgrees = true;
  if (typeof hasDeployApproval === "function") {
    try { callbackAgrees = hasDeployApproval(store, projectId, "deploy") === true; }
    catch { callbackAgrees = false; }
  }
  const approved = gate.deployApproved && callbackAgrees;
  // Explicit dry-run preview is allowed before gates complete, labelled
  // partial with the missing list. A REAL push needs deploy approval AND
  // code+qa+security+video+deploy verified (2026-12-27 live push
  // succeeded before Security verified under the old approval-only gate).
  if (!dryRun && !approved) {
    const e = new Error("deploy approval required before GitHub push — approve the deploy gate first");
    e.statusCode = 409; e.code = "deploy_approval_required"; e.missing = missing; throw e;
  }
  if (!dryRun && githubConfigured(env) && missing.length) {
    const e = new Error(`push gate incomplete: ${missing.join("; ")} — verify those missions before a real push (dry-run preview is available)`);
    e.statusCode = 409; e.code = "push_gate_incomplete"; e.missing = missing; throw e;
  }
  if (!dryRun && githubConfigured(env) && summaryOnly) {
    const e = new Error("push blocked: no real artifact bodies to push — verified missions are summary-only. Regenerate the real files first (dry-run preview is available, labelled summary-only)");
    e.statusCode = 409; e.code = "summary_only_artifacts"; e.missing = missing; throw e;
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
  // Atomic single commit for all files. Contents upserts are ONLY a
  // fallback for known pre-commit Git Data incompatibilities (f3);
  // conflict/timeout/unknown errors throw honestly with NO partial
  // overwriting upserts and no duplicate commit after timeout-after-success.
  let pushed, commitSha, atomic = true;
  try {
    const r = await gh.commitFiles(login, repoName, { branch: branchName, files: list,
      message: `WAIS Studio: ${project.name} - ${summaryOnly ? "summary index (no artifact bodies)" : "verified artifact files"}` });
    commitSha = r.commitSha;
    pushed = r.files.map((path) => ({ path, commitSha, atomic: true }));
  } catch (e) {
    if (!isAtomicCommitFallbackEligible(e)) {
      if (e.commitPhase === "ref-update" && [409, 422].includes(e.githubStatus)) {
        e.code = "atomic_commit_conflict";
        e.message += ` — atomic commit ref update was rejected (branch ${branchName} moved/conflicts); no Contents-API fallback was attempted, nothing was overwritten. Re-check the branch and push again.`;
      } else if (e.commitPhase === "ref-update") {
        e.code = "atomic_commit_outcome_unknown";
        e.message += ` — atomic commit outcome unknown: commit ${e.commitSha || "(unknown sha)"} may already be on branch ${branchName}; no Contents-API fallback was attempted, to avoid duplicate/overwriting commits. Check the branch before retrying.`;
      } else if (e.code !== "secret_scan_refused" && e.code !== "blocked_push_path") {
        e.message += " — no Contents-API fallback was attempted (only known pre-commit Git Data incompatibilities fall back; conflict/timeout/unknown errors fail honestly).";
      }
      throw e;
    }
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
