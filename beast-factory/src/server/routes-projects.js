// Project + GitHub routes (split from src/server.js).
import { createGitHubClient, githubConfigured, githubStatus, redactGithubError } from "../../modules/github/backend.js";
import { approveGate, clientProgressReport, createChangeRequest, createClientProject, generateHandover, pushProjectArtifactsToGitHub, runProjectPipeline } from "../../modules/pipeline/backend.js";
import { claimIdempotency, completeIdempotency, confirmIdempotency, failIdempotency } from "../../modules/reliability/backend.js";
import { repoEditProject, reviewProjectPullRequest } from "../../modules/repo-edit/backend.js";
import { httpStatusForError } from "./http-helpers.js";

export async function handleProjectRoutes(ctx, req, res, url, path) {
  const { store, env, fetchImpl, isProd, engine, broadcast, json, body } = ctx;
  if (path === "/api/projects" && req.method === "POST") {
    const b = await body(req);
    const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey,
      scope: "create-project", payload: { clientName: b.clientName, projectName: b.projectName, intake: b.intake || null } });
    if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
    const confirmedIdem = await confirmIdempotency(store, idem);
    if (confirmedIdem.replay) return json(res, 200, { ...confirmedIdem.result, idempotentReplay: true });
    try {
      const r = createClientProject(store, b);
      completeIdempotency(store, idem.record, r);
      return json(res, 201, r);
    } catch (e) { failIdempotency(store, idem.record, e); throw e; }
  }
  const pipeMatch = path.match(/^\/api\/projects\/([\w-]+)\/run-pipeline$/);
  if (pipeMatch && req.method === "POST") {
    const b = await body(req);
    // Gate integrity: autoApprove/autoVerify over HTTP would let any
    // visitor self-certify gates. Demo flags only with explicit
    // BEAST_ALLOW_DEMO_FLAGS=1 AND never in production.
    if ((b.autoApprove || b.autoVerify) && !(env.BEAST_ALLOW_DEMO_FLAGS === "1" && !isProd))
      return json(res, 400, { error: "autoApprove/autoVerify refused: gates need recorded human approval/verify (demo flags require BEAST_ALLOW_DEMO_FLAGS=1 outside production)" });
    return json(res, 200, await runProjectPipeline(engine, pipeMatch[1], { env, fetchImpl, autoApprove: Boolean(b.autoApprove), autoVerify: Boolean(b.autoVerify), step: Boolean(b.step) }));
  }
  const gateMatch = path.match(/^\/api\/projects\/([\w-]+)\/approve$/);
  if (gateMatch && req.method === "POST") {
    const b = await body(req);
    return json(res, 200, { approval: approveGate(store, gateMatch[1], b.gate, b.byWhom || "Awais") });
  }
  const crMatch = path.match(/^\/api\/projects\/([\w-]+)\/change-requests$/);
  if (crMatch && req.method === "POST") {
    const b = await body(req);
    return json(res, 201, createChangeRequest(engine, { projectId: crMatch[1], kind: b.kind, detail: b.detail }));
  }
  if (path === "/api/github/status" && req.method === "GET")
    return json(res, 200, { github: githubStatus(env) }); // boolean only, never the token
  if (path === "/api/github/test" && req.method === "GET") {
    // Settings "Test connection": 10s timeout inside the GitHub
    // client, login or redacted
    // error only — the token never leaves the server.
    if (!githubConfigured(env))
      return json(res, 200, { ok: false, configured: false, error: "GitHub not configured: GITHUB_TOKEN is not set on the server (Vercel env)." });
    try {
      const u = await createGitHubClient({ env, fetchImpl }).getAuthenticatedUser();
      return json(res, 200, { ok: true, configured: true, login: u.login });
    } catch (e) {
      return json(res, 200, { ok: false, configured: true, error: redactGithubError(e, env) });
    }
  }
  const ghPushMatch = path.match(/^\/api\/projects\/([\w-]+)\/github-push$/);
  if (ghPushMatch && req.method === "POST") {
    const b = await body(req);
    const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey, scope: `github-push:${ghPushMatch[1]}`, payload: { dryRun: b.dryRun === true } });
    if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
    const confirmedIdem = await confirmIdempotency(store, idem);
    if (confirmedIdem.replay) return json(res, 200, { ...confirmedIdem.result, idempotentReplay: true });
    try {
      // Blast radius: HTTP client cannot choose owner/repo/branch/files
      // (that would push arbitrary content anywhere the PAT reaches).
      // Only dryRun is honoured; target + files derive from the project.
      const r = await pushProjectArtifactsToGitHub(store, ghPushMatch[1], {
        env, fetchImpl, dryRun: b.dryRun === true,
      });
      broadcast("github", { projectId: ghPushMatch[1], dryRun: r.dryRun, repo: r.repo });
      completeIdempotency(store, idem.record, r);
      return json(res, 200, r);
    } catch (e) {
      failIdempotency(store, idem.record, e);
      return json(res, httpStatusForError(e), { error: redactGithubError(e, env), ...(e.code ? { code: e.code } : {}) });
    }
  }
  // Repo-wide edit + PR review: target repo/branch/PR derive ONLY
  // from the project's recorded github record (blast-radius rule —
  // caller cannot choose owner/repo/branch). Edit commit and review
  // submit both need approved:true; otherwise preview only.
  const repoEditMatch = path.match(/^\/api\/projects\/([\w-]+)\/repo-edit$/);
  if (repoEditMatch && req.method === "POST") {
    const b = await body(req);
    try {
      const r = await repoEditProject(store, repoEditMatch[1], { env, fetchImpl,
        edits: b.edits, message: b.message, approved: b.approved === true, dryRun: b.dryRun === true });
      broadcast("github", { projectId: repoEditMatch[1], repoEdit: true, dryRun: r.dryRun });
      return json(res, 200, r);
    } catch (e) { return json(res, httpStatusForError(e), { error: redactGithubError(e, env), ...(e.code ? { code: e.code } : {}) }); }
  }
  const prReviewMatch = path.match(/^\/api\/projects\/([\w-]+)\/pr-review$/);
  if (prReviewMatch && (req.method === "GET" || req.method === "POST")) {
    const b = req.method === "POST" ? await body(req) : {};
    try {
      const r = await reviewProjectPullRequest(store, prReviewMatch[1], { env, fetchImpl,
        submit: b.submit === true, approved: b.approved === true });
      return json(res, 200, r);
    } catch (e) { return json(res, httpStatusForError(e), { error: redactGithubError(e, env), ...(e.code ? { code: e.code } : {}) }); }
  }
  const reportMatch = path.match(/^\/api\/projects\/([\w-]+)\/report$/);
  if (reportMatch && req.method === "GET") return json(res, 200, clientProgressReport(store, reportMatch[1]));
  const handoverMatch = path.match(/^\/api\/projects\/([\w-]+)\/handover$/);
  if (handoverMatch && req.method === "GET") return json(res, 200, generateHandover(store, handoverMatch[1])); // read-only render
}
