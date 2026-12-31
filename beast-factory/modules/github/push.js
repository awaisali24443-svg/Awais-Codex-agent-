// Push-gate recompute + project push (split from backend.js; backend.js re-exports).
import { createHash, timingSafeEqual } from "node:crypto";
import { hasBody } from "../preview-deploy/backend.js";
import { MAX_FILES, MAX_FILE_BYTES, githubConfigured, redactGithubError,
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

// ---- Verified-artifact binding (bugfix4-02, bugs-3 github/push.js:107) --
// The gate above proves the PROJECT is verified; it never proved the
// caller-supplied `files` are the verified artifacts. Any caller able to
// supply files could push arbitrary content under a "verified" gate.
// Binding closes that: the expected file set is re-derived HERE from the
// store (latest body per artifact name from DONE missions of THIS
// project, plus the two generated index files pipeline/push.js builds —
// mirrored exactly, keep in sync), and every pushed file must match an
// expected path AND sha256. Subsets are allowed (pushing only app.js is
// legitimate); renamed, stale-version, tampered or invented files are
// refused before any repo/branch is created or any byte is pushed.
const sha256Hex = (content) => createHash("sha256").update(String(content)).digest("hex");
const hashMatches = (recorded, computed) =>
  typeof recorded === "string" && /^[a-f0-9]{64}$/i.test(recorded)
  && timingSafeEqual(Buffer.from(recorded.toLowerCase()), Buffer.from(computed));
// Mirror of pipeline/push.js safePushPath (pipeline imports this module,
// so sharing by import would cycle — keep in sync).
const safePushPath = (name, used) => {
  let path = String(name || "artifact").replace(/\\/g, "/").split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..").join("/") || "artifact.txt";
  if (!/\.[a-z0-9]+$/i.test(path)) path += ".txt";
  if (["readme.md", "wais-artifacts.md"].includes(path.toLowerCase())) path = `artifacts/${path}`;
  if (used.has(path.toLowerCase())) {
    const dot = path.lastIndexOf("."), stem = dot > 0 ? path.slice(0, dot) : path, ext = dot > 0 ? path.slice(dot) : "";
    let n = 2; while (used.has(`${stem}-${n}${ext}`.toLowerCase())) n++;
    path = `${stem}-${n}${ext}`;
  }
  used.add(path.toLowerCase());
  return path;
};
// Integrity of one artifact record: ownership (belongs to this project
// via a done mission of this project, and its own projectId, when set,
// agrees), recorded sha256 (when present) matches the stored body, and
// the producing mission's evidence ref (when present) agrees. (The
// cosmetic `bytes` field is NOT checked — legacy records carry
// inaccurate values; sha256 is the integrity field.) A record edited
// after verification fails here and poisons its name.
function artifactIntegrityOk(a, projectId, doneById) {
  if (!hasBody(a)) return false;
  const mission = doneById.get(a.missionId);
  if (!mission || mission.projectId !== projectId) return false;
  if (a.projectId && a.projectId !== projectId) return false;
  const computed = sha256Hex(a.content);
  if (a.sha256 != null && !hashMatches(a.sha256, computed)) return false;
  const refs = mission.evidence?.artifactRefs;
  const ref = Array.isArray(refs) ? refs.find((r) => r && r.id === a.id) : null;
  if (ref?.sha256 != null && !hashMatches(ref.sha256, computed)) return false;
  return true;
}
export function verifiedPushFiles(store, projectId) {
  const project = store.get("projects", projectId);
  if (!project) { const e = new Error("project not found"); e.statusCode = 404; throw e; }
  const doneMissions = store.all("missions",
    (m) => m.projectId === projectId && m.status === "done");
  const doneById = new Map(doneMissions.map((m) => [m.id, m]));
  const doneIds = new Set(doneById.keys());
  // Same selection as pipeline projectArtifactBodies: artifacts of done
  // missions, grouped by name, newest version first.
  const arts = store.all("artifacts", (a) =>
    (a.projectId === projectId || doneIds.has(a.missionId)) && doneIds.has(a.missionId));
  const byName = new Map();
  for (const a of arts) { if (!byName.has(a.name)) byName.set(a.name, []); byName.get(a.name).push(a); }
  const bodies = [], summaryArts = [];
  for (const versions of byName.values()) {
    const sorted = [...versions].sort((x, y) => (y.version || 1) - (x.version || 1)
      || String(y.createdAt || "").localeCompare(String(x.createdAt || "")));
    const newestBody = sorted.find(hasBody);
    // Only the NEWEST body is pushable, and only if its integrity holds:
    // a tampered/foreign newest version poisons the name rather than
    // silently falling back to a stale version nobody verified last.
    if (newestBody && artifactIntegrityOk(newestBody, projectId, doneById)) bodies.push(newestBody);
    else summaryArts.push(sorted[0]);
  }
  const summaryOnly = bodies.length === 0;
  const artifactWarnings = summaryArts
    .map((a) => `${a.name}: summary-only, no file body stored — not pushed as a file`);
  const client = store.get("clients", project.clientId);
  const used = new Set(["readme.md", "wais-artifacts.md"]);
  const realFiles = bodies.map((a) => ({ path: safePushPath(a.name, used), content: a.content,
    sha256: sha256Hex(a.content), artifactId: a.id, missionId: a.missionId, generated: false }));
  const done = doneMissions.filter((m) => m.evidence);
  // Generated index files, byte-identical to pipeline/push.js so the
  // legitimate pipeline bundle binds; any other README/WAIS content is
  // caller-invented and refused like any unverified file.
  const generated = [
    { path: "README.md", generated: true, content: `# ${project.name}\n\nClient: ${client?.name || ""}\nBuilt with WAIS Studio. Features: ${(project.intake?.features || []).join(", ")}\n\n${summaryOnly ? "WARNING: summary-only — no real artifact file bodies are included in this bundle yet. WAIS-ARTIFACTS.md is a summary index, not the product.\n" : `Real artifact files included: ${realFiles.map((f) => f.path).join(", ")}. WAIS-ARTIFACTS.md is the summary index.\n`}\nDeploy needs Awais approval. Secrets live in server env only, never in this repo.\n` },
    { path: "WAIS-ARTIFACTS.md", generated: true, content: `# WAIS artifacts index (summaries only — real files are pushed separately)\n\n` + (done.length ? done.map((m) =>
      `## ${m.factory}: ${m.title}\n\n${m.evidence.summary || ""}\n\n${(m.evidence.artifacts || []).map((a) => `- ${typeof a === "string" ? a : a?.name || "artifact"}`).join("\n")}`).join("\n\n") : "No verified artifacts yet — partial preview only.")
      + (artifactWarnings.length ? `\n\nSummary-only (no body, not pushed as files):\n${artifactWarnings.map((w) => `- ${w}`).join("\n")}` : "") + "\n" },
  ].map((f) => ({ ...f, sha256: sha256Hex(f.content) }));
  return { files: [...generated, ...realFiles], realFiles, summaryOnly, artifactWarnings };
}
// Verify caller files against the verified set; returns the bound list
// (cleaned paths + provenance) that is safe to push, or throws listing
// only the offending PATHS (never content).
export function bindPushFiles(store, projectId, files) {
  const expected = new Map(verifiedPushFiles(store, projectId).files.map((f) => [f.path, f]));
  const bound = [], unverified = [];
  for (const f of Array.isArray(files) ? files : []) {
    const path = assertPushableFile(f?.path, f?.content);
    if (typeof f?.content !== "string") {
      const e = new Error(`file content must be text: ${path}`); e.statusCode = 400; throw e;
    }
    const exp = expected.get(path);
    if (!exp || !hashMatches(exp.sha256, sha256Hex(f.content))) { unverified.push(path); continue; }
    bound.push({ path, content: f.content, sha256: exp.sha256, generated: exp.generated === true,
      ...(exp.artifactId ? { artifactId: exp.artifactId, missionId: exp.missionId } : {}) });
  }
  if (unverified.length) {
    const e = new Error(`push refused: file(s) not bound to verified artifacts of this project: ${unverified.join(", ")} — only exact verified artifact bodies (latest version, hash-checked) and the generated README.md/WAIS-ARTIFACTS.md index may be pushed; regenerate through the pipeline instead of supplying file content`);
    e.statusCode = 409; e.code = "unverified_push_files"; e.unverifiedFiles = unverified; throw e;
  }
  return bound;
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
  for (const [i, f] of list.entries()) {
    if (typeof f?.content !== "string") { const e = new Error(`file content must be text: ${paths[i]}`); e.statusCode = 400; throw e; }
    // Size refusal HERE, before any repo/branch creation (orphans).
    if (Buffer.byteLength(f.content, "utf8") > MAX_FILE_BYTES) {
      const e = new Error(`file too large (max ${MAX_FILE_BYTES} bytes): ${paths[i]}`); e.statusCode = 400; throw e;
    }
  }
  // Re-push target is the RECORDED owner+repo: a different explicit owner
  // with the recorded repo name must not land in that owner's repo.
  if (keepRecorded && owner && recorded.owner && cleanName(owner, "owner") !== recorded.owner) {
    const e = new Error(`push refused: owner "${cleanName(owner, "owner")}" does not match the recorded GitHub owner for this project — re-push goes to the recorded repo only`);
    e.statusCode = 409; e.code = "github_owner_mismatch"; throw e;
  }

  if (dryRun || !githubConfigured(env)) {
    // Honest preview: names exactly what WOULD happen; pushes nothing.
    // Binding is reported, not enforced — a preview may legitimately
    // show a partial bundle before verification completes, but files a
    // real push would refuse are named as unverified, never implied OK.
    let unverifiedFiles = [];
    try { bindPushFiles(store, projectId, list.map((f, i) => ({ path: paths[i], content: f.content }))); }
    catch (e) { unverifiedFiles = e.unverifiedFiles || paths; }
    const partial = missing.length > 0 || !approved || summaryOnly || unverifiedFiles.length > 0;
    return { dryRun: true, configured: githubConfigured(env), projectId,
      repo: repoName, branch: branchName, files: paths, partial, missing, summaryOnly, artifactWarnings,
      unverifiedFiles,
      ...(!approved ? { deployApprovalMissing: true } : {}),
      note: (summaryOnly ? "SUMMARY-ONLY preview - no real artifact file bodies; README/WAIS-ARTIFACTS.md are summaries, not the product. A real push is blocked until real files exist. " : "") + (!summaryOnly && (!approved || missing.length) ? `partial preview — missing: ${[...(!approved ? ["deploy approval"] : []), ...missing].join("; ")}. ` : "")
        + (unverifiedFiles.length ? `unverified file(s) a real push would refuse (not bound to verified artifacts): ${unverifiedFiles.join(", ")}. ` : "")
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
  let repoInfo = null, createCandidate = null;
  // Duplicate-name collision: an existing repo that is not recognisably
  // THIS project (description mismatch, no github record here) or is
  // recorded by another project must not receive this project's files —
  // fall back to slug + "-" + projectId prefix instead. Probe with GETs
  // only: NOTHING is created until every refusal below (default branch,
  // unverified files) has had its chance — no orphan repos/branches.
  for (const candidate of keepRecorded ? [repoName]
      : [repoName, `${repoName.slice(0, 93)}-${projectId.slice(0, 6)}`, `${repoName.slice(0, 87)}-${projectId.slice(0, 12)}`]) {
    repoName = cleanName(candidate, "repo name");
    try { repoInfo = await gh.getRepo(login, repoName); }
    catch (e) {
      if (e.githubStatus !== 404) throw e;
      createCandidate = repoName; break;
    }
    if (keepRecorded || (repoInfo.description === expectedDescription && !otherProjectUses(repoName))) break;
    repoInfo = null; // collision: try the suffixed name
  }
  if (!repoInfo && !createCandidate) { const e = new Error(`repo name collision for ${repoName}: could not find a free WAIS Studio repo name`); e.statusCode = 409; throw e; }
  if (repoInfo && branchName === repoInfo.defaultBranch) {
    const e = new Error(`refused push to default branch "${branchName}" — WAIS Studio pushes to a wais-studio/* branch and opens a PR`);
    e.statusCode = 409; e.code = "default_branch_refused"; throw e;
  }
  // BINDING (bugfix4-02): every file must hash-match a verified artifact
  // (or the generated index) of THIS project. Refusal here means no repo
  // or branch was created and nothing was pushed.
  const bound = bindPushFiles(store, projectId,
    list.map((f, i) => ({ path: paths[i], content: f.content })));
  const boundFiles = bound.map(({ path, content }) => ({ path, content }));
  if (!repoInfo) {
    // A brand-new repo's default branch is main/master in practice;
    // refuse those names BEFORE creating it rather than orphaning a repo
    // and then refusing. (Non-main defaults are re-checked after create.)
    if (branchName === "main" || branchName === "master") {
      const e = new Error(`refused push to branch "${branchName}" on a new repo — that would be its default branch; WAIS Studio pushes to a wais-studio/* branch and opens a PR`);
      e.statusCode = 409; e.code = "default_branch_refused"; throw e;
    }
    repoName = createCandidate;
    repoInfo = await gh.createRepo({ name: repoName, private: true, description: expectedDescription });
    if (branchName === repoInfo.defaultBranch) {
      const e = new Error(`refused push to default branch "${branchName}" — WAIS Studio pushes to a wais-studio/* branch and opens a PR`);
      e.statusCode = 409; e.code = "default_branch_refused"; throw e;
    }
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
    const r = await gh.commitFiles(login, repoName, { branch: branchName, files: boundFiles,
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
    for (const f of boundFiles) pushed.push(await gh.upsertFile(login, repoName, {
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
    // Provenance of exactly what was pushed: path -> verified artifact
    // (or generated index) + sha256 checked at push time.
    artifactBinding: bound.map(({ path, sha256, artifactId, missionId, generated }) =>
      ({ path, sha256, generated, ...(artifactId ? { artifactId, missionId } : {}) })),
    ...(pr ? { pr } : {}), ...(prError ? { prError } : {}) };
  store.update("projects", projectId, { github: record });
  store.log("github.pushed", { projectId, repo: `${login}/${repoName}`, branch: branchName, commitSha, files: paths.length,
    pr: pr?.number || null, prError: prError || null });
  return { dryRun: false, configured: true, projectId, ...record, pushed };
}
