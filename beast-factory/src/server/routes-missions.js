// Mission report/create/run-next routes (split from src/server.js).
import { createHash } from "node:crypto";
import { evalChecklist, finalReportMarkdown, runTrace } from "../../modules/evals/backend.js";
import { isLeaseExpired, isPlanningMission, isStalePlanning, missionDedupeScope, recoveryEligible } from "../../modules/missions/backend.js";
import { validateModelChoice } from "../../modules/models/backend.js";
import { isStudioLinkedRoot } from "../../modules/pipeline/projects.js";
import { orchestrationView, runOrchestration } from "../../modules/orchestration/backend.js";
import { claimIdempotency, completeIdempotency, confirmIdempotency, failIdempotency, withIdempotencyHeartbeat } from "../../modules/reliability/backend.js";
import { redactSecrets } from "../../modules/security/backend.js";
import { redactDbError } from "../../modules/storage/backend.js";
import { runMission, runNext } from "../../modules/workers/backend.js";
import { factoryBySlug, isProductionEnv } from "../config.js";
import { isServerless } from "./http-helpers.js";

// Mass-assignment boundary (bugfix3-02 / H2): the ONLY fields an HTTP
// caller may set on a new mission. Internal linkage (parentMissionId,
// rootMissionId, serviceRequestId, teamDepth, teamService) and every
// server-owned field (id, status, lease, plan, submission, budget,
// counters, ...) are set by the engine/orchestrator/team-bus only —
// spreading the raw body into createMission let a caller forge them.
// Returns { input } or { error } (400). Exported for tests.
const MISSION_KINDS = ["task", "change-request", "regression", "team-service"];
function optionalMissionId(value, name) {
  if (value == null) return { value: null };
  if (typeof value !== "string" || value.trim().length > 200) return { error: `bad ${name}` };
  return { value: value.trim() || null };
}
export function missionCreateInput(b = {}) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { error: "request body must be a JSON object" };
  if (b.plan != null && typeof b.plan !== "boolean") return { error: "plan must be true or false" };
  const factory = b.factory == null || b.factory === "" ? "main-office"
    : typeof b.factory === "string" ? b.factory.trim() : "";
  if (!factoryBySlug(factory))
    return { error: `unknown factory: ${redactSecrets(String(b.factory ?? "").slice(0, 80))}` };
  if (typeof b.title !== "string" || !b.title.trim()) return { error: "title is required" };
  if (typeof b.objective !== "string" || !b.objective.trim()) return { error: "objective is required" };
  if (b.title.trim().length > 200) return { error: "title too long (max 200 characters)" };
  if (b.objective.trim().length > 4000) return { error: "objective too long (max 4000 characters)" };
  if (b.context != null && typeof b.context !== "string") return { error: "context must be text" };
  if (typeof b.context === "string" && b.context.length > 20000) return { error: "context too long (max 20000 characters)" };
  const kind = b.kind ?? "task";
  if (!MISSION_KINDS.includes(kind)) return { error: `unknown mission kind: ${redactSecrets(String(kind).slice(0, 80))}` };
  const clientId = optionalMissionId(b.clientId, "clientId");
  if (clientId.error) return clientId;
  const projectId = optionalMissionId(b.projectId, "projectId");
  if (projectId.error) return projectId;
  const idempotencyKey = optionalMissionId(b.idempotencyKey, "idempotencyKey");
  if (idempotencyKey.error) return idempotencyKey;
  let modelId;
  try { modelId = validateModelChoice(b.modelId ?? null); } // allowlist, before any spend
  catch (e) { return { error: redactSecrets(String(e?.message || e)) }; }
  return { input: { factory, title: b.title, objective: b.objective, context: b.context || "",
    kind, clientId: clientId.value, projectId: projectId.value,
    idempotencyKey: idempotencyKey.value, modelId } };
}

export async function handleMissionRoutes(ctx, req, res, url, path) {
  const { store, env, fetchImpl, engine, broadcast, publicMission, publicEvidence, planningInFlight, MAX_PLANNING_ATTEMPTS, planMission, supervisorTick, secHeaders, reqCtx, json, body } = ctx;
  const missionReportMatch = path.match(/^\/api\/missions\/([\w-]+)\/(report|trace)$/);
  if (missionReportMatch && req.method === "GET") {
    const m = store.get("missions", missionReportMatch[1]);
    if (!m) return json(res, 404, { error: "mission not found" });
    if (missionReportMatch[2] === "trace")
      return json(res, 200, { trace: runTrace(store, m), evals: evalChecklist(store, m) });
    if (url.searchParams.get("format") === "md") {
      res.writeHead(200, { "content-type": "text/markdown; charset=utf-8",
        "content-disposition": `attachment; filename="wais-report-${m.id.slice(0, 8)}.md"`,
        "cache-control": "no-store", ...secHeaders(req) });
      return res.end(finalReportMarkdown(store, m));
    }
    return json(res, 200, { report: finalReportMarkdown(store, m), trace: runTrace(store, m), evals: evalChecklist(store, m) });
  }
  if (path === "/api/missions" && req.method === "POST") {
    const b = await body(req);
    // Validate + allowlist BEFORE either create path (bugfix3-02):
    // only missionCreateInput fields ever reach createMission.
    const parsed = missionCreateInput(b);
    if (parsed.error) return json(res, 400, { error: parsed.error });
    const input = parsed.input;
    // Hydrogen planner (2026-12-28): EVERY user task (no projectId,
    // plan !== false) is planned BEFORE its mission is created.
    // Project/pipeline missions and explicit plan:false keep the old
    // direct path. Deduplicated tasks return the existing mission +
    // its plan with NO new planner call.
    if (b.plan === false || input.projectId) {
      const r = engine.createMission(input);
      // Cross-instance dedupe gate before the supervisor can run a
      // freshly created mission: a losing duplicate is superseded
      // and the survivor returned (null = degraded storage;
      // supervisor pauses until recovery, card stays queued).
      const dedupe = r.deduplicated ? null : await engine.confirmMissionDedupe(r.mission.id);
      const mission = dedupe?.mission || r.mission;
      const deduplicated = r.deduplicated || dedupe?.deduplicated === true;
      broadcast("mission", publicMission(mission));
      return json(res, deduplicated ? 200 : 201, { ...r, deduplicated, mission: publicMission(mission) });
    }
    const requestedFactory = input.factory;
    // Dedupe key is anchored to the REQUESTED factory (the mission's
    // factory becomes the plan's lead owner), so a resubmission finds
    // the existing mission before any planner call is made. Derived
    // keys normalize internal whitespace too (L9), and long
    // title+objective pairs are hashed: the raw derived key exceeded
    // createMission's 200-char idempotencyKey cap and 400'd long tasks
    // submitted without an explicit key. The legacy (pre-normalization)
    // key is still matched so in-flight duplicates survive the upgrade.
    const norm = (s) => s.trim().replace(/\s+/g, " ").toLowerCase();
    const derivedKey = `${requestedFactory}:${norm(input.title)}:${norm(input.objective)}:${input.clientId || "personal"}`;
    const legacyKey = `${requestedFactory}:${input.title.trim().toLowerCase()}:${input.objective.trim().toLowerCase()}:${input.clientId || "personal"}`;
    const dedupeKey = input.idempotencyKey || (derivedKey.length > 160
      ? `derived:${createHash("sha256").update(derivedKey).digest("hex")}` : derivedKey);
    // Tenant-scoped like createMission/confirmMissionDedupe (bugfix4-03
    // residual): an explicit key is only unique inside one scope
    // (project > client > personal; this planner path has no projectId,
    // so client/personal). Matching the raw key globally returned —
    // and leaked — another client's mission for a colliding explicit
    // key, and a derived `:retry:` chain from another scope could be
    // adopted as this submission's duplicate.
    const dedupeScope = missionDedupeScope(input);
    const dupCands = store.all("missions", (m) => missionDedupeScope(m) === dedupeScope
      && (m.idempotencyKey === dedupeKey
        || m.idempotencyKey === legacyKey
        || (!input.idempotencyKey && typeof m.idempotencyKey === "string"
          && m.idempotencyKey.startsWith(`${dedupeKey}:retry:`))))
      .sort((a, c) => String(a.createdAt || "").localeCompare(String(c.createdAt || ""))
        || String(a.id).localeCompare(String(c.id)));
    const activeDup = dupCands.find((m) => ["queued", "running", "verify"].includes(m.status));
    const dup = activeDup || dupCands[dupCands.length - 1];
    // Explicit keys dedupe forever (true idempotency: a retry of the
    // same submission returns its mission, even terminal). A DERIVED
    // key only dedupes while active — resubmitting the same task after
    // it finished creates a fresh mission under a deterministic
    // `:retry:<terminalId>` key (concurrent resubmits converge on it;
    // the next cycle chains off the new terminal mission). Previously
    // the derived key was passed as explicit, so the dead mission was
    // returned forever and the task could never be re-run (L9).
    if (dup && (input.idempotencyKey || activeDup)) {
      // Killed planning resume (P0-4): same-key retry of a STALE
      // planning mission replans it instead of returning the dead
      // planning card forever. Fresh planning returns as-is (the
      // planner is still working in another request).
      if (dup.status === "queued" && isStalePlanning(dup) && !planningInFlight.has(dup.id)) {
        const r = await planMission(dup, { requestedFactory, objective: dup.objective, context: dup.context || "" });
        if (r.storageWait) return json(res, 202, { mission: publicMission(r.mission), deduplicated: true, accepted: true, reason: "storage_wait", plan: null,
          detail: "Task saved in fallback storage. Postgres is temporarily unavailable, so Hydrogen planning pauses before quota spend and resumes automatically." });
        return json(res, 200, { mission: publicMission(r.mission), deduplicated: true, replanned: true, plan: r.plan });
      }
      return json(res, 200, { mission: publicMission(dup), deduplicated: true, plan: dup.plan || null });
    }
    // CORE-FLOW FIX (2026-12-28 Noor Coffee silent fail): create +
    // persist the mission BEFORE the planner call. Previously the
    // card existed only after up to 55s of planning, so a client
    // timeout / killed function left NO card, NO error, nothing.
    // Now the queued card is durable first; planning updates it.
    const createKey = input.idempotencyKey || (dup ? `${dedupeKey}:retry:${dup.id}` : dedupeKey);
    const created = engine.createMission({ ...input, factory: requestedFactory,
      context: input.context || "", idempotencyKey: createKey });
    if (created.deduplicated) {
      const existing = created.mission;
      if (existing.status === "queued" && isStalePlanning(existing) && !planningInFlight.has(existing.id)) {
        const r = await planMission(existing, { requestedFactory, objective: existing.objective, context: existing.context || "" });
        if (r.storageWait) return json(res, 202, { mission: publicMission(r.mission), deduplicated: true, accepted: true, reason: "storage_wait", plan: null,
          detail: "Task saved in fallback storage. Postgres is temporarily unavailable, so Hydrogen planning pauses before quota spend and resumes automatically." });
        return json(res, 200, { mission: publicMission(r.mission), deduplicated: true, replanned: true, plan: r.plan });
      }
      return json(res, 200, { mission: publicMission(existing), deduplicated: true, plan: existing.plan || null });
    }
    let mission = store.update("missions", created.mission.id,
      { submission: { state: "planning", at: new Date().toISOString(), firstAt: new Date().toISOString(), attempt: 0, maxAttempts: MAX_PLANNING_ATTEMPTS } });
    try { await store.flush(); }
    catch (e) {
      return json(res, 503, { error: `task saved locally but storage write failed: ${redactDbError(e, env.DATABASE_URL)} — retry with the same submission; it will find this task instead of duplicating`,
        code: "storage_write_failed", mission: publicMission(mission) });
    }
    // Cross-instance dedupe gate before planning/supervisor spend:
    // a losing duplicate is superseded and never planned or run;
    // the survivor is returned deduplicated. Degraded storage
    // (null) pauses as storage_wait, exactly like planMission.
    const dedupe = await engine.confirmMissionDedupe(mission.id);
    if (!dedupe) return json(res, 202, { mission: publicMission(mission), deduplicated: false, accepted: true, reason: "storage_wait", plan: null,
      detail: "Task saved in fallback storage. Postgres is temporarily unavailable, so Hydrogen planning pauses before quota spend and resumes automatically." });
    if (!dedupe.confirmed) {
      const existing = dedupe.mission;
      if (existing.status === "queued" && isStalePlanning(existing) && !planningInFlight.has(existing.id)) {
        const r = await planMission(existing, { requestedFactory, objective: existing.objective, context: existing.context || "" });
        if (r.storageWait) return json(res, 202, { mission: publicMission(r.mission), deduplicated: true, accepted: true, reason: "storage_wait", plan: null,
          detail: "Task saved in fallback storage. Postgres is temporarily unavailable, so Hydrogen planning pauses before quota spend and resumes automatically." });
        return json(res, 200, { mission: publicMission(r.mission), deduplicated: true, replanned: true, plan: r.plan });
      }
      return json(res, 200, { mission: publicMission(existing), deduplicated: true, plan: existing.plan || null });
    }
    mission = dedupe.mission;
    // Railway/long-lived: ack the durable card immediately and let the
    // server supervisor plan+run. Holding POST through planning caused
    // the false 65s "submission failed" card while work continued.
    // M1 (bugfix3-02): only async-ack when a supervisor can actually
    // run — startSupervisor is a no-op on serverless and with
    // BEAST_SUPERVISOR=off, so acking 202 there stranded the mission in
    // "planning" behind a success response (the fire-and-forget tick
    // may freeze with the serverless function, and with the supervisor
    // off nothing ever picks the card up). In those deployments fall
    // through and plan inline, exactly like the non-async path.
    const supervisorAvailable = !isServerless(env) && env.BEAST_SUPERVISOR !== "off";
    const asyncSubmit = supervisorAvailable && (reqCtx.getStore()?.submitQueueOnly
      || env.BEAST_ASYNC_SUBMIT === "1"
      || isProductionEnv(env)); // any hosted/prod deploy acks async (canonical check, was Railway/NODE_ENV only)
    if (asyncSubmit) {
      supervisorTick().catch((e) => console.error("supervisor tick failed:", redactSecrets(String(e?.message || e))));
      return json(res, 202, { mission: publicMission(mission), deduplicated: false, plan: null,
        accepted: true, detail: reqCtx.getStore()?.submitQueueOnly ? "Task accepted and queued — live work is at capacity, stale work was archived, and the supervisor will plan/run this without a Retry tap." : "Task saved. Server supervisor is planning and running it; no open tab or Retry tap is needed." });
    }
    const planned = await planMission(mission, { requestedFactory, objective: input.objective, context: input.context || "" });
    if (planned.storageWait) return json(res, 202, { mission: publicMission(planned.mission), deduplicated: false, accepted: true, reason: "storage_wait", plan: null,
      detail: "Task saved in fallback storage. Postgres is temporarily unavailable, so Hydrogen planning pauses before quota spend and resumes automatically." });
    return json(res, 201, { mission: publicMission(planned.mission), deduplicated: false, plan: planned.plan });
  }
  if (path === "/api/run-next" && req.method === "POST") {
    const raw = await body(req);
    // Allowlist + validate (bugfix3-02): a non-string missionId used to
    // be silently ignored, turning "run THAT mission" into a generic
    // run of some other queued mission. Reject instead of guessing.
    const runMissionId = optionalMissionId(raw.missionId, "missionId");
    if (runMissionId.error) return json(res, 400, { error: runMissionId.error });
    const runProjectId = optionalMissionId(raw.projectId, "projectId");
    if (runProjectId.error) return json(res, 400, { error: runProjectId.error });
    const runIdemKey = optionalMissionId(raw.idempotencyKey, "idempotencyKey");
    if (runIdemKey.error) return json(res, 400, { error: runIdemKey.error });
    if (raw.manual != null && typeof raw.manual !== "boolean")
      return json(res, 400, { error: "manual must be true or false" });
    const runFactory = raw.factory == null || raw.factory === "" ? null
      : typeof raw.factory === "string" ? raw.factory.trim() : "";
    if (runFactory !== null && !factoryBySlug(runFactory))
      return json(res, 400, { error: `unknown factory: ${redactSecrets(String(raw.factory ?? "").slice(0, 80))}` });
    const b = { missionId: runMissionId.value, projectId: runProjectId.value,
      factory: runFactory, manual: raw.manual === true, idempotencyKey: runIdemKey.value };
    if (store.degraded) {
      const target = typeof b.missionId === "string" ? store.get("missions", b.missionId) : null;
      return json(res, 202, { ok: true, accepted: true, reason: "storage_wait",
        detail: "Postgres is temporarily unavailable — no child was claimed and no quota was spent. Server supervisor retries automatically after the storage probe.",
        mission: target ? publicMission(target) : null,
        nextProbeAt: store.nextProbeAt ? new Date(store.nextProbeAt).toISOString() : null });
    }
    // Run-on-running (audit 2026-12-28): clear reason, no second run,
    // no quota spent. Checked before idempotency so a refused run
    // never leaves a pending idempotency record behind.
    if (typeof b.missionId === "string" && b.missionId) {
      let existing = store.get("missions", b.missionId);
      if (existing && isPlanningMission(existing) && !isStalePlanning(existing)) {
        const detail = "Task is still being planned by Hydrogen — the card is saved. It runs automatically when planning finishes; if planning died, auto-replan starts after 65 seconds with bounded attempts, then deterministic fallback. No manual Replan tap is needed and it never runs unplanned.";
        return json(res, 409, { ok: false, reason: "planning_in_progress", code: "planning_in_progress", error: detail, detail, mission: publicMission(existing) });
      }
      if (existing && existing.status === "queued" && isStalePlanning(existing) && !planningInFlight.has(existing.id)) {
        // Plan-first: replan the killed planning, then run below.
        const planned = await planMission(existing, { requestedFactory: existing.factory, objective: existing.objective, context: existing.context || "" });
        if (planned.storageWait) return json(res, 202, { ok: true, accepted: true, reason: "storage_wait",
          detail: "Postgres is temporarily unavailable — planning paused before quota spend; server supervisor retries automatically after the storage probe.",
          mission: publicMission(planned.mission) });
        existing = planned.mission;
      }
      // Gemini 503/provider block: auto-recovery requeue (bounded
      // ladder + backoff in the engine), no manual recovery tap.
      if (existing && ["blocked", "failed"].includes(existing.status)
          && !(existing.plan?.steps?.length >= 3 && (!existing.projectId || isStudioLinkedRoot(store, existing)))
          && recoveryEligible(existing)) {
        existing = engine.requeueMission(existing.id, {});
      }
      const orchResumable = existing?.plan?.steps?.length >= 3 && (!existing.projectId || isStudioLinkedRoot(store, existing))
        && existing.orchestration?.state !== "done" && ["running", "blocked"].includes(existing.status);
      if (existing && !orchResumable && existing.status !== "queued" && !isLeaseExpired(existing)
        && (!b.factory || existing.factory === b.factory)
        && (typeof b.projectId !== "string" || existing.projectId === b.projectId)) {
        const running = existing.status === "running";
        const reason = running ? "already_running" : "mission_not_queued";
        const detail = running
          ? "Mission is already running (lease still valid) — a second run was not started and no quota was spent. Wait for it to finish, or poll the sandbox if it is an Antigravity build. If the runner died, Run becomes Reclaim once the lease expires."
          : `Mission is ${existing.status}, not queued — run only starts queued (or lease-expired running) missions. No run was started and no quota was spent.`;
        return json(res, 409, { ok: false, reason, code: reason, error: detail, detail, mission: publicMission(existing) });
      }
    } else {
      // Generic run: a stale-planning queued mission at the head is
      // replanned first instead of being skipped/run unplanned forever.
      const stale = store.all("missions", (m) => m.status === "queued" && isStalePlanning(m)
        && (!b.factory || m.factory === b.factory)
        && (typeof b.projectId !== "string" || m.projectId === b.projectId)
        && !planningInFlight.has(m.id))
        .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0]; // freshest first: old stuck roots must not starve a fresh task
      if (stale) {
        const plannedStale = await planMission(stale, { requestedFactory: stale.factory, objective: stale.objective, context: stale.context || "" });
        if (plannedStale.storageWait) return json(res, 202, { ok: true, accepted: true, reason: "storage_wait",
          detail: "Postgres is temporarily unavailable — planning paused before quota spend; server supervisor retries automatically after the storage probe.",
          mission: publicMission(plannedStale.mission) });
      }
    }
    const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey, scope: "run-next", payload: b });
    if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
    const confirmedIdem = await confirmIdempotency(store, idem);
    if (confirmedIdem.replay) return json(res, 200, { ...confirmedIdem.result, idempotentReplay: true });
    // Internal orchestration (2026-12-30): a planned user task runs as
    // supervisor-dispatched step missions (parallel waves, handoffs,
    // QA/Security cross-checks), resumable across windows. Project
    // pipeline missions keep their own pipeline path.
    try {
    const orchTarget = typeof b.missionId === "string" && b.missionId ? store.get("missions", b.missionId) : null;
    if (orchTarget && (!orchTarget.projectId || isStudioLinkedRoot(store, orchTarget)) && orchTarget.plan?.steps?.length >= 3
      && orchTarget.orchestration?.state !== "done"
      && ["queued", "running", "blocked"].includes(orchTarget.status)) {
      const r = await withIdempotencyHeartbeat(store, idem, () =>
        runOrchestration(engine, orchTarget.id, { runMission, env, fetchImpl, manualResume: b.manual === true }));
      broadcast("run", { ok: r.ok, reason: r.reason || null, missionId: orchTarget.id });
      const out = { ok: r.ok, reason: r.reason || null, detail: r.detail || null,
        state: r.state || null, done: r.done ?? null, total: r.total ?? null,
        mission: publicMission(r.mission || store.get("missions", orchTarget.id)),
        evidence: publicEvidence(r.evidence), orchestration: orchestrationView(store.get("missions", orchTarget.id), store) };
      completeIdempotency(store, idem.record, out);
      return json(res, 200, out);
    }
    // missionId = run THAT queued mission (409 if not queued, via runNext).
    const r = await withIdempotencyHeartbeat(store, idem, () => runNext(engine, { factory: b.factory || null,
      projectId: typeof b.projectId === "string" ? b.projectId : null,
      missionId: typeof b.missionId === "string" && b.missionId ? b.missionId : null, env, fetchImpl }));
    broadcast("run", { ok: r.ok, reason: r.reason || null, missionId: r.mission?.id || null });
    const detail = r.detail || (r.reason === "queue_empty"
      ? "No queued mission to run — add a task first. Nothing was started and no quota was spent."
      : r.reason === "already_running"
      ? "Mission is already running — a second run was not started and no quota was spent."
      : null);
    const out = { ok: r.ok, reason: r.reason || null, detail, mission: publicMission(r.mission) || null, evidence: publicEvidence(r.evidence) };
    completeIdempotency(store, idem.record, out);
    return json(res, 200, out);
    } catch (e) { failIdempotency(store, idem.record, e); throw e; }
  }
}
