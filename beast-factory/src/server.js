// WAIS Studio server — thin composition root over modules/* (Helium layout) — stateless HTTP, LOGIN REQUIRED (Step 1, 2026-12-30: server refuses every data request without login), SSE live log.
// Env: PORT, BEAST_ACCESS_KEY (owner login key; REQUIRED in production,
// fail-closed when unset), GEMINI_API_KEY
// (ONE global key), BEAST_VAULT_SECRET (encrypts key set via settings),
// BEAST_MOCK=1 (tests/demo only), BEAST_DATA (JSON store path),
// DATABASE_URL (Postgres: Neon HTTP for *.neon.tech, pg driver for
// Supabase/other hosts; persistent — preferred on Vercel).
import { createServer } from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { readFileSync, existsSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Store, today } from "../modules/storage/backend.js";
import { redactSecrets, createRateLimiter } from "../modules/security/backend.js";
import { authConfigured, authRequired, keyMatches, requestAuthed, sessionCookieHeader, clearCookieHeader } from "../modules/auth/backend.js";
import { NeonStore, redactDbError } from "../modules/storage/backend.js";
import { Engine, recoveryEligible, isProductionEnv, PROVIDER_RETRY_CAP, workerRepairEligible, WORKER_REPAIR_CAP, isPlanningMission, isStalePlanning, isLeaseExpired } from "../modules/missions/backend.js";
import { FACTORIES, LANES, factoryBySlug } from "./config.js";
import { catalogueForClient, resolveModel, validateModelChoice, modelById, apiModelFor } from "../modules/models/backend.js";
import { planTask, deterministicPlan, callPlannerModel, plannerTimeoutMs } from "../modules/planner/backend.js";
import { sanitizeVoiceSettings, resolveVoiceSettings, parseVoiceCommand } from "../modules/voice/backend.js";
import { runNext, runMission, encryptSecret, resolveApiKey, pollAntigravityMission, downloadAntigravityFiles } from "../modules/workers/backend.js";
import { createClientProject, runProjectPipeline, approveGate, createChangeRequest, clientProgressReport, generateHandover, pushProjectArtifactsToGitHub, classifyWorkerBlocker, workerRepairContext } from "../modules/pipeline/backend.js";
import { githubConfigured, githubStatus, redactGithubError, createGitHubClient } from "../modules/github/backend.js";
import { repoEditProject, reviewProjectPullRequest } from "../modules/repo-edit/backend.js";
import { WHATSAPP_WEBHOOK_PATH, verifySignature, processInbound, notifyMissionEvent, whatsappPanelState, pollWhatsAppAgent, retryFailedNotifications } from "../modules/whatsapp/backend.js";
import { registerArtifact, publicArtifact, ARTIFACT_CONTENT_CAP } from "../modules/evidence/backend.js";
import { registryStatus } from "../modules/skill-loader/backend.js";
import { runOrchestration, orchestrationView, approveOrchestrationStep } from "../modules/orchestration/backend.js";
import { archiveStaleRoots, selectSupervisorCandidate, isStaleSandbox } from "../modules/supervisor/backend.js";
import { artifactVersions, exportBundle, exportFilename, formatBytes, hasBody, deployArtifact, rollbackDeploy, deploymentsOf, stablePath, versionPath, resolveLineage } from "../modules/preview-deploy/backend.js";
import { runTrace, evalChecklist, finalReportMarkdown } from "../modules/evals/backend.js";
import { claimIdempotency, completeIdempotency, failIdempotency, appendMissionEvent, recordProviderOutcome, circuitState, estimateCostUsd, AUTONOMY_CAPS } from "../modules/reliability/backend.js";
// BF-05: proper HTTP error classes — client errors 4xx, storage/provider
// 503, unexpected 500 (never masquerade as 400), every error a request id.
export function httpStatusForError(e) {
  if (Number.isInteger(e?.statusCode)) return e.statusCode;
  const m = String(e?.message || "");
  if (/not found/.test(m)) return 404;
  if (/tenancy violation|not allowlisted|forbidden/.test(m)) return 403;
  if (/illegal transition|not in verify|not running|nothing to poll|no Antigravity interaction|already|conflict|lease|claim/.test(m)) return 409;
  if (/quota cap|request cap|rate limit|too many/.test(m)) return 429;
  if (/Postgres|storage|unreachable|not configured|key not configured/.test(m)) return 503;
  if (/required|must be|unknown|bad |too long|too large|invalid|looks too|cannot run a text mission/.test(m)) return 400;
  return 500;
}

// BF-17: x-forwarded-for is only trustworthy behind a known proxy
// (Vercel sets it; BEAST_TRUST_PROXY=1 opts in elsewhere). On a bare
// bind any client could spoof it to dodge/frame the auth lockout, so
// the socket address is used there. Behind the proxy the LAST hop is
// the one the platform appended — earlier hops are client-supplied and
// spoofable, so they must never key the lockout.
export function clientIpFor(req, env = process.env) {
  const trustProxy = env.VERCEL === "1" || env.BEAST_TRUST_PROXY === "1";
  const raw = trustProxy ? (req.headers["x-forwarded-for"] || req.socket?.remoteAddress) : req.socket?.remoteAddress;
  const hops = String(raw || "unknown").split(",").map((x) => x.trim()).filter(Boolean);
  return hops[hops.length - 1] || "unknown";
}
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
import { SKILLS_DATA, isStarter, skillsForFactory, selectSkills } from "../modules/skills/backend.js";
import { handleFactoryRoute } from "../modules/factories/routers.js";
import { isFactoryUiSlug } from "../modules/factories/_ui.js";
import { collectReports } from "../modules/factories/main-office/backend.js";
import * as teamBus from "../modules/team-bus/backend.js";
const skillsData = SKILLS_DATA;
// Storage: DATABASE_URL set -> Postgres (Neon HTTP / Supabase pg; persistent across
// Vercel cold starts). Unset -> JSON file: /tmp on serverless (EPHEMERAL,
// resets on cold start), data/store.json locally. BEAST_DATA overrides path.
export const isServerless = (env = process.env) => env.VERCEL === "1" || env.BEAST_SERVERLESS === "1";
export const defaultDataPath = (env = process.env) =>
  env.BEAST_DATA || (isServerless(env) ? "/tmp/beast-factory-store.json" : join(root, "data/store.json"));
export function createApp({ store, env = process.env, fetchImpl } = {}) {
  const isProd = isProductionEnv(env);
  const effectiveMock = () => env.BEAST_MOCK === "1" && !isProd; // mock refused in production
  // Step 1 login (2026-12-30, Awais order): BEAST_ACCESS_KEY gate on the
  // SERVER for every data request — state/projects read, artifact
  // download/bundle, preview/app pages, settings, push, agent poll.
  // Only the static shell (login screen), /healthz liveness, /readyz readiness, the auth
  // endpoints and the WhatsApp webhook (own HMAC signature + sender
  // allowlist, fail-closed) are reachable without a session. Production
  // with no key set fails CLOSED (503), never silently open.
  store = store || (env.DATABASE_URL
    ? new NeonStore(env.DATABASE_URL, { ...(fetchImpl ? { fetchImpl } : {}),
        // Fallback snapshot on EVERY Postgres deployment, including
        // long-lived Railway: transient pool/timeout failures must serve
        // disclosed degraded cache instead of 503-ing the whole app.
        // BEAST_FALLBACK_DATA overrides; "off"/"none" disables explicitly.
        fallbackPath: ["off", "none"].includes(String(env.BEAST_FALLBACK_DATA || "").toLowerCase())
          ? null : (env.BEAST_FALLBACK_DATA || "/tmp/beast-factory-fallback.json") })
    : new Store(defaultDataPath(env)));
  const storageKind = () => store.kind === "postgres"
    ? (store.degraded ? "postgres-degraded-fallback" : "postgres")
    : (isServerless(env) && !env.BEAST_DATA ? "json-ephemeral" : "json-file");
  const storeEphemeral = () => storageKind() !== "postgres" && storageKind() !== "json-file";
  // Liveness vs readiness (Railway deploy fix, 2026-12-31): a cold
  // process whose Postgres is unreachable and which has no verified
  // fallback snapshot must still pass the platform healthcheck, or the
  // new deploy is never promoted and the fix can never go live.
  // /healthz is therefore liveness ONLY: always 200, never waits on
  // Postgres beyond a short grace period, and discloses degraded /
  // not-ready storage in the body. /readyz is the honest readiness
  // gate: 200 only when state can actually be served (loaded, or
  // degraded fallback), 503 while cold-unreachable. Startup never
  // blocks on storage: the first probe runs in the background with
  // single-flight + backoff so healthchecks cannot hammer the DB.
  const storageProbe = { inFlight: null, lastError: null, lastErrorAt: 0, failures: 0, nextProbeAt: 0 };
  const noteStorageError = (e) => {
    if (store.kind !== "postgres" || store.degraded) return;
    storageProbe.lastError = redactDbError(e, env.DATABASE_URL); storageProbe.lastErrorAt = Date.now();
    storageProbe.failures++;
    storageProbe.nextProbeAt = Date.now() + Math.min(60000, 15000 * (2 ** Math.min(storageProbe.failures - 1, 2)));
  };
  const noteStorageOk = () => { storageProbe.lastError = null; storageProbe.lastErrorAt = 0; storageProbe.failures = 0; storageProbe.nextProbeAt = 0; };
  function storageStatus() {
    if (store.kind !== "postgres")
      return { ready: true, degraded: false, storage: storageKind(), error: null, nextProbeAt: null };
    if (store.degraded)
      return { ready: true, degraded: true, storage: storageKind(), degradedKind: store.degradedKind || null,
        error: store.degradedReason || null,
        nextProbeAt: store.nextProbeAt ? new Date(store.nextProbeAt).toISOString() : null };
    if (store.loaded && !storageProbe.lastError)
      return { ready: true, degraded: false, storage: "postgres", error: null, nextProbeAt: null };
    // A load/refresh that landed AFTER the recorded probe failure is
    // recovery proof (e.g. supervisor/state refresh beat the probe).
    if (store.loaded && (store.lastRefreshAt || 0) >= storageProbe.lastErrorAt && storageProbe.lastError) {
      noteStorageOk();
      return { ready: true, degraded: false, storage: "postgres", error: null, nextProbeAt: null };
    }
    return { ready: false, degraded: true,
      storage: storageProbe.lastError ? "postgres-unavailable" : "postgres-starting",
      degradedKind: storageProbe.lastError ? "unavailable" : "starting",
      error: storageProbe.lastError,
      nextProbeAt: storageProbe.nextProbeAt ? new Date(storageProbe.nextProbeAt).toISOString() : null };
  }
  function kickStorageProbe() {
    if (store.kind !== "postgres" || storageProbe.inFlight) return storageProbe.inFlight;
    if (store.loaded && !store.degraded && !storageProbe.lastError) return null;
    if (store.degraded && Date.now() < (store.nextProbeAt || 0)) return null;
    if (!store.degraded && Date.now() < storageProbe.nextProbeAt) return null;
    storageProbe.inFlight = Promise.resolve()
      .then(() => store.ready())
      .then(() => { if (!store.degraded) noteStorageOk(); })
      .catch((e) => noteStorageError(e))
      .finally(() => { storageProbe.inFlight = null; });
    return storageProbe.inFlight;
  }
  async function waitForStorageProbe(ms) {
    const p = kickStorageProbe();
    if (!p || !(ms > 0)) return;
    await Promise.race([p, new Promise((r) => setTimeout(r, ms))]);
  }
  const probeWaitMs = (name, dflt, max) => {
    const n = Number(env[name]);
    return Number.isFinite(n) && n >= 0 ? Math.min(max, Math.floor(n)) : dflt;
  };
  kickStorageProbe(); // background only; listen/health never block on DB
  // Honest data-plane failure: state/API stay 503 (never fake empty
  // state) while cold-unreachable, with ready/degraded/next-probe so
  // the UI and operator can tell "alive but not ready" from "down".
  const storageUnavailableBody = (e, { record = true } = {}) => {
    if (record && !e?.storageBackoff) noteStorageError(e);
    const st = storageStatus();
    return { error: `storage unavailable: ${redactDbError(e, env.DATABASE_URL)}`,
      code: "storage_unavailable", ready: st.ready, degraded: true, storage: st.storage,
      ...(st.nextProbeAt ? { nextProbeAt: st.nextProbeAt } : {}) };
  };
  // Data-plane refresh with cold-outage circuit breaker: while the
  // background probe is in backoff, state polls answer honest 503
  // immediately instead of each opening a fresh Postgres connect.
  async function refreshStore() {
    if (store.kind === "postgres" && !storageStatus().ready
      && !storageProbe.inFlight && Date.now() < storageProbe.nextProbeAt) {
      const e = new Error(storageProbe.lastError || "Postgres unreachable");
      e.storageBackoff = true; throw e;
    }
    await store.refresh();
    if (store.kind === "postgres" && !store.degraded) noteStorageOk();
  }
  const engine = new Engine(store);
  // WhatsApp mission notifications: queued synchronously in the outbox by
  // notifyMissionEvent, sent async; json() awaits these before answering a
  // mutating request so the send + its status land before any freeze.
  // Only sends triggered by THIS request block its response (Helium
  // defect: a global pending set made unrelated mutations wait). The
  // AsyncLocalStorage request context carries the per-request set.
  engine.onTransition = (mission, to) => {
    if (!["done", "blocked", "failed"].includes(to)) return;
    const p = notifyMissionEvent(store, mission, to, { env, fetchImpl }).catch(() => {});
    const ctx = reqCtx.getStore();
    if (ctx?.pendingWhatsApp) { ctx.pendingWhatsApp.add(p); p.finally(() => ctx.pendingWhatsApp.delete(p)); }
  };
  const sseClients = new Set();
  const broadcast = (type, data) => {
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) { sseClients.delete(res); continue; }
      try { res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); }
      catch { sseClients.delete(res); } // dead client must never break the mutation that triggered the broadcast
    }
  };

  const clientIp = (req) => clientIpFor(req, env);
  // Hardening 2: per-IP token buckets on expensive ops. In-memory
  // = per-instance on serverless (effective limit scales with instance
  // count; STRATEGY notes the shared-store upgrade). Denial is an honest
  // 429 + Retry-After, before any quota/provider work starts. Env can
  // tune capacities (ops/tests); defaults: run 30/min, push 10/min,
  // whatsapp-agent poll 30/min. Concurrency cap 4 in-flight/IP across
  // these ops so one client cannot pin every serverless slot.
  const capFromEnv = (name, dflt) => { const n = Math.floor(Number(env[name])); return Number.isFinite(n) && n > 0 ? n : dflt; };
  const limiters = {
    run: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_RUN_PER_MIN", 30) }),
    push: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_PUSH_PER_MIN", 10) }),
    waPoll: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_WA_POLL_PER_MIN", 30) }),
    planner: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_PLANNER_PER_MIN", 30) }),
    // Login guessing: 10 tries/min/IP, then 429 (lockout by rate, honest).
    login: createRateLimiter({ capacity: capFromEnv("BEAST_RATE_LIMIT_LOGIN_PER_MIN", 10) }),
  };
  const expensiveOp = (method, path) => {
    if (method !== "POST") return null;
    // Planner POST spends provider calls (ladder) — rate-limited like run.
    if (path === "/api/missions") return "planner";
    if (path === "/api/run-next" || /^\/api\/projects\/[\w-]+\/run-pipeline$/.test(path)
      || /^\/api\/missions\/[\w-]+\/poll$/.test(path)
      || /^\/api\/factories\/[a-z-]+\/(run|request-service)$/.test(path)
      || path === "/api/team/requests" || /^\/api\/team\/requests\/[\w-]+\/execute$/.test(path)) return "run";
    if (/^\/api\/projects\/[\w-]+\/(github-push|repo-edit|pr-review)$/.test(path)
      || /^\/api\/artifacts\/[\w-]+\/(deploy|rollback|regenerate)$/.test(path)) return "push";
    if (path === "/api/whatsapp/agent/poll") return "waPoll";
    return null;
  };
  const inFlightByIp = new Map();
  const MAX_CONCURRENT_EXPENSIVE = capFromEnv("BEAST_RATE_LIMIT_MAX_CONCURRENT", 4);
  // Public mission shape: lease token never leaves the server.
  const publicMission = (m) => {
    if (!m || typeof m !== "object") return m;
    const { lease, ...rest } = m;
    // Strip artifact BODIES from mission shapes: evidence/orchestration
    // bodies live in the artifact registry (preview/download by id).
    // Inlining them made every /api/state poll carry the full files.
    const stripBodies = (arts) => Array.isArray(arts)
      ? arts.map((a) => a && typeof a === "object" && typeof a.content === "string"
          ? { name: a.name, summary: a.summary || "", bytes: Buffer.byteLength(a.content), hasContent: Boolean(a.content) } : a)
      : arts;
    if (rest.evidence?.artifacts) rest.evidence = { ...rest.evidence, artifacts: stripBodies(rest.evidence.artifacts) };
    if (rest.orchestration?.steps) rest.orchestration = { ...rest.orchestration,
      steps: rest.orchestration.steps.map(({ artifactBodies, ...st }) => ({ ...st,
        artifactBodies: stripBodies(artifactBodies || []) })) };
    return { ...rest, lease: lease ? { owner: lease.owner, fence: lease.fence, expiresAt: lease.expiresAt, heartbeatAt: lease.heartbeatAt } : null };
  };
  // Deep-strip lease tokens from factory/team response shapes.
  const stripLeaseTokens = (v) => {
    if (Array.isArray(v)) return v.map(stripLeaseTokens);
    if (v && typeof v === "object") {
      const out = {};
      for (const [k, val] of Object.entries(v)) {
        if (k === "lease" && val && typeof val === "object") {
          const { token, ...lease } = val; out[k] = lease;
        } else out[k] = stripLeaseTokens(val);
      }
      return out;
    }
    return v;
  };
  const publicEvidence = (ev) => {
    if (!ev || typeof ev !== "object" || !Array.isArray(ev.artifacts)) return ev || null;
    return { ...ev, artifacts: ev.artifacts.map((a) => a && typeof a === "object" && typeof a.content === "string"
      ? { name: a.name, summary: a.summary || "", bytes: Buffer.byteLength(a.content), hasContent: Boolean(a.content) } : a) };
  };
  // ---- Hydrogen planner (shared: new task + stale-planning replan) ----
  // Ledger row is inserted BEFORE each provider call (status dispatched)
  // and updated after (spent + outcome): a killed function mid-call still
  // leaves the spend recorded — never lost, never double-counted on retry
  // (unique key per attempt). Breaker records planner + fallback outcomes
  // for real provider attempts only (quota-cap/no-key throws are not
  // provider failures). 400/401/403 stop the ladder (planner module).
  const planningInFlight = new Set();
  const MAX_PLANNING_ATTEMPTS = 2; // full ladder once, fast-only retry once, then deterministic (round-3: 3 dead windows took ~5min)
  async function planMission(mission, { requestedFactory = "main-office", objective, context = "" } = {}) {
    if (store.degraded) {
      const cur = store.get("missions", mission.id) || mission;
      const queued = cur.submission?.state === "planning" ? cur
        : store.update("missions", cur.id, { submission: { state: "planning", at: new Date().toISOString(),
            firstAt: cur.submission?.firstAt || new Date().toISOString(), attempt: cur.submission?.attempt || 0,
            maxAttempts: MAX_PLANNING_ATTEMPTS } });
      return { mission: queued, plan: null, plannerAttempts: [], replanned: false, storageWait: true };
    }
    if (planningInFlight.has(mission.id)) return { mission: store.get("missions", mission.id) || mission, plan: mission.plan || null, replanned: false, inFlight: true };
    planningInFlight.add(mission.id);
    // Attempt counting is monotonic against the FRESHEST stored card:
    // a stale caller/merge must never reset 2/2 back to 1/3 and loop.
    const storedMission = store.get("missions", mission.id) || mission;
    if (storedMission.plan?.steps?.length && storedMission.submission?.state === "planned") {
      planningInFlight.delete(mission.id);
      return { mission: storedMission, plan: storedMission.plan, replanned: false, inFlight: false };
    }
    mission = storedMission;
    const planningAttempt = Math.max(mission.submission?.attempt || 0, storedMission.submission?.attempt || 0) + 1;
    const firstPlanningAt = mission.submission?.firstAt || mission.submission?.at || new Date().toISOString();
    try {
      mission = store.update("missions", mission.id, { submission: { state: "planning", at: new Date().toISOString(), firstAt: firstPlanningAt,
        attempt: planningAttempt, maxAttempts: MAX_PLANNING_ATTEMPTS,
        autoReplan: planningAttempt > 1, fastRetry: planningAttempt === MAX_PLANNING_ATTEMPTS } }) || mission;
      try { await store.flush(); } catch {}
      broadcast("mission", mission);
      const planSkills = selectSkills(store, "main-office", objective);
      const { key } = resolveApiKey(store, env);
      const plannerAttempts = [];
      const providerAttempts = new Set();
      const onAttempt = (modelId, ok) => {
        if (!providerAttempts.has(modelId)) return; // no provider call was made
        recordProviderOutcome(store, modelId, ok);
      };
      let plan;
      try {
        if (planningAttempt > MAX_PLANNING_ATTEMPTS) {
          // Planning function died in every bounded window: deterministic
          // fallback in code, honestly labelled — never manual Replan,
          // never another unbounded planner spend.
          plan = deterministicPlan({ objective, factories: FACTORIES, skills: planSkills, requestedFactory,
            fallbacks: [{ model: "hydrogen", error: `planning died ${MAX_PLANNING_ATTEMPTS} times without a plan; deterministic fallback after bounded auto-replan` }] });
        } else if (effectiveMock()) {
          plan = deterministicPlan({ objective, factories: FACTORIES, skills: planSkills, used: "mock", requestedFactory });
        } else if (!key) {
          plan = await planTask({ objective, context, factories: FACTORIES, skills: planSkills, requestedFactory, onAttempt,
            maxModelCalls: planningAttempt > 1 ? 1 : AUTONOMY_CAPS.maxModelCalls,
            ladder: planningAttempt > 1 ? ["flash-lite-3-5"] : null,
            callModel: async () => { throw new Error("key not configured: set GEMINI_API_KEY on the server (one global key for all factories)"); } });
        } else {
          const startedAt = Date.now();
          plan = await planTask({ objective, context, factories: FACTORIES, skills: planSkills, requestedFactory, onAttempt,
            maxModelCalls: planningAttempt > 1 ? 1 : AUTONOMY_CAPS.maxModelCalls,
            ladder: planningAttempt > 1 ? ["flash-lite-3-5"] : null,
            callModel: async (modelId, prompt) => {
              const entry = modelById(modelId);
              // Breaker-open planner model: skip instantly (no quota, no
              // 18s burn) so the ladder reaches a working model fast.
              if (circuitState(store, modelId).open)
                throw new Error(`circuit open: ${modelId} failed repeatedly, skipped to next planner model`);
              const pf = engine.preflight(entry.lane, 1);
              if (!pf.ok) throw new Error(pf.reason);
              if (entry.rpd) {
                const seen = new Set();
                const usedToday = store.all("quotaLedger", (q) => q.day === today() && q.status !== "released"
                    && (q.modelId === modelId || q.model === apiModelFor(entry, env)))
                  .filter((q) => { const k = q.idempotencyKey || q.id; if (seen.has(k)) return false; seen.add(k); return true; }).length;
                if (usedToday >= entry.rpd)
                  throw new Error(`model quota cap: ${modelId} already used ${usedToday}/${entry.rpd} requests today`);
              }
              const remainingMs = AUTONOMY_CAPS.deadlineMs - (Date.now() - startedAt);
              const attemptTimeoutMs = plannerTimeoutMs(modelId, remainingMs);
              if (attemptTimeoutMs < 3000) throw new Error("planner time budget exhausted in this request window");
              // BEFORE the call: durable ledger row (counts toward caps).
              const seq = store.all("quotaLedger", (q) => q.plannerMissionId === mission.id).length + 1;
              const estTokens = Math.ceil(objective.length / 4) + 2000;
              const row = store.insert("quotaLedger", {
                missionId: null, plannerMissionId: mission.id, kind: "planner",
                lane: entry.lane, modelId, model: apiModelFor(entry, env), modelRpd: entry.rpd || null,
                units: 1, day: today(), status: "dispatched", phase: "dispatched", requestNumber: null,
                reason: `planner: Hydrogen plan attempt ${seq} (${modelId})`,
                idempotencyKey: `quota:planner:${mission.id}:${seq}:${modelId}`,
                estTokens, estCostUsd: estimateCostUsd(estTokens, env),
                dispatchedAt: new Date().toISOString(),
              });
              plannerAttempts.push(modelId);
              providerAttempts.add(modelId);
              try { await store.flush(); if (store.degraded) throw new Error("Postgres temporarily unavailable"); }
              catch (e) { // never spend provider quota unrecorded
                store.update("quotaLedger", row.id, { status: "released", phase: "released", releaseReason: "planner ledger flush failed before provider call" });
                const err = new Error(`storage write failed before planner call — no model call made: ${redactDbError(e, env.DATABASE_URL)}`);
                err.plannerFatal = true; throw err;
              }
              try {
                let lastThinkFlush = 0;
                const text = await callPlannerModel({ apiKey: key, modelId, prompt, fetchImpl, env,
                  timeoutMs: attemptTimeoutMs,
                  onThought: (thought) => { // live thinking on the card
                    const now = Date.now(); if (now - lastThinkFlush < 1500) return; lastThinkFlush = now;
                    try { store.update("missions", mission.id, { liveThinking: {
                      model: apiModelFor(entry, env), text: String(thought).slice(-4000),
                      at: new Date().toISOString(), live: true } });
                      store.flush().catch(() => {}); } catch {}
                  } });
                store.update("quotaLedger", row.id, { status: "spent", phase: "confirmed", outcome: "provider_ok" });
                return text;
              } catch (e) {
                store.update("quotaLedger", row.id, { status: "spent", phase: "failed", outcome: "provider_error",
                  error: redactSecrets(e.message).slice(0, 200) });
                throw e;
              }
            } });
        }
      } catch (e) {
        plan = deterministicPlan({ objective, factories: FACTORIES, skills: planSkills,
          requestedFactory, fallbacks: [{ model: "hydrogen", error: `planner crashed: ${redactSecrets(e.message).slice(0, 200)}` }] });
      }
      const lead = plan.steps.find((s) => s.owner !== "main-office")?.owner;
      const leadFactory = lead && factoryBySlug(lead) ? lead : "main-office";
      const planNote = `PLAN SUMMARY (planner: ${plan.planner.used}): ${plan.summary}`;
      const baseContext = String(context || "").split("\n\nPLAN SUMMARY")[0].replace(/^PLAN SUMMARY.*$/s, "");
      const nextContext = baseContext ? `${baseContext}\n\n${planNote}`.slice(0, 20000) : planNote.slice(0, 20000);
      const freshMission = store.get("missions", mission.id);
      mission = store.update("missions", mission.id, {
        plan, submission: { state: "planned", at: new Date().toISOString(), firstAt: firstPlanningAt, plannerUsed: plan.planner.used,
          attempt: planningAttempt, maxAttempts: MAX_PLANNING_ATTEMPTS, autoReplanned: planningAttempt > 1 },
        ...(freshMission.status === "queued"
          ? { factory: leadFactory, lane: factoryBySlug(leadFactory).lane, context: nextContext } : {}),
      });
      appendMissionEvent(store, mission.id, "planned", {
        requested: plan.planner.requested, used: plan.planner.used,
        fallbacks: plan.planner.fallbacks.map((f) => f.model),
        leadFactory, requestedFactory, skills: plan.skills, steps: plan.steps.length,
        plannerCalls: plannerAttempts.length });
      store.log("mission.planned", { missionId: mission.id, used: plan.planner.used,
        fallbacks: plan.planner.fallbacks.map((f) => f.model), leadFactory, skills: plan.skills });
      broadcast("mission", mission);
      return { mission, plan, plannerAttempts, replanned: true };
    } finally { planningInFlight.delete(mission.id); }
  }
  // Server-side supervisor tick (Railway long-lived process): planning,
  // orchestration resume and stale sandbox polling continue with NO open
  // tab. One window at a time; fresh roots first; stale roots archived
  // (superseded, data preserved) so old work cannot fill the claim cap.
  let supervisorTimer = null, supervisorTickInFlight = null, supervisorFailures = 0;
  async function executeMissionWindow(missionId) {
    let mission = store.get("missions", missionId);
    if (!mission) return { ok: false, reason: "mission_not_found" };
    if (isPlanningMission(mission)) {
      if (!isStalePlanning(mission) && planningInFlight.has(mission.id))
        return { ok: true, reason: "planning_in_progress", mission };
      const planned = await planMission(mission, { requestedFactory: mission.factory,
        objective: mission.objective, context: mission.context || "" });
      if (planned.storageWait) return { ok: true, reason: "storage_wait", mission: planned.mission };
      mission = planned.mission;
    }
    if (mission.plan?.steps?.length >= 3 && !mission.projectId
      && mission.orchestration?.state !== "done"
      && ["queued", "running", "blocked"].includes(mission.status))
      return runOrchestration(engine, mission.id, { runMission, env, fetchImpl, deadlineMs: isServerless(env) ? 52000 : 240000 });
    if (["blocked", "failed"].includes(mission.status) && recoveryEligible(mission))
      mission = engine.requeueMission(mission.id, {});
    if (mission.status === "queued" || isLeaseExpired(mission))
      return runNext(engine, { missionId: mission.id, env, fetchImpl });
    return { ok: true, reason: "nothing_due", mission };
  }
  async function supervisorTick({ now = Date.now() } = {}) {
    if (supervisorTickInFlight) return supervisorTickInFlight;
    supervisorTickInFlight = (async () => {
      // Cold-unreachable with no snapshot: respect probe backoff instead
      // of letting every tick hammer Postgres. No archive/claim/spend
      // on state we have not loaded.
      const st0 = storageStatus();
      if (!st0.ready && !storageProbe.inFlight && Date.now() < storageProbe.nextProbeAt)
        return { ok: true, archived: [], candidate: null, reason: "storage_wait",
          degraded: true, ready: false, nextProbeAt: st0.nextProbeAt, error: st0.error };
      let refreshError = null;
      await store.refresh?.().catch((e) => { refreshError = e; noteStorageError(e); });
      if (!refreshError && store.kind === "postgres" && !store.degraded) noteStorageOk();
      if (store.degraded || refreshError) {
        // Circuit open: probe only. Do not archive, claim children, plan,
        // or spend quota on non-durable state; leases stay resumable and
        // the next tick after recovery continues automatically.
        await store.flush?.().catch(() => {});
        const st = storageStatus();
        return { ok: true, archived: [], candidate: null, reason: "storage_wait",
          degraded: true, ready: st.ready,
          nextProbeAt: st.nextProbeAt,
          error: refreshError ? redactDbError(refreshError, env.DATABASE_URL) : (store.degradedReason || st.error) };
      }
      const archived = archiveStaleRoots(store, { now, inFlight: engine.inFlight });
      const candidate = selectSupervisorCandidate(store.all("missions"), { now, inFlight: engine.inFlight });
      if (!candidate) { if (archived.length) await store.flush?.().catch(() => {}); return { ok: true, archived, candidate: null }; }
      const result = await executeMissionWindow(candidate.mission.id);
      await store.flush?.().catch(() => {});
      broadcast("supervisor", { missionId: candidate.mission.id, reason: candidate.reason, archived });
      return { ok: result?.ok !== false, archived, candidate: { id: candidate.mission.id, reason: candidate.reason }, result };
    })();
    try { return await supervisorTickInFlight; }
    finally { supervisorTickInFlight = null; }
  }
  function startSupervisor() {
    if (supervisorTimer || isServerless(env) || env.BEAST_SUPERVISOR === "off") return null;
    const everyMs = Math.max(1000, Math.floor(Number(env.BEAST_SUPERVISOR_TICK_MS) || 5000));
    const schedule = (delayMs) => {
      supervisorTimer = setTimeout(async () => {
        supervisorTimer = null;
        let delay = everyMs;
        try {
          const r = await supervisorTick();
          if (r?.reason === "storage_wait") {
            supervisorFailures++;
            const probeAt = Math.max(store.nextProbeAt || 0, storageProbe.nextProbeAt || 0);
            const probeDelay = probeAt ? probeAt - Date.now() : 0;
            delay = Math.max(everyMs, Math.min(60000, probeDelay || Math.min(60000, everyMs * (2 ** Math.min(supervisorFailures, 4)))));
          } else supervisorFailures = 0;
        } catch (e) {
          supervisorFailures++;
          console.error("supervisor tick failed:", redactSecrets(e.message));
          delay = Math.min(60000, everyMs * (2 ** Math.min(supervisorFailures, 4)));
        }
        if (!isServerless(env) && env.BEAST_SUPERVISOR !== "off") schedule(delay);
      }, Math.max(0, delayMs));
      supervisorTimer.unref?.();
    };
    schedule(0); // immediate first tick, then adaptive single-flight loop
    return supervisorTimer;
  }
  function stopSupervisor() { if (supervisorTimer) clearTimeout(supervisorTimer); supervisorTimer = null; }
  // Per-agent API keys (2026-12-28): ORGANIZATION-ONLY. A key can be saved
  // per factory (encrypted, hint shown) so Awais can keep his keys sorted,
  // but resolveApiKey is UNCHANGED — one global/env key runs everything,
  // one quota ledger, one set of caps. Separate keys/projects must NOT be
  // wired to multiply free quota. Cipher/full key never leave the server.
  const AGENT_KEYS_NOTE = "Per-agent keys are organization-only: saved encrypted per specialist for sorting, but ONE global key runs everything under one quota ledger and one set of caps. Do not wire separate keys/projects to multiply free quota.";
  const maskedAgentKeys = () => Object.fromEntries(FACTORIES.map((f) => {
    const rec = store.data.settings.agentKeys?.[f.slug];
    return [f.slug, { configured: Boolean(rec?.cipher), hint: rec?.hint || null }];
  }));
  // Security headers (hardening 2 adds Permissions-Policy, COOP/CORP,
  // and HSTS on https/prod only — HSTS over plain-http localhost would
  // pin a dev origin to https and break local testing).
  const secHeaders = (req) => {
    const trustProxy = env.VERCEL === "1" || env.BEAST_TRUST_PROXY === "1";
    const https = isProd || (trustProxy && String(req?.headers?.["x-forwarded-proto"] || "").split(",").pop().trim() === "https");
    return { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
      "permissions-policy": "microphone=(self), camera=(), geolocation=(), payment=()",
      "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin",
      ...(https ? { "strict-transport-security": "max-age=31536000; includeSubDomains" } : {}),
      // CSP (Helium defect): same-origin only; inline styles allowed for the
      // control room's style attributes, no inline/eval scripts, no framing.
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" };
  };
  // Mutating responses wait for the Postgres write to land — success means
  // persisted. A failed flush is an honest 500, never a fake success.
  const reqCtx = new AsyncLocalStorage(); // declared before onTransition uses it at runtime
  const jsonGzCache = new Map(); // etag -> gzipped JSON body (bounded in json())
  const json = async (res, code, obj, extraHeaders = {}) => {
    const pending = reqCtx.getStore()?.pendingWhatsApp;
    // Ack-fast (WhatsApp webhook): never await pending work here — that
    // defeated the 202 ack and made Meta retry/timeout.
    if (reqCtx.getStore() && !reqCtx.getStore().ackFast && reqCtx.getStore().method !== "GET" && pending?.size)
      await Promise.allSettled([...pending]);
    if (reqCtx.getStore() && reqCtx.getStore().method !== "GET" && code < 400) {
      try { await store.flush(); }
      catch (e) { code = 500; obj = { error: `storage write failed: ${redactDbError(e, env.DATABASE_URL)}` }; }
    }
    const payload = Buffer.from(JSON.stringify(obj));
    const req0 = reqCtx.getStore()?.req;
    // Poll speed (mobile data): GET 200 gets a content ETag; an unchanged
    // /api/state poll answers 304 with no body instead of re-sending the
    // whole board every 2s.
    const etag = reqCtx.getStore()?.method === "GET" && code === 200
      ? '"' + createHash("sha256").update(payload).digest("hex").slice(0, 20) + '"' : null;
    if (etag && req0?.headers?.["if-none-match"] === etag) {
      res.writeHead(304, { etag, "cache-control": "no-cache", ...secHeaders(req0) });
      return res.end();
    }
    const gz = payload.length > 4096 && /\bgzip\b/.test(req0?.headers?.["accept-encoding"] || "");
    res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "x-request-id": reqCtx.getStore()?.requestId || randomUUID(), ...secHeaders(req0), ...(etag ? { etag } : {}), ...(gz ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}), ...extraHeaders });
    if (!gz) return res.end(payload);
    // Gzip cache keyed by content ETag: identical poll payloads (the
    // common case between changes) skip re-compressing ~100KB+ on
    // serverless CPU every few seconds. Bounded, oldest evicted.
    let gzBuf = etag ? jsonGzCache.get(etag) : null;
    if (!gzBuf) {
      gzBuf = gzipSync(payload);
      if (etag) { jsonGzCache.set(etag, gzBuf); if (jsonGzCache.size > 8) jsonGzCache.delete(jsonGzCache.keys().next().value); }
    }
    res.end(gzBuf);
  };
  const body = (req) => new Promise((resolve, reject) => {
    // Collect Buffers and decode ONCE: string-concatenating chunks corrupts
    // multi-byte UTF-8 (Urdu objectives) split across a chunk boundary into
    // U+FFFD replacement characters — silent data damage on exactly the
    // text this app is used with.
    const chunks = []; let size = 0, settled = false, tooLarge = false;
    const fail = (e) => { if (!settled) { settled = true; reject(e); } };
    req.on("data", (c) => {
      size += c.length;
      // Drain-and-discard past the cap, then answer 413 on end: destroying
      // the socket gave clients ECONNRESET instead of the honest error.
      if (size > 4_500_000) { tooLarge = true; chunks.length = 0; return; }
      if (!tooLarge) chunks.push(c);
    });
    req.on("end", () => {
      if (settled) return;
      if (tooLarge) { const e = new Error("request body too large"); e.statusCode = 413; return fail(e); }
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) { settled = true; return resolve({}); }
      let parsed; try { parsed = JSON.parse(text); } catch { const e = new Error("request body must be valid JSON"); e.statusCode = 400; return fail(e); }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { const e = new Error("request body must be a JSON object"); e.statusCode = 400; return fail(e); }
      settled = true; resolve(parsed);
    });
    req.on("error", fail);
  });
  // Raw body for the WhatsApp webhook: Meta's HMAC signature is over the
  // exact bytes, so JSON parsing happens after verification.
  const rawBody = (req) => new Promise((resolve, reject) => {
    const chunks = []; let size = 0, tooLarge = false;
    req.on("data", (c) => { size += c.length; if (size > 1_000_000) { tooLarge = true; chunks.length = 0; return; } if (!tooLarge) chunks.push(c); });
    req.on("end", () => { if (tooLarge) { const e = new Error("request body too large"); e.statusCode = 413; return reject(e); } resolve(Buffer.concat(chunks)); });
    req.on("error", reject);
  });

  // Static speed (mobile data): in-memory cache + ETag/304 + gzip.
  // Was readFileSync + no-cache full body every load (app.js ~104KB).
  const staticCache = new Map();
  const serveStatic = (req, res, file, ctype) => {
    let ent = staticCache.get(file);
    if (!ent) { const buf = readFileSync(file); ent = { buf, gz: gzipSync(buf), etag: '"' + createHash("sha256").update(buf).digest("hex").slice(0, 16) + '"' }; staticCache.set(file, ent); }
    const headers = { "content-type": ctype, "cache-control": "no-cache", etag: ent.etag, vary: "accept-encoding", ...secHeaders(req) };
    if (req.headers["if-none-match"] === ent.etag) { res.writeHead(304, headers); return res.end(); }
    if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) { res.writeHead(200, { ...headers, "content-encoding": "gzip" }); return res.end(ent.gz); }
    res.writeHead(200, headers); return res.end(ent.buf);
  };
  const handler = (req, res) => reqCtx.run({ method: req.method, req, pendingWhatsApp: new Set(), requestId: randomUUID() }, async () => {
    const url = new URL(req.url, "http://x");
    const path = url.pathname;
    try {
      if (path === "/healthz" || path === "/readyz") {
        // Liveness (/healthz): ALWAYS 200 once the process can answer.
        // Railway/Render healthchecks gate deploy promotion on this;
        // returning 503 for a cold unreachable Postgres (no snapshot)
        // deadlocked deploys — the fix could never replace the broken
        // build. Short grace wait only, so a healthy/fast DB still
        // reports clean minimal health and a quota-degraded DB still
        // reports fallback, without blocking on connect timeouts.
        // Readiness (/readyz): honest gate, 503 until state can be
        // served (loaded or degraded fallback), longer bounded wait.
        const isReady = path === "/readyz";
        await waitForStorageProbe(isReady
          ? probeWaitMs("BEAST_READINESS_PROBE_WAIT_MS", 2500, 10000)
          : probeWaitMs("BEAST_HEALTH_PROBE_WAIT_MS", 250, 1000));
        const st = storageStatus();
        if (st.ready && !st.degraded && !isReady)
          // Minimal healthy liveness: no diagnostics/config leak.
          return json(res, 200, { ok: true, service: "beast-factory", skillRegistryLoaded: registryStatus().loaded });
        const bodyOut = { ok: isReady ? st.ready : true, service: "beast-factory",
          skillRegistryLoaded: registryStatus().loaded,
          ready: st.ready, degraded: st.degraded, storage: st.storage,
          ...(st.degradedKind ? { degradedKind: st.degradedKind } : {}),
          ...(st.nextProbeAt ? { nextProbeAt: st.nextProbeAt } : {}),
          ...(st.degraded ? { error: st.ready
            ? `Postgres temporarily unavailable — serving fallback cache; work pauses before quota spend and merges back when Postgres returns: ${st.error || ""}`
            : `storage unavailable: Postgres unreachable and no verified fallback snapshot on this instance; process is alive, state is not ready, probing with backoff: ${st.error || "starting"}` } : {}) };
        return json(res, isReady && !st.ready ? 503 : 200, bodyOut);
      }
      if (path === "/" || path === "/index.html") return serveStatic(req, res, join(root, "public/index.html"), "text/html; charset=utf-8");
      if (path === "/styles.css") return serveStatic(req, res, join(root, "public/styles.css"), "text/css");
      const modUi = path.match(/^\/modules\/([a-z-]+)\/ui\.js$/);
      if (modUi && existsSync(join(root, "modules", modUi[1], "ui.js"))) return serveStatic(req, res, join(root, "modules", modUi[1], "ui.js"), "text/javascript");
      const facUi = path.match(/^\/modules\/factories\/([a-z-]+)\/(ui|data)\.js$/);
      if (facUi && isFactoryUiSlug(facUi[1]) && existsSync(join(root, "modules", "factories", facUi[1], `${facUi[2]}.js`))) return serveStatic(req, res, join(root, "modules", "factories", facUi[1], `${facUi[2]}.js`), "text/javascript");
      if (path === "/app.js") return serveStatic(req, res, join(root, "public/app.js"), "text/javascript");
      if (path === "/icon.svg" || path === "/favicon.ico") { res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400", ...secHeaders(req) }); return res.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="20" fill="#0d0f12"/><text x="50" y="68" font-size="56" text-anchor="middle" fill="#f5a623">◆</text></svg>`); }
      if (path === "/manifest.webmanifest") return json(res, 200, { name: "WAIS Studio", short_name: "WAIS Studio", display: "standalone", background_color: "#0d0f12", theme_color: "#f5a623", start_url: "/", icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }] });
      // ---- Step 1 login endpoints + server gate ----
      const secureCookie = isProd || ((env.VERCEL === "1" || env.BEAST_TRUST_PROXY === "1")
        && String(req.headers["x-forwarded-proto"] || "").split(",").pop().trim() === "https");
      if (path === "/api/auth/status" && req.method === "GET")
        return json(res, 200, { ok: true, authRequired: authRequired(env, isProd),
          configured: authConfigured(env), authed: !authRequired(env, isProd) || requestAuthed(req, env) });
      if (path === "/api/auth/login" && req.method === "POST") {
        if (!authConfigured(env))
          return json(res, 503, { error: "login not configured: BEAST_ACCESS_KEY is not set on the server (Vercel env, Production + Preview). Set it and redeploy — until then every data request is refused.", code: "login_not_configured" });
        const verdict = limiters.login.take(clientIp(req));
        if (!verdict.ok)
          return json(res, 429, { error: `too many login tries — wait ${verdict.retryAfterSec}s and try again`, retryAfterSec: verdict.retryAfterSec },
            { "retry-after": String(verdict.retryAfterSec) });
        const b = await body(req);
        // No store.log here: auth runs before store.refresh(), and a
        // pre-load log+save on the Postgres store could fight the merge.
        if (!keyMatches(typeof b.key === "string" ? b.key : "", env))
          return json(res, 401, { error: "Wrong access key. Check it and try again.", code: "login_failed" });
        return json(res, 200, { ok: true, authed: true },
          { "set-cookie": sessionCookieHeader(env, { secure: secureCookie }) });
      }
      if (path === "/api/auth/logout" && req.method === "POST") {
        await body(req).catch(() => ({}));
        return json(res, 200, { ok: true, authed: false },
          { "set-cookie": clearCookieHeader({ secure: secureCookie }) });
      }
      // Gate: everything data-bearing needs login. Exempt: static shell
      // above, /healthz + /readyz, auth endpoints, WhatsApp webhook (HMAC +
      // allowlist below). Preview/app pages are data — gated too, so a
      // leaked preview link alone shows nothing.
      if (authRequired(env, isProd) && path !== WHATSAPP_WEBHOOK_PATH
        && (path.startsWith("/api/") || path.startsWith("/preview/") || path.startsWith("/app/"))) {
        if (!authConfigured(env))
          return json(res, 503, { error: "login not configured: BEAST_ACCESS_KEY is not set on the server (Vercel env, Production + Preview). Set it and redeploy — until then every data request is refused.", code: "login_not_configured" });
        if (!requestAuthed(req, env))
          return json(res, 401, { error: "Login required. Open WAIS Studio and enter your access key.", code: "login_required" },
            { "www-authenticate": "WAIS-Login" });
      }
      // Shareable preview (P3): /preview/:artifactId renders the stored
      // HTML body (never the summary). CSP sandbox: scripts run isolated,
      // no same-origin access to WAIS Studio.
      const previewMatch = path.match(/^\/preview\/([\w-]+)$/);
      const appMatch = path.match(/^\/app\/([a-f0-9]{16})(?:\/v\/(\d+))?\/?$/);
      if ((previewMatch || appMatch) && req.method === "GET") {
        try { await refreshStore(); } catch (e) { return json(res, 503, storageUnavailableBody(e)); }
        const a = previewMatch ? store.get("artifacts", previewMatch[1])
          : resolveLineage(store, appMatch[1], appMatch[2] ? Number(appMatch[2]) : null);
        if (!a) return json(res, 404, { error: "artifact not found" });
        if (!hasBody(a)) return json(res, 409, { error: "summary-only artifact: no file body to preview. Re-run the build.", summary: a.summary || "" });
        const isHtml = /\.html?$/i.test(a.name) || /<html[\s>]/i.test(a.content.slice(0, 2000));
        res.writeHead(200, { "content-type": isHtml ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; font-src data: https:",
          "x-content-type-options": "nosniff",
          "x-wais-artifact-version": String(a.version || 1),
          "x-wais-stable-path": stablePath(a), "x-wais-version-path": versionPath(a) });
        return res.end(a.content);
      }
      if (!path.startsWith("/api/")) return json(res, 404, { error: "not found" });
      // WhatsApp webhook: GET = hub challenge against
      // WHATSAPP_VERIFY_TOKEN; POST = HMAC signature (when
      // WHATSAPP_APP_SECRET set) + sender allowlist inside
      // processInbound. Signature check stays — it is not access-key auth.
      if (path === WHATSAPP_WEBHOOK_PATH && req.method === "GET") {
        const mode = url.searchParams.get("hub.mode"), token = url.searchParams.get("hub.verify_token"), challenge = url.searchParams.get("hub.challenge");
        if (!env.WHATSAPP_VERIFY_TOKEN) return json(res, 503, { error: "WhatsApp webhook not configured: WHATSAPP_VERIFY_TOKEN is not set on the server" });
        if (mode !== "subscribe" || token !== env.WHATSAPP_VERIFY_TOKEN || !challenge) return json(res, 403, { error: "webhook verification failed" });
        res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store", ...secHeaders(req) });
        return res.end(challenge);
      }
      if (path === WHATSAPP_WEBHOOK_PATH && req.method === "POST") {
        if (reqCtx.getStore()) reqCtx.getStore().ackFast = true; // json() must not await pending work
        const raw = await rawBody(req);
        // Fail closed (Helium defect): without WHATSAPP_APP_SECRET anyone
        // could spoof webhook POSTs. Explicit dev flag is the only bypass.
        const unsignedAllowed = env.WHATSAPP_ALLOW_UNSIGNED_WEBHOOK === "1" && !isProd; // refused in production
        if (!env.WHATSAPP_APP_SECRET && !unsignedAllowed)
          return json(res, 503, { error: `WhatsApp Cloud webhook not configured: WHATSAPP_APP_SECRET is not set on the server (unsigned webhooks are rejected${env.WHATSAPP_ALLOW_UNSIGNED_WEBHOOK === "1" && isProd ? "; WHATSAPP_ALLOW_UNSIGNED_WEBHOOK is refused in production" : ""}; Personal Agent poll is unaffected)` });
        const sig = verifySignature(raw, req.headers["x-hub-signature-256"], env.WHATSAPP_APP_SECRET);
        if (sig === false) return json(res, 401, { error: "invalid webhook signature" });
        let payload; try { payload = JSON.parse(raw.toString("utf8") || "{}"); } catch { return json(res, 400, { error: "webhook body must be JSON" }); }
        try { await refreshStore(); }
        catch (e) { return json(res, 503, storageUnavailableBody(e)); }
        await retryFailedNotifications(store, { env, fetchImpl }).catch(() => []);
        // Ack-fast (research P0-5): signature verified + wamid dedupe
        // claim happens at process start; if a command (run) takes >3s,
        // ack 202 so Meta does not retry/timeout. Dedupe makes any retry
        // a no-op. Background continuation is best-effort on serverless;
        // the claimed message + outbox remain the durable record.
        const work = processInbound(engine, payload, { env, fetchImpl, signatureVerified: sig,
          runNextImpl: (eng, opts) => runNext(eng, { ...opts, fetchImpl }) })
          .then(async (r) => { await store.flush().catch(() => {}); return r; });
        const raced = await Promise.race([work, new Promise((r) => setTimeout(() => r(null), 3000))]);
        if (raced === null) {
          const ctx = reqCtx.getStore();
          if (ctx?.pendingWhatsApp) ctx.pendingWhatsApp.add(work.catch(() => {}));
          return json(res, 202, { ok: true, accepted: true, note: "ack-fast: command claimed (wamid dedupe), processing continues" });
        }
        return json(res, 200, { ok: true, ...raced });
      }
      const opGroup = expensiveOp(req.method, path);
      if (opGroup) {
        const ip = clientIp(req);
        const isSubmit = path === "/api/missions";
        // Fresh submit / auto-resume must see current mission state before
        // the concurrency decision: archive stale roots first, then count
        // only genuinely live work. Old lease-expired auto-resume HTTP
        // windows filled max-4 and rejected fresh tasks on Railway.
        if (isSubmit || path === "/api/run-next") {
          try { await refreshStore(); }
          catch (e) { return json(res, 503, storageUnavailableBody(e)); }
          if (isSubmit) {
            const archived = archiveStaleRoots(store, { inFlight: engine.inFlight, beforeSubmit: true });
            if (archived.length) await store.flush?.().catch(() => {});
          }
        }
        const entryCounts = (entry) => {
          if (entry.opGroup === "planner") return false; // durable queue acceptance is cheap
          if (!entry.missionId) return true;
          const m = store.get("missions", entry.missionId);
          if (!m || m.archivedAt || ["superseded", "done", "verify", "failed"].includes(m.status)) return false;
          const root = m.rootMissionId ? store.get("missions", m.rootMissionId) : null;
          if (root?.archivedAt || root?.status === "superseded") return false;
          if (isLeaseExpired(m) || isStaleSandbox(m) || isStalePlanning(m)) return false;
          return true;
        };
        const liveCount = [...(inFlightByIp.get(ip) || [])].filter(entryCounts).length;
        // Fresh tasks are accepted queued, never concurrency-rejected.
        // Token bucket below still bounds submit spam.
        if (!isSubmit && liveCount >= MAX_CONCURRENT_EXPENSIVE)
          return json(res, 429, { error: `too many expensive operations already running from this client (max ${MAX_CONCURRENT_EXPENSIVE} concurrent) — wait for one to finish`, retryAfterSec: 5 },
            { "retry-after": "5" });
        const verdict = limiters[opGroup].take(ip);
        if (!verdict.ok)
          return json(res, 429, { error: `rate limit: ${opGroup} operations are capped at ${limiters[opGroup].capacity}/min per client — retry after ${verdict.retryAfterSec}s`, retryAfterSec: verdict.retryAfterSec },
            { "retry-after": String(verdict.retryAfterSec) });
        if (isSubmit && liveCount >= MAX_CONCURRENT_EXPENSIVE && reqCtx.getStore())
          reqCtx.getStore().submitQueueOnly = true;
        const missionId = req.headers["x-wais-mission-id"]
          || path.match(/^\/api\/missions\/([\w-]+)\/poll$/)?.[1] || null;
        const entry = { opGroup, path, missionId, startedAt: Date.now() };
        if (!inFlightByIp.has(ip)) inFlightByIp.set(ip, new Set());
        inFlightByIp.get(ip).add(entry);
        let released = false;
        const release = () => { if (!released) { released = true; const set = inFlightByIp.get(ip); set?.delete(entry); if (set && !set.size) inFlightByIp.delete(ip); } };
        res.on?.("finish", release); res.on?.("close", release);
      }
      try { await refreshStore(); } // latest Postgres document, every request
      catch (e) { return json(res, 503, storageUnavailableBody(e)); }

      if (path.startsWith("/api/factories/")) {
        const b = req.method === "POST" ? await body(req) : {};
        const r = await handleFactoryRoute(req.method, path, b,
          { engine, store, runNext, runMission, env, fetchImpl, skillsFor: skillsForFactory, collectReports, team: teamBus });
        if (r) { broadcast("factory", { path, status: r.status }); return json(res, r.status, stripLeaseTokens(r.body)); }
        return json(res, 404, { error: "unknown factory route" });
      }
      if (path === "/api/team/services" && req.method === "GET")
        return json(res, 200, { services: teamBus.teamServices(), maxDepth: teamBus.MAX_TEAM_DEPTH });
      if (path === "/api/team/status" && req.method === "GET")
        return json(res, 200, { teamStatus: teamBus.teamStatus(store) });
      if (path === "/api/team/requests" && req.method === "GET")
        return json(res, 200, { serviceRequests: teamBus.listServiceRequests(store,
          { factory: url.searchParams.get("factory"), status: url.searchParams.get("status") }) });
      if (path === "/api/team/requests" && req.method === "POST") {
        const b = await body(req);
        const { request } = teamBus.createServiceRequest(engine, b);
        broadcast("team", { requestId: request.id, status: request.status });
        if (b.execute === true) {
          const r = await teamBus.executeServiceRequest(engine, request.id, { runMission, env, fetchImpl });
          return json(res, 201, stripLeaseTokens(r));
        }
        return json(res, 201, { request });
      }
      const teamMatch = path.match(/^\/api\/team\/requests\/([\w-]+)\/(accept|complete|block|execute)$/);
      if (teamMatch && req.method === "POST") {
        const b = await body(req);
        const [, id, action] = teamMatch;
        const r = action === "accept" ? teamBus.acceptServiceRequest(engine, id)
          : action === "complete" ? teamBus.completeServiceRequest(engine, id, b)
          : action === "block" ? teamBus.blockServiceRequest(engine, id, b.reason || "")
          : await teamBus.executeServiceRequest(engine, id, { runMission, env, fetchImpl });
        broadcast("team", { requestId: id, action });
        return json(res, 200, stripLeaseTokens(r));
      }
      const timelineMatch = path.match(/^\/api\/missions\/([\w-]+)\/timeline$/);
      if (timelineMatch && req.method === "GET")
        return json(res, 200, teamBus.missionTimeline(store, timelineMatch[1]));
      if (path === "/api/catalogue" && req.method === "GET") {
        // Static catalogue split out of /api/state (hardening 2): skills
        // are the bulk of the poll payload and change only on deploy.
        // Static per deploy, cacheable 1h.
        return json(res, 200, {
          skills: skillsData.skills.map((s) => ({ ...s, starter: isStarter(s) })),
          mines: skillsData.mines, factories: FACTORIES, lanes: LANES,
          models: catalogueForClient(env),
        }, { "cache-control": "public, max-age=3600" });
      }
      if (path === "/api/state" && req.method === "GET") {
        const light = url.searchParams.get("light") === "1"; // poll payload: no skills/mines (UI merges /api/catalogue)
        const retried = await retryFailedNotifications(store, { env, fetchImpl }).catch(() => []); // BF-18: state poll also drives due retries
        if (retried.length) await store.flush().catch(() => {}); // persist send status or next poll re-sends
        // Light poll (UI every 2-60s): only fields the clean front reads
        // (missions/artifacts/projects/clients/approvals/settings/whatsapp/
        // server/factories). Quota/models/lanes/runLog/team-bus/skillStates
        // were rebuilt + shipped every poll and never read — mobile data
        // and server CPU waste. Full /api/state keeps everything (compat).
        const skillStates = light ? undefined : Object.fromEntries(store.all("skillStates").map((s) => [`${s.factory}:${s.skillName}`, s.state]));
        const stripNotes = (m) => ({ ...publicMission(m), voiceNotes: (m.voiceNotes || []).map(({ dataUrl, ...n }) => ({ ...n, hasAudio: Boolean(dataUrl) })),
          recoveryEligible: recoveryEligible(m),
          workerRepairEligible: workerRepairEligible(m), workerRepairCount: m.workerRepairCount || 0, workerRepairCap: WORKER_REPAIR_CAP,
          workerBlocker: classifyWorkerBlocker(store, m, env),
          nextRetryAt: m.nextRetryAt || null, providerRetryCount: m.providerRetryCount || 0,
          providerRetryCap: PROVIDER_RETRY_CAP,
          // Light poll drops per-mission effectiveModel: the clean front
          // never reads it, yet it shipped a model descriptor (~15 fields)
          // for each of up to 200 missions every 2s. Full state keeps it.
          ...(light ? {} : { effectiveModel: resolveModel(store, { factory: m.factory, mission: m }, env) }) });
        const modelUse = {};
        if (!light) for (const q of store.all("quotaLedger", (x) => x.day === today() && x.status !== "released" && x.modelId)) modelUse[q.modelId] = (modelUse[q.modelId] || 0) + 1;
        return json(res, 200, {
          factories: FACTORIES, ...(light ? {} : { lanes: LANES, quota: engine.quotaMeters() }),
          approvals: store.all("approvals"),
          server: { serverless: isServerless(env), storage: storageStatus().storage, storageDriver: store.driver || null, storeEphemeral: storeEphemeral(),
            storageReady: storageStatus().ready, storageDegraded: storageStatus().degraded,
            ...(storageStatus().degraded ? { storageDegradedReason: storageStatus().error, storageDegradedKind: storageStatus().degradedKind || null, storageNextProbeAt: storageStatus().nextProbeAt } : {}),
            skillRegistry: registryStatus() },
          ...(light ? {} : { models: catalogueForClient(env).map((m) => ({ ...m, usedToday: modelUse[m.id] || 0 })),
            effectiveModels: Object.fromEntries(FACTORIES.map((f) => [f.slug, resolveModel(store, { factory: f.slug }, env)])) }),
          // Latest 200 missions only (board shows newest 20/column anyway);
          // missionsTotal lets the UI say so honestly.
          // Newest 200 PLUS every active mission, however old: an active
          // Code mission pushed out of the newest-200 window vanished
          // from the board (history loss / poll "mission not found").
          missions: (() => { const all = store.all("missions");
            const keep = new Set(all.slice(-200).map((m) => m.id));
            return all.filter((m) => keep.has(m.id) || ["queued", "running", "blocked", "verify"].includes(m.status)).map(stripNotes); })(),
          missionsTotal: store.all("missions").length,
          clients: store.all("clients"), projects: store.all("projects"),
          ...(light ? {} : { changeRequests: store.all("changeRequests"),
            skills: skillsData.skills.map((s) => ({ ...s, starter: isStarter(s) })), mines: skillsData.mines, skillStates }),
          settings: { globalModelId: store.data.settings.globalModelId || null, factoryModels: store.data.settings.factoryModels || {},
            voice: resolveVoiceSettings(store, null),
            factoryVoice: Object.fromEntries(FACTORIES.map((f) => [f.slug, resolveVoiceSettings(store, f.slug)])),
            globalKeyHint: store.data.settings.globalKeyHint, keyConfigured: Boolean(resolveApiKey(store, env).key), keySource: resolveApiKey(store, env).source, perFactoryKeysActive: false,
            agentKeys: maskedAgentKeys(), agentKeysNote: AGENT_KEYS_NOTE,
            mock: effectiveMock(), githubConfigured: githubConfigured(env) },
          whatsapp: whatsappPanelState(store, env),
          ...(light ? {} : { teamStatus: teamBus.teamStatus(store), teamServices: teamBus.teamServices(),
            serviceRequests: teamBus.listServiceRequests(store).slice(-100), runLog: store.all("runLog").slice(-100) }),
          artifacts: store.all("artifacts").slice(-100).map(publicArtifact),
        });
      }
      if (path === "/api/events") { // SSE live log, replay from run_log offset
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", ...secHeaders(req) });
        const offset = Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0));
        const entries = store.all("runLog").slice(offset);
        for (const e of entries) res.write(`event: log\ndata: ${JSON.stringify(e)}\n\n`);
        if (isServerless(env)) {
          // Serverless functions must not hang open: replay, tell the client
          // the next offset, close. UI polls /api/state as the live fallback.
          res.write(`event: done\ndata: ${JSON.stringify({ mode: "replay", nextOffset: offset + entries.length })}\n\n`);
          return res.end();
        }
        sseClients.add(res); req.on("close", () => sseClients.delete(res)); return;
      }
      if (path === "/api/artifacts" && req.method === "GET")
        return json(res, 200, { artifacts: store.all("artifacts").map(publicArtifact) });
      if (path === "/api/artifacts" && req.method === "POST") {
        const b = await body(req);
        if (typeof b.name !== "string" || !b.name.trim()) return json(res, 400, { error: "artifact name is required" });
        if (b.content != null && typeof b.content !== "string") return json(res, 400, { error: "artifact content must be text" });
        if (typeof b.content === "string" && b.content.length > ARTIFACT_CONTENT_CAP)
          return json(res, 400, { error: `artifact content too long (max ${ARTIFACT_CONTENT_CAP} characters) — refusing to silently truncate the file` });
        if (b.name.trim().length > 200) return json(res, 400, { error: "artifact name too long (max 200 characters)" });
        if (b.projectId != null && (typeof b.projectId !== "string" || !store.get("projects", b.projectId)))
          return json(res, 400, { error: "projectId not found" });
        if (b.missionId != null && (typeof b.missionId !== "string" || !store.get("missions", b.missionId)))
          return json(res, 400, { error: "missionId not found" });
        const a = registerArtifact(store, { name: b.name, content: b.content || "",
          missionId: typeof b.missionId === "string" ? b.missionId : null,
          projectId: typeof b.projectId === "string" ? b.projectId : null,
          factory: typeof b.factory === "string" ? b.factory : null, producer: "manual", status: "verify" });
        return json(res, 201, { artifact: publicArtifact(a) });
      }
      const artMatch = path.match(/^\/api\/artifacts\/([\w-]+)(\/(download|versions|bundle|deploy|rollback|deployments|regenerate))?$/);
      if (artMatch && (req.method === "GET" || req.method === "POST")) {
        const a = store.get("artifacts", artMatch[1]);
        if (!a) return json(res, 404, { error: "artifact not found" });
        const sub = artMatch[3] || null;
        if (sub === "regenerate" && req.method === "POST") {
          const b = await body(req);
          if (hasBody(a)) return json(res, 409, { error: "artifact already has a real file body — nothing to regenerate" });
          // Idempotent regenerate: same UI key replays; even without a key,
          // an already-active regen mission for this artifact is returned
          // instead of creating a duplicate build.
          const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey, scope: `regenerate:${a.id}`, payload: {} });
          if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
          const activeRegen = store.all("missions", (m) => String(m.idempotencyKey || "").startsWith(`regen:${a.id}:`)
            && ["queued", "running", "verify"].includes(m.status))[0];
          if (activeRegen) {
            const out = { mission: publicMission(activeRegen), artifact: publicArtifact(a), deduplicated: true };
            completeIdempotency(store, idem.record, out);
            return json(res, 200, out);
          }
          const src = a.missionId ? store.get("missions", a.missionId) : null;
          const objective = src?.objective || `Rebuild ${a.name} as a complete working file`;
          const r = engine.createMission({ factory: "code",
            title: `Regenerate ${a.name}: ${objective}`.slice(0, 200),
            objective: `Build the complete working artifact again: ${objective}`,
            context: `Previous artifact ${a.name} v${a.version || 1} is summary-only (no file body stored; summary: ${(a.summary || a.content || "").slice(0, 1000)}). Deliver artifacts:[{name:${JSON.stringify(a.name)},content:"FULL file body",summary:"one line"}]. A summary claiming bytes is a failure.`,
            idempotencyKey: `regen:${a.id}:${String(b.idempotencyKey || req.headers["idempotency-key"] || Date.now()).slice(0, 80)}` });
          store.log("artifact.regenerate", { artifactId: a.id, missionId: r.mission.id });
          const out = { mission: publicMission(r.mission), artifact: publicArtifact(a), deduplicated: r.deduplicated };
          completeIdempotency(store, idem.record, out);
          return json(res, r.deduplicated ? 200 : 201, out);
        }
        if (sub === "versions" && req.method === "GET")
          return json(res, 200, { versions: artifactVersions(store, a) });
        if (sub === "deployments" && req.method === "GET")
          return json(res, 200, { deployments: deploymentsOf(store, a.id) });
        if (sub === "bundle" && req.method === "GET") {
          const bundle = exportBundle(store, { missionId: a.missionId, projectId: a.projectId, artifactId: a.id });
          if (!bundle.files.some((f) => !["README.md", "WAIS-EXPORT.md"].includes(f.name)))
            return json(res, 409, { error: "nothing to export: every artifact here is summary-only (no file body).", warnings: bundle.warnings });
          res.writeHead(200, { "content-type": "application/zip",
            "content-disposition": `attachment; filename="wais-export-${a.id.slice(0, 8)}.zip"`,
            "content-length": bundle.bytes, "cache-control": "no-store", ...secHeaders(req) });
          return res.end(bundle.zip);
        }
        if ((sub === "deploy" || sub === "rollback") && req.method === "POST") {
          const b = await body(req);
          // Idempotent deploy: double-tap / retry with the same UI key
          // replays the recorded deployment, never deploys twice.
          const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey,
            scope: `${sub}:${a.id}`, payload: { approved: b.approved === true } });
          if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
          let github = null, owner = null;
          if (githubConfigured(env)) {
            github = createGitHubClient({ env, fetchImpl });
            try { owner = (await github.getAuthenticatedUser()).login; }
            catch (e) { return json(res, 502, { error: redactGithubError(e, env) }); }
          }
          try {
            const rec = sub === "deploy"
              ? await deployArtifact(store, a, { approved: b.approved === true, github, owner })
              : await rollbackDeploy(store, a, { approved: b.approved === true, github, owner });
            broadcast("deploy", { artifactId: a.id, status: rec.status, liveUrl: rec.liveUrl });
            const out = { deployment: rec };
            completeIdempotency(store, idem.record, out);
            return json(res, 200, out);
          } catch (e) { failIdempotency(store, idem.record, e); return json(res, httpStatusForError(e), { error: redactGithubError(e, env), ...(e.code ? { code: e.code } : {}) }); }
        }
        if (req.method !== "GET") return json(res, 404, { error: "not found" });
        if (sub === "download") {
          if (!hasBody(a)) return json(res, 409, { error: "summary-only artifact: no file body stored, download would be a stub. Re-run the build.", summary: a.summary || "" });
          const filename = exportFilename(a); // exact name, e.g. index.html
          res.writeHead(200, { "content-type": /\.html?$/i.test(filename) ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
            "content-disposition": `attachment; filename="${filename}"`,
            "content-length": Buffer.byteLength(a.content),
            "cache-control": "no-store", "x-artifact-sha256": a.sha256, ...secHeaders(req) });
          return res.end(a.content);
        }
        return json(res, 200, { artifact: { ...publicArtifact(a), content: hasBody(a) ? a.content : "",
          size: formatBytes(a.bytes ?? Buffer.byteLength(a.content || "")),
          previewPath: hasBody(a) ? `/preview/${a.id}` : null,
          stablePath: stablePath(a), versionPath: hasBody(a) ? versionPath(a) : null,
          versions: artifactVersions(store, a), deployments: deploymentsOf(store, a.id) } });
      }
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
        // Hydrogen planner (2026-12-28): EVERY user task (no projectId,
        // plan !== false) is planned BEFORE its mission is created.
        // Project/pipeline missions and explicit plan:false keep the old
        // direct path. Deduplicated tasks return the existing mission +
        // its plan with NO new planner call.
        if (b.plan === false || b.projectId) {
          const r = engine.createMission(b);
          broadcast("mission", r.mission);
          return json(res, r.deduplicated ? 200 : 201, r);
        }
        // Validate BEFORE spending a planner call (createMission re-checks).
        const requestedFactory = b.factory || "main-office";
        if (!factoryBySlug(requestedFactory)) return json(res, 400, { error: `unknown factory: ${redactSecrets(String(b.factory ?? ""))}` });
        if (typeof b.title !== "string" || !b.title.trim()) return json(res, 400, { error: "title is required" });
        if (typeof b.objective !== "string" || !b.objective.trim()) return json(res, 400, { error: "objective is required" });
        if (b.title.trim().length > 200) return json(res, 400, { error: "title too long (max 200 characters)" });
        if (b.objective.trim().length > 4000) return json(res, 400, { error: "objective too long (max 4000 characters)" });
        if (b.context != null && typeof b.context !== "string") return json(res, 400, { error: "context must be text" });
        if (typeof b.context === "string" && b.context.length > 20000) return json(res, 400, { error: "context too long (max 20000 characters)" });
        if (b.kind != null && !["task", "change-request", "regression", "team-service"].includes(b.kind))
          return json(res, 400, { error: `unknown mission kind: ${b.kind}` });
        if (b.idempotencyKey != null && (typeof b.idempotencyKey !== "string" || b.idempotencyKey.length > 200))
          return json(res, 400, { error: "bad idempotencyKey" });
        validateModelChoice(b.modelId ?? null); // allowlist, before any spend
        // Dedupe key is anchored to the REQUESTED factory (the mission's
        // factory becomes the plan's lead owner), so a resubmission finds
        // the existing mission before any planner call is made.
        const dedupeKey = b.idempotencyKey ||
          `${requestedFactory}:${b.title.trim().toLowerCase()}:${b.objective.trim().toLowerCase()}:${b.clientId || "personal"}`;
        const dupCands = store.all("missions", (m) => m.idempotencyKey === dedupeKey);
        const dup = dupCands.find((m) => ["queued", "running", "verify"].includes(m.status)) || dupCands[dupCands.length - 1];
        if (dup && (b.idempotencyKey || ["queued", "running", "verify"].includes(dup.status))) {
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
        const created = engine.createMission({ ...b, factory: requestedFactory,
          context: b.context || "", idempotencyKey: dedupeKey });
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
        // Railway/long-lived: ack the durable card immediately and let the
        // server supervisor plan+run. Holding POST through planning caused
        // the false 65s "submission failed" card while work continued.
        const asyncSubmit = reqCtx.getStore()?.submitQueueOnly
          || (!isServerless(env) && (env.BEAST_ASYNC_SUBMIT === "1"
          || env.RAILWAY_ENVIRONMENT || env.RAILWAY_PROJECT_ID || env.NODE_ENV === "production"));
        if (asyncSubmit) {
          supervisorTick().catch((e) => console.error("supervisor tick failed:", redactSecrets(e.message)));
          return json(res, 202, { mission: publicMission(mission), deduplicated: false, plan: null,
            accepted: true, detail: reqCtx.getStore()?.submitQueueOnly ? "Task accepted and queued — live work is at capacity, stale work was archived, and the supervisor will plan/run this without a Retry tap." : "Task saved. Server supervisor is planning and running it; no open tab or Retry tap is needed." });
        }
        const planned = await planMission(mission, { requestedFactory, objective: b.objective, context: b.context || "" });
        if (planned.storageWait) return json(res, 202, { mission: publicMission(planned.mission), deduplicated: false, accepted: true, reason: "storage_wait", plan: null,
          detail: "Task saved in fallback storage. Postgres is temporarily unavailable, so Hydrogen planning pauses before quota spend and resumes automatically." });
        return json(res, 201, { mission: publicMission(planned.mission), deduplicated: false, plan: planned.plan });
      }
      if (path === "/api/run-next" && req.method === "POST") {
        const b = await body(req);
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
            existing = planned.mission;
          }
          // Gemini 503/provider block: auto-recovery requeue (bounded
          // ladder + backoff in the engine), no manual recovery tap.
          if (existing && ["blocked", "failed"].includes(existing.status)
              && !(existing.plan?.steps?.length >= 3 && !existing.projectId)
              && recoveryEligible(existing)) {
            existing = engine.requeueMission(existing.id, {});
          }
          const orchResumable = existing?.plan?.steps?.length >= 3 && !existing.projectId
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
          if (stale) await planMission(stale, { requestedFactory: stale.factory, objective: stale.objective, context: stale.context || "" });
        }
        const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey, scope: "run-next", payload: b });
        if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
        // Internal orchestration (2026-12-30): a planned user task runs as
        // supervisor-dispatched step missions (parallel waves, handoffs,
        // QA/Security cross-checks), resumable across windows. Project
        // pipeline missions keep their own pipeline path.
        try {
        const orchTarget = typeof b.missionId === "string" && b.missionId ? store.get("missions", b.missionId) : null;
        if (orchTarget && !orchTarget.projectId && orchTarget.plan?.steps?.length >= 3
          && orchTarget.orchestration?.state !== "done"
          && ["queued", "running", "blocked"].includes(orchTarget.status)) {
          const r = await runOrchestration(engine, orchTarget.id, { runMission, env, fetchImpl });
          broadcast("run", { ok: r.ok, reason: r.reason || null, missionId: orchTarget.id });
          const out = { ok: r.ok, reason: r.reason || null, detail: r.detail || null,
            state: r.state || null, done: r.done ?? null, total: r.total ?? null,
            mission: publicMission(r.mission || store.get("missions", orchTarget.id)),
            evidence: publicEvidence(r.evidence), orchestration: orchestrationView(store.get("missions", orchTarget.id), store) };
          completeIdempotency(store, idem.record, out);
          return json(res, 200, out);
        }
        // missionId = run THAT queued mission (409 if not queued, via runNext).
        const r = await runNext(engine, { factory: b.factory || null,
          projectId: typeof b.projectId === "string" ? b.projectId : null,
          missionId: typeof b.missionId === "string" && b.missionId ? b.missionId : null, env, fetchImpl });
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
      const orchApproveMatch = path.match(/^\/api\/missions\/([\w-]+)\/orchestration\/approve$/);
      if (orchApproveMatch && req.method === "POST") {
        const b = await body(req);
        if (!Number.isInteger(b.step)) return json(res, 400, { error: "step must be an integer" });
        if (!["approve","reject"].includes(b.decision)) return json(res, 400, { error: "decision must be approve or reject" });
        const r = approveOrchestrationStep(engine, orchApproveMatch[1], b.step, b.decision);
        if (!r.ok) return json(res, 404, { error: r.detail });
        await store.flush?.().catch(()=>{});
        broadcast("mission", store.get("missions", orchApproveMatch[1]));
        return json(res, 200, { ...r, mission: publicMission(store.get("missions", orchApproveMatch[1])),
          orchestration: orchestrationView(store.get("missions", orchApproveMatch[1]), store) });
      }
      const verifyMatch = path.match(/^\/api\/missions\/([\w-]+)\/verify$/);
      if (verifyMatch && req.method === "POST") {
        const b = await body(req);
        // pass must be a real boolean — missing/non-boolean is a 400, never a
        // silent reject into the repair queue; mission stays unchanged.
        if (typeof b.pass !== "boolean")
          return json(res, 400, { error: "pass must be a boolean: true to verify & close, false to send back for repair" });
        if (b.notes != null && typeof b.notes !== "string")
          return json(res, 400, { error: "notes must be a string when provided" });
        return json(res, 200, { mission: publicMission(engine.verifyMission(verifyMatch[1], { pass: b.pass, notes: (b.notes || "").slice(0, 500) })) });
      }
      const requeueMatch = path.match(/^\/api\/missions\/([\w-]+)\/requeue$/);
      if (requeueMatch && req.method === "POST") {
        const b = await body(req);
        const target = store.get("missions", requeueMatch[1]);
        if (b.workerRepair) {
          const cls = target ? classifyWorkerBlocker(store, target, env) : null;
          if (cls?.kind === "human-decision") return json(res, 409, { error: `Decision needed: ${cls.decision} — use the ${cls.control}`, decision: cls.decision, control: cls.control });
        }
        return json(res, 200, { mission: publicMission(engine.requeueMission(requeueMatch[1], { modelId: b.modelId ?? null,
          workerRepair: Boolean(b.workerRepair), repairContext: b.workerRepair && target ? workerRepairContext(store, target, env) : "" })) });
      }
      const pollMatch = path.match(/^\/api\/missions\/([\w-]+)\/poll$/);
      if (pollMatch && req.method === "POST") {
        await body(req);
        // Sandbox-disabled reasons (audit 2026-12-28): say exactly why
        // polling is unavailable instead of a bare conflict.
        const target = store.get("missions", pollMatch[1]);
        if (!target) return json(res, 404, { ok: false, reason: "mission_not_found", code: "mission_not_found", error: "mission not found", detail: "Mission not found — it may have been removed. Nothing was polled." });
        if (!target.antigravity?.interactionId) {
          const detail = "Sandbox polling unavailable: mission has no Antigravity interaction to poll — it has not started in the sandbox yet, or it ran on a text model instead. Nothing was polled and no quota was spent.";
          return json(res, 409, { ok: false, reason: "sandbox_not_started", code: "sandbox_not_started", error: detail, detail, mission: publicMission(target) });
        }
        if (target.status !== "running") {
          const detail = `Sandbox polling unavailable: mission is ${target.status}, not running — nothing to poll. No quota was spent.`;
          return json(res, 409, { ok: false, reason: "mission_not_running", code: "mission_not_running", error: detail, detail, mission: publicMission(target) });
        }
        // Resume polling an existing Antigravity interaction. Polling is
        // NOT a model request: quota/requestCount do not move.
        const r = await pollAntigravityMission(engine, pollMatch[1], { env, fetchImpl });
        broadcast("run", { ok: r.ok, reason: r.reason || null, missionId: pollMatch[1] });
        return json(res, 200, { ok: r.ok, reason: r.reason || null, detail: r.detail || null, mission: publicMission(r.mission || store.get("missions", pollMatch[1])), evidence: r.evidence || null });
      }
      const filesMatch = path.match(/^\/api\/missions\/([\w-]+)\/files$/);
      if (filesMatch && req.method === "GET") {
        const m = store.get("missions", filesMatch[1]);
        if (!m) return json(res, 404, { ok: false, reason: "mission_not_found", code: "mission_not_found", error: "mission not found", detail: "Mission not found — no sandbox files to download." });
        if (!m.antigravity?.environmentId) {
          const detail = "Sandbox files unavailable: mission has no Antigravity sandbox environment — no sandbox was created for this task yet (it has not run in the sandbox, or it ran on a text model), so there are no files to download.";
          return json(res, 400, { ok: false, reason: "sandbox_files_unavailable", code: "sandbox_files_unavailable", error: detail, detail });
        }
        const { key } = resolveApiKey(store, env);
        if (!key) return json(res, 400, { ok: false, reason: "key_not_configured", code: "key_not_configured", error: "key not configured: set GEMINI_API_KEY on the server", detail: "Sandbox files unavailable: key not configured on the server, so the sandbox cannot be reached." });
        try {
          const f = await downloadAntigravityFiles({ apiKey: key, environmentId: m.antigravity.environmentId, fetchImpl });
          res.writeHead(200, { "content-type": f.contentType, "content-disposition": `attachment; filename="beast-${m.id.slice(0, 8)}-sandbox-files.tar"`, "cache-control": "no-store", "x-beast-files-variant": f.variant || "unknown", ...secHeaders(req) });
          return res.end(f.body);
        } catch (e) {
          // Honest: all documented variants failed; error lists each status.
          return json(res, 502, { error: `sandbox files download failed (unverified live): ${redactSecrets(e.message, [key])}` });
        }
      }
      if (path === "/api/projects" && req.method === "POST") {
        const b = await body(req);
        const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey,
          scope: "create-project", payload: { clientName: b.clientName, projectName: b.projectName, intake: b.intake || null } });
        if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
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
      if (path === "/api/settings/model" && req.method === "POST") {
        const b = await body(req);
        const modelId = validateModelChoice(b.modelId ?? null); // allowlist
        if (b.scope === "factory") {
          if (!factoryBySlug(b.factory)) return json(res, 400, { error: `unknown factory: ${redactSecrets(String(b.factory ?? ""))}` });
          store.data.settings.factoryModels = { ...(store.data.settings.factoryModels || {}), [b.factory]: modelId };
        } else if (b.scope === "global") {
          store.data.settings.globalModelId = modelId;
        } else return json(res, 400, { error: "scope must be global or factory" });
        store.save(); store.log("settings.model", { scope: b.scope, factory: b.factory || null, modelId });
        return json(res, 200, { ok: true, scope: b.scope, factory: b.factory || null, modelId,
          effective: b.scope === "factory" ? resolveModel(store, { factory: b.factory }, env) : null,
          effectiveModels: Object.fromEntries(FACTORIES.map((f) => [f.slug, resolveModel(store, { factory: f.slug }, env)])) });
      }
      if (path === "/api/settings/voice" && req.method === "POST") {
        const b = await body(req);
        if (b.scope === "factory") {
          if (!factoryBySlug(b.factory)) return json(res, 400, { error: `unknown factory: ${redactSecrets(String(b.factory ?? ""))}` });
          store.data.settings.factoryVoice = { ...(store.data.settings.factoryVoice || {}),
            [b.factory]: sanitizeVoiceSettings(b.voice || {}, resolveVoiceSettings(store, b.factory)) };
        } else if (b.scope === "global") {
          store.data.settings.voice = sanitizeVoiceSettings(b.voice || {}, resolveVoiceSettings(store, null));
        } else return json(res, 400, { error: "scope must be global or factory" });
        store.save(); store.log("settings.voice", { scope: b.scope, factory: b.factory || null });
        return json(res, 200, { ok: true, voice: resolveVoiceSettings(store, b.scope === "factory" ? b.factory : null) });
      }
      if (path === "/api/voice/command" && req.method === "POST") {
        const b = await body(req);
        return json(res, 200, { command: parseVoiceCommand(typeof b.text === "string" ? b.text.slice(0, 500) : "") }); // deterministic, no model call
      }
      const noteMatch = path.match(/^\/api\/missions\/([\w-]+)\/voice-notes(?:\/([\w-]+))?$/);
      if (noteMatch && req.method === "POST" && !noteMatch[2]) {
        const b = await body(req);
        const m = store.get("missions", noteMatch[1]);
        if (!m) return json(res, 404, { error: "mission not found" });
        if ((m.voiceNotes || []).length >= 20) return json(res, 409, { error: "voice note limit reached (max 20 per mission)" });
        if (b.dataUrl && String(b.dataUrl).length > 3_000_000) return json(res, 400, { error: "voice note too large (max ~2MB audio)" });
        // Only real audio data URLs are stored — anything else (e.g. a quote
        // breakout) is rejected, never rendered back into the page.
        if (b.dataUrl && !/^data:audio\/[\w.+-]+(;codecs=[\w.+-]+)?;base64,[A-Za-z0-9+/=\s]+$/.test(String(b.dataUrl)))
          return json(res, 400, { error: "voice note audio must be a data:audio/...;base64 URL" });
        const mime = typeof b.mime === "string" && /^audio\/[\w.+-]+$/.test(b.mime) ? b.mime : "audio/webm";
        const note = { id: Math.random().toString(36).slice(2, 10), at: new Date().toISOString(),
          mime, durationSec: Math.min(3600, Math.max(0, Number(b.durationSec) || 0)) || null,
          transcript: String(b.transcript || "").slice(0, 4000), // browser recognition only; no quota spent
          dataUrl: b.dataUrl || null };
        store.update("missions", m.id, { voiceNotes: [...(m.voiceNotes || []), note] });
        store.log("mission.voiceNote", { missionId: m.id, noteId: note.id, hasAudio: Boolean(note.dataUrl), hasTranscript: Boolean(note.transcript) });
        const { dataUrl, ...pub } = note;
        return json(res, 201, { note: { ...pub, hasAudio: Boolean(dataUrl) },
          storage: store.kind === "postgres" ? "postgres: audio persists in the state document" : storeEphemeral() ? "ephemeral-serverless: audio may reset on cold start until DATABASE_URL (Postgres) is set" : "local store" });
      }
      if (noteMatch && req.method === "GET" && noteMatch[2]) {
        const m = store.get("missions", noteMatch[1]);
        const note = m?.voiceNotes?.find((n) => n.id === noteMatch[2]);
        if (!note) return json(res, 404, { error: "voice note not found" });
        return json(res, 200, { note });
      }
      if (path === "/api/settings/global-key" && req.method === "POST") {
        const b = await body(req);
        const apiKey = typeof b.apiKey === "string" ? b.apiKey.trim() : "";
        if (apiKey.length < 10 || /\s/.test(apiKey)) return json(res, 400, { error: "apiKey looks too short or contains spaces — paste the key exactly" });
        if (!env.BEAST_VAULT_SECRET) return json(res, 400, { error: "BEAST_VAULT_SECRET not set on server: set GEMINI_API_KEY in server env instead. Key was NOT stored." });
        store.data.settings.globalKeyCipher = encryptSecret(apiKey, env.BEAST_VAULT_SECRET);
        store.data.settings.globalKeyHint = "••••" + apiKey.slice(-4);
        store.save(); store.log("settings.globalKeySet", { hint: store.data.settings.globalKeyHint });
        return json(res, 200, { ok: true, hint: store.data.settings.globalKeyHint,
          note: env.GEMINI_API_KEY
            ? "Saved encrypted, BUT GEMINI_API_KEY in server env overrides it — the env key is the one being used."
            : "One global key for all factories. Per-factory keys remain inactive." });
      }
      if (path === "/api/settings/global-key/clear" && req.method === "POST") {
        await body(req);
        store.data.settings.globalKeyCipher = null; store.data.settings.globalKeyHint = null;
        store.save(); store.log("settings.globalKeyCleared", {});
        return json(res, 200, { ok: true, note: env.GEMINI_API_KEY ? "Vault key cleared. GEMINI_API_KEY in server env is still active." : "Vault key cleared. No global key configured now." });
      }
      if (path === "/api/settings/agent-key" && req.method === "POST") {
        const b = await body(req);
        if (!factoryBySlug(b.factory)) return json(res, 400, { error: `unknown factory: ${redactSecrets(String(b.factory ?? ""))}` });
        const apiKey = typeof b.apiKey === "string" ? b.apiKey.trim() : "";
        if (apiKey.length < 10 || /\s/.test(apiKey)) return json(res, 400, { error: "apiKey looks too short or contains spaces — paste the key exactly" });
        if (!env.BEAST_VAULT_SECRET) return json(res, 400, { error: "BEAST_VAULT_SECRET not set on server: per-agent key cannot be stored encrypted. Key was NOT stored." });
        // Organization-only (see AGENT_KEYS_NOTE): stored encrypted with a
        // hint, NEVER used to run that factory, never returned.
        store.data.settings.agentKeys = { ...(store.data.settings.agentKeys || {}),
          [b.factory]: { cipher: encryptSecret(apiKey, env.BEAST_VAULT_SECRET), hint: "••••" + apiKey.slice(-4) } };
        store.save(); store.log("settings.agentKeySet", { factory: b.factory, hint: store.data.settings.agentKeys[b.factory].hint });
        return json(res, 200, { ok: true, factory: b.factory, configured: true,
          hint: store.data.settings.agentKeys[b.factory].hint, note: AGENT_KEYS_NOTE });
      }
      if (path === "/api/settings/agent-key/clear" && req.method === "POST") {
        const b = await body(req);
        if (!factoryBySlug(b.factory)) return json(res, 400, { error: `unknown factory: ${redactSecrets(String(b.factory ?? ""))}` });
        if (store.data.settings.agentKeys) delete store.data.settings.agentKeys[b.factory];
        store.save(); store.log("settings.agentKeyCleared", { factory: b.factory });
        return json(res, 200, { ok: true, factory: b.factory, configured: false, hint: null, note: AGENT_KEYS_NOTE });
      }
      if (path === "/api/settings/whatsapp-agent-key" && req.method === "POST") {
        const b = await body(req);
        const apiKey = typeof b.apiKey === "string" ? b.apiKey.trim() : "";
        if (apiKey.length < 10 || /\s/.test(apiKey)) return json(res, 400, { error: "apiKey looks too short or contains spaces — paste the agent key exactly" });
        if (!env.BEAST_VAULT_SECRET) return json(res, 400, { error: "BEAST_VAULT_SECRET not set on server: set WHATSAPP_AGENT_API_KEY in server env instead. Key was NOT stored." });
        store.data.settings.whatsappAgentKeyCipher = encryptSecret(apiKey, env.BEAST_VAULT_SECRET);
        store.data.settings.whatsappAgentKeyHint = "••••" + apiKey.slice(-4);
        store.data.settings.whatsappAgentState = { ...(store.data.settings.whatsappAgentState || {}), blocked: null };
        store.save(); store.log("settings.whatsappAgentKeySet", { hint: store.data.settings.whatsappAgentKeyHint });
        return json(res, 200, { ok: true, hint: store.data.settings.whatsappAgentKeyHint,
          note: env.WHATSAPP_AGENT_API_KEY
            ? "Saved encrypted, BUT WHATSAPP_AGENT_API_KEY in server env overrides it — the env key is the one being used."
            : "Agent key saved encrypted. Poll now dabao, phir WhatsApp mein WAIS Studio ko 'status' bhejo." });
      }
      if (path === "/api/settings/whatsapp-agent-key/clear" && req.method === "POST") {
        await body(req);
        store.data.settings.whatsappAgentKeyCipher = null; store.data.settings.whatsappAgentKeyHint = null;
        store.save(); store.log("settings.whatsappAgentKeyCleared", {});
        return json(res, 200, { ok: true, note: env.WHATSAPP_AGENT_API_KEY ? "Vault agent key cleared. WHATSAPP_AGENT_API_KEY in server env is still active." : "Agent key cleared. Personal Agent front door off hai." });
      }
      if (path === "/api/whatsapp/agent/poll" && req.method === "POST") {
        const b = await body(req);
        // One long-poll cycle (<=25s). Background trigger: parent Muse
        // cron every minute; UI auto-poll chains this while page is open.
        await retryFailedNotifications(store, { env, fetchImpl }).catch(() => []);
        const r = await pollWhatsAppAgent(engine, { env, fetchImpl, timeoutSec: b.timeoutSec ?? 20,
          runNextImpl: (eng, opts) => runNext(eng, { ...opts, fetchImpl }) });
        broadcast("whatsapp-agent-poll", { ok: r.ok, reason: r.reason || null, updates: r.updates ?? null });
        return json(res, 200, r);
      }
      if (path === "/api/skills/state" && req.method === "POST") {
        const b = await body(req);
        if (!["shelf", "vetting", "adopted", "rejected"].includes(b.state)) return json(res, 400, { error: "bad state" });
        if (!factoryBySlug(b.factory)) return json(res, 400, { error: `unknown factory: ${redactSecrets(String(b.factory ?? ""))}` });
        if (!skillsData.skills.some((s) => s.factory === b.factory && s.name === b.skillName))
          return json(res, 400, { error: `unknown skill for ${b.factory}: ${b.skillName}` });
        const existing = store.all("skillStates", (s) => s.factory === b.factory && s.skillName === b.skillName)[0];
        const rec = existing ? store.update("skillStates", existing.id, { state: b.state }) : store.insert("skillStates", { factory: b.factory, skillName: b.skillName, state: b.state });
        return json(res, 200, { skillState: rec });
      }
      return json(res, 404, { error: "not found" });
    } catch (e) {
      const status = httpStatusForError(e);
      if (status >= 500) console.error(`[${reqCtx.getStore()?.requestId}]`, redactSecrets(redactDbError(e, env.DATABASE_URL)));
      return json(res, status, { error: status >= 500 && !/Postgres|storage|not configured/.test(e.message) ? "internal error" : redactSecrets(redactDbError(e, env.DATABASE_URL)), requestId: reqCtx.getStore()?.requestId, ...(e.code ? { code: e.code } : {}), ...(e.candidates ? { candidates: e.candidates } : {}), ...(e.missing ? { missing: e.missing } : {}), ...(e.nextRetryAt ? { nextRetryAt: e.nextRetryAt } : {}), ...(e.modelFallback ? { modelFallback: e.modelFallback } : {}) });
    }
  });
  const server = createServer(handler);
  return { server, handler, store, engine, supervisorTick, startSupervisor, stopSupervisor, storageStatus, kickStorageProbe };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 4173);
  const { server, startSupervisor } = createApp();
  server.listen(port, () => { startSupervisor();
    console.log(`WAIS Studio listening on :${port} (mock=${process.env.BEAST_MOCK === "1"})`); });
}
