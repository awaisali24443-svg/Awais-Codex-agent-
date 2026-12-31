// Project + GitHub routes (split from src/server.js).
import { createGitHubClient, githubConfigured, githubStatus, redactGithubError } from "../../modules/github/backend.js";
import { approveGate, clientProgressReport, createChangeRequest, createClientProject, generateHandover, pushProjectArtifactsToGitHub, runProjectPipeline } from "../../modules/pipeline/backend.js";
import { claimIdempotency, completeIdempotency, confirmIdempotency, failIdempotency, withIdempotencyHeartbeat } from "../../modules/reliability/backend.js";
import { repoEditProject, reviewProjectPullRequest } from "../../modules/repo-edit/backend.js";
import { httpStatusForError } from "./http-helpers.js";

// Mass-assignment boundary (bugfix3-02 / H2): only these fields may
// reach createClientProject from HTTP. Server-owned project/client
// fields (id, stage, spec, handover, github, kind, rootMissionId, ...)
// are set by the pipeline only. Intake is allowlisted one level down
// too; the module still sanitizes/caps the values. Returns
// { input } or { error } (400). Exported for tests.
function projectText(value, name, max, required = false) {
  if (value == null) return required ? { error: `${name} is required` } : { value: "" };
  if (typeof value !== "string") return { error: `${name} must be text` };
  if (value.trim().length > max) return { error: `${name} too long (max ${max} characters)` };
  if (required && !value.trim()) return { error: `${name} is required` };
  return { value };
}
export function projectCreateInput(b = {}) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { error: "request body must be a JSON object" };
  const clientName = projectText(b.clientName, "clientName", 120, true);
  if (clientName.error) return clientName;
  const projectName = projectText(b.projectName, "projectName", 160, true);
  if (projectName.error) return projectName;
  const business = projectText(b.business, "business", 160);
  if (business.error) return business;
  const contact = projectText(b.contact, "contact", 160);
  if (contact.error) return contact;
  let intake = {};
  if (b.intake != null) {
    if (typeof b.intake !== "object" || Array.isArray(b.intake)) return { error: "intake must be an object" };
    intake = { features: b.intake.features, later: b.intake.later,
      users: b.intake.users, notes: b.intake.notes };
  }
  return { input: { clientName: clientName.value, projectName: projectName.value,
    business: business.value, contact: contact.value, intake } };
}
// Strict-boolean + idempotency-key validation shared by project routes:
// truthy strings ("false") must never approve/step/submit anything.
function boolField(b, name) {
  if (b[name] != null && typeof b[name] !== "boolean") return { error: `${name} must be true or false` };
  return { value: b[name] === true };
}
function idemKeyField(b) {
  if (b.idempotencyKey == null) return { value: null };
  if (typeof b.idempotencyKey !== "string" || b.idempotencyKey.trim().length > 200)
    return { error: "bad idempotencyKey" };
  return { value: b.idempotencyKey.trim() || null };
}
// Claim (header or body key) + cross-instance confirm. Returns
// { replay } with the stored result, or { record } to complete/fail.
async function claimProjectIdempotency(store, req, key, scope, payload) {
  const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || key, scope, payload });
  if (idem.replay) return { replay: idem.result };
  const confirmed = await confirmIdempotency(store, idem);
  if (confirmed.replay) return { replay: confirmed.result };
  return { record: idem.record };
}
// M9: per-project in-flight lock for expensive/mutating project ops
// (pipeline run, repo-edit commit, PR-review submit) so a double-tap
// or retry cannot run them twice concurrently. Per-instance only —
// the idempotency claim above is the cross-instance guard when a key
// is supplied.
const projectOpsInFlight = new Set();
async function runProjectExclusive(key, fn) {
  if (projectOpsInFlight.has(key)) return { locked: true };
  projectOpsInFlight.add(key);
  try { return { value: await fn() }; }
  finally { projectOpsInFlight.delete(key); }
}
const projectBusy = (res, json, what) => json(res, 409, { error: `${what} already in flight for this project — wait for it to finish, do not retry yet`, code: "project_op_in_flight" });

export async function handleProjectRoutes(ctx, req, res, url, path) {
  const { store, env, fetchImpl, isProd, engine, broadcast, json, body } = ctx;
  if (path === "/api/projects" && req.method === "POST") {
    const b = await body(req);
    const parsed = projectCreateInput(b);
    if (parsed.error) return json(res, 400, { error: parsed.error });
    const key = idemKeyField(b);
    if (key.error) return json(res, 400, { error: key.error });
    // Payload = the full allowlisted input, so reusing a key with a
    // different business/contact/intake is a mismatch, not a replay.
    const idem = await claimProjectIdempotency(store, req, key.value, "create-project", parsed.input);
    if (idem.replay) return json(res, 200, { ...idem.replay, idempotentReplay: true });
    try {
      const r = createClientProject(store, parsed.input);
      completeIdempotency(store, idem.record, r);
      return json(res, 201, r);
    } catch (e) { failIdempotency(store, idem.record, e); throw e; }
  }
  const pipeMatch = path.match(/^\/api\/projects\/([\w-]+)\/run-pipeline$/);
  if (pipeMatch && req.method === "POST") {
    const b = await body(req);
    const autoApprove = boolField(b, "autoApprove");
    if (autoApprove.error) return json(res, 400, { error: autoApprove.error });
    const autoVerify = boolField(b, "autoVerify");
    if (autoVerify.error) return json(res, 400, { error: autoVerify.error });
    const step = boolField(b, "step");
    if (step.error) return json(res, 400, { error: step.error });
    const key = idemKeyField(b);
    if (key.error) return json(res, 400, { error: key.error });
    // Gate integrity: autoApprove/autoVerify over HTTP would let any
    // visitor self-certify gates. Demo flags only with explicit
    // BEAST_ALLOW_DEMO_FLAGS=1 AND never in production.
    if ((autoApprove.value || autoVerify.value) && !(env.BEAST_ALLOW_DEMO_FLAGS === "1" && !isProd))
      return json(res, 400, { error: "autoApprove/autoVerify refused: gates need recorded human approval/verify (demo flags require BEAST_ALLOW_DEMO_FLAGS=1 outside production)" });
    // M9: idempotency claim + in-flight lock — a double-tap/retry must
    // not run the pipeline (quota + GitHub writes) twice.
    const payload = { autoApprove: autoApprove.value, autoVerify: autoVerify.value, step: step.value };
    const idem = await claimProjectIdempotency(store, req, key.value, `run-pipeline:${pipeMatch[1]}`, payload);
    if (idem.replay) return json(res, 200, { ...idem.replay, idempotentReplay: true });
    try {
      const ran = await runProjectExclusive(`pipeline:${pipeMatch[1]}`, () =>
        withIdempotencyHeartbeat(store, idem, () =>
          runProjectPipeline(engine, pipeMatch[1], { env, fetchImpl, ...payload })));
      if (ran.locked) {
        failIdempotency(store, idem.record, new Error("pipeline already in flight"));
        return projectBusy(res, json, "Pipeline run");
      }
      completeIdempotency(store, idem.record, ran.value);
      return json(res, 200, ran.value);
    } catch (e) { failIdempotency(store, idem.record, e); throw e; }
  }
  const gateMatch = path.match(/^\/api\/projects\/([\w-]+)\/approve$/);
  if (gateMatch && req.method === "POST") {
    const b = await body(req);
    if (!["spec", "deploy"].includes(b.gate))
      return json(res, 400, { error: "gate must be spec or deploy" });
    const byWhom = projectText(b.byWhom, "byWhom", 80);
    if (byWhom.error) return json(res, 400, { error: byWhom.error });
    // Audit attribution (L10): no hardcoded person — the authenticated
    // owner session approved it, unless a name was explicitly supplied.
    return json(res, 200, { approval: approveGate(store, gateMatch[1], b.gate,
      byWhom.value.trim() || "owner (authenticated session)") });
  }
  const crMatch = path.match(/^\/api\/projects\/([\w-]+)\/change-requests$/);
  if (crMatch && req.method === "POST") {
    const b = await body(req);
    const kind = b.kind ?? "feature";
    if (!["bug", "feature", "improvement"].includes(kind))
      return json(res, 400, { error: "kind must be bug, feature, or improvement" });
    const detail = projectText(b.detail, "detail", 2000, true);
    if (detail.error) return json(res, 400, { error: detail.error });
    const key = idemKeyField(b);
    if (key.error) return json(res, 400, { error: key.error });
    const idem = await claimProjectIdempotency(store, req, key.value,
      `change-request:${crMatch[1]}`, { kind, detail: detail.value });
    if (idem.replay) return json(res, 200, { ...idem.replay, idempotentReplay: true });
    try {
      const r = createChangeRequest(engine, { projectId: crMatch[1], kind, detail: detail.value });
      completeIdempotency(store, idem.record, r);
      return json(res, 201, r);
    } catch (e) { failIdempotency(store, idem.record, e); throw e; }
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
    const dryRun = boolField(b, "dryRun");
    if (dryRun.error) return json(res, 400, { error: dryRun.error });
    const key = idemKeyField(b);
    if (key.error) return json(res, 400, { error: key.error });
    const idem = await claimProjectIdempotency(store, req, key.value,
      `github-push:${ghPushMatch[1]}`, { dryRun: dryRun.value });
    if (idem.replay) return json(res, 200, { ...idem.replay, idempotentReplay: true });
    try {
      // Blast radius: HTTP client cannot choose owner/repo/branch/files
      // (that would push arbitrary content anywhere the PAT reaches).
      // Only dryRun is honoured; target + files derive from the project.
      const r = await withIdempotencyHeartbeat(store, idem, () =>
        pushProjectArtifactsToGitHub(store, ghPushMatch[1], {
          env, fetchImpl, dryRun: dryRun.value,
        }));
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
    const approved = boolField(b, "approved");
    if (approved.error) return json(res, 400, { error: approved.error });
    const dryRun = boolField(b, "dryRun");
    if (dryRun.error) return json(res, 400, { error: dryRun.error });
    const message = projectText(b.message, "message", 200);
    if (message.error) return json(res, 400, { error: message.error });
    const key = idemKeyField(b);
    if (key.error) return json(res, 400, { error: key.error });
    if (!Array.isArray(b.edits) || b.edits.some((e) => !e || typeof e !== "object" || Array.isArray(e)))
      return json(res, 400, { error: "edits must be an array of {path, find, replace} or {path, content} objects" });
    // Allowlist each edit: only the fields planRepoEdit consumes.
    const edits = b.edits.map((e) => ({ path: e.path, find: e.find, replace: e.replace,
      content: e.content, expectedOccurrences: e.expectedOccurrences }));
    const committing = approved.value && !dryRun.value;
    // M9: a committing edit gets an idempotency claim + in-flight lock
    // so a double-tap/retry cannot double-commit. Previews stay free.
    const idem = committing || key.value
      ? await claimProjectIdempotency(store, req, key.value, `repo-edit:${repoEditMatch[1]}`,
          { edits, message: message.value, approved: approved.value, dryRun: dryRun.value })
      : { record: null };
    if (idem.replay) return json(res, 200, { ...idem.replay, idempotentReplay: true });
    try {
      const run = () => withIdempotencyHeartbeat(store, idem, () =>
        repoEditProject(store, repoEditMatch[1], { env, fetchImpl,
          edits, message: message.value || undefined, approved: approved.value, dryRun: dryRun.value }));
      const ran = committing ? await runProjectExclusive(`repo-edit:${repoEditMatch[1]}`, run)
        : { value: await run() };
      if (ran.locked) {
        failIdempotency(store, idem.record, new Error("repo-edit already in flight"));
        return projectBusy(res, json, "Repo edit");
      }
      broadcast("github", { projectId: repoEditMatch[1], repoEdit: true, dryRun: ran.value.dryRun });
      completeIdempotency(store, idem.record, ran.value);
      return json(res, 200, ran.value);
    } catch (e) {
      failIdempotency(store, idem.record, e);
      return json(res, httpStatusForError(e), { error: redactGithubError(e, env), ...(e.code ? { code: e.code } : {}) });
    }
  }
  const prReviewMatch = path.match(/^\/api\/projects\/([\w-]+)\/pr-review$/);
  if (prReviewMatch && (req.method === "GET" || req.method === "POST")) {
    const b = req.method === "POST" ? await body(req) : {};
    const submit = boolField(b, "submit");
    if (submit.error) return json(res, 400, { error: submit.error });
    const approved = boolField(b, "approved");
    if (approved.error) return json(res, 400, { error: approved.error });
    const key = idemKeyField(b);
    if (key.error) return json(res, 400, { error: key.error });
    // M9: submitting a review gets an idempotency claim + in-flight
    // lock; the preview (GET / submit:false) stays a free read.
    const idem = submit.value || key.value
      ? await claimProjectIdempotency(store, req, key.value, `pr-review:${prReviewMatch[1]}`,
          { submit: submit.value, approved: approved.value })
      : { record: null };
    if (idem.replay) return json(res, 200, { ...idem.replay, idempotentReplay: true });
    try {
      const run = () => withIdempotencyHeartbeat(store, idem, () =>
        reviewProjectPullRequest(store, prReviewMatch[1], { env, fetchImpl,
          submit: submit.value, approved: approved.value }));
      const ran = submit.value ? await runProjectExclusive(`pr-review:${prReviewMatch[1]}`, run)
        : { value: await run() };
      if (ran.locked) {
        failIdempotency(store, idem.record, new Error("pr-review already in flight"));
        return projectBusy(res, json, "PR review submit");
      }
      completeIdempotency(store, idem.record, ran.value);
      return json(res, 200, ran.value);
    } catch (e) {
      failIdempotency(store, idem.record, e);
      return json(res, httpStatusForError(e), { error: redactGithubError(e, env), ...(e.code ? { code: e.code } : {}) });
    }
  }
  const reportMatch = path.match(/^\/api\/projects\/([\w-]+)\/report$/);
  if (reportMatch && req.method === "GET") return json(res, 200, clientProgressReport(store, reportMatch[1]));
  const handoverMatch = path.match(/^\/api\/projects\/([\w-]+)\/handover$/);
  if (handoverMatch && req.method === "GET") return json(res, 200, generateHandover(store, handoverMatch[1])); // read-only render
}
