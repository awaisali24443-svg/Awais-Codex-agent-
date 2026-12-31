// Awais Codex app factory — composition root over src/server/* route and
// helper modules (split from src/server.js, mechanical: same routes, same
// responses, same env handling). Route modules run in the original order;
// dispatch stops at the first module that claimed the response
// (responseStarted flag set by json/serveStatic/SSE, or headers sent),
// exactly where the original handler returned.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { Engine } from "../../modules/missions/backend.js";
import { notifyMissionEvent, WHATSAPP_WEBHOOK_PATH } from "../../modules/whatsapp/backend.js";
import { redactSecrets } from "../../modules/security/backend.js";
import { redactDbError } from "../../modules/storage/backend.js";
import { FACTORIES, isProductionEnv, mockAllowed } from "../config.js";
import { SKILLS_DATA } from "../../modules/skills/backend.js";
import { createHttpHelpers, csrfOriginOk, httpStatusForError, rootDir } from "./http-helpers.js";
import { createStorageHealth } from "./storage-health.js";
import { createSse } from "./sse.js";
import { createRateLimit } from "./rate-limit.js";
import { publicMission, stripLeaseTokens, publicEvidence } from "./public-shapes.js";
import { createPlanner } from "./planner.js";
import { createSupervisor } from "./supervisor.js";
import { handlePublicRoutes } from "./routes-public.js";
import { handleAuthGate } from "./auth-gate.js";
import { handlePreviewRoutes } from "./routes-preview.js";
import { handlePublishedRoutes } from "./routes-publish.js";
import { handleAppDataPublic, handleAppDataOwner } from "./routes-app-data.js";
import { handleWhatsappWebhook } from "./routes-whatsapp.js";
import { handleApiGuard } from "./routes-api-guard.js";
import { handleFactoriesTeamRoutes } from "./routes-factories-team.js";
import { handleStateRoutes } from "./routes-state.js";
import { handleArtifactRoutes } from "./routes-artifacts.js";
import { handleEditorRoutes } from "./routes-editor.js";
import { handleMissionRoutes } from "./routes-missions.js";
import { handleMissionActionRoutes } from "./routes-mission-actions.js";
import { handleProjectRoutes } from "./routes-projects.js";
import { handleSettingsRoutes } from "./routes-settings.js";

export function createApp({ store, env = process.env, fetchImpl } = {}) {
  const isProd = isProductionEnv(env);
  const effectiveMock = () => mockAllowed(env); // mock refused in production (canonical helper)
  // Step 1 login (2026-12-30, Awais order): BEAST_ACCESS_KEY gate on the
  // SERVER for every data request — state/projects read, artifact
  // download/bundle, preview/app pages, settings, push, agent poll.
  // Only the static shell (login screen), /healthz liveness, /readyz readiness, the auth
  // endpoints and the WhatsApp webhook (own HMAC signature + sender
  // allowlist, fail-closed) are reachable without a session. Production
  // with no key set fails CLOSED (503), never silently open.
  const storage = createStorageHealth({ store, env, fetchImpl });
  store = storage.store;
  const { storageStatus, kickStorageProbe } = storage;
  const http = createHttpHelpers({ store, env, isProd });
  const { reqCtx, json } = http;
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
  const { sseClients, broadcast } = createSse();
  const rate = createRateLimit({ env });
  const planner = createPlanner({ store, env, fetchImpl, engine, broadcast, publicMission, effectiveMock });
  const supervisor = createSupervisor({ store, env, fetchImpl, engine, broadcast,
    planMission: planner.planMission, planningInFlight: planner.planningInFlight,
    storageStatus, storageProbe: storage.storageProbe,
    noteStorageError: storage.noteStorageError, noteStorageOk: storage.noteStorageOk });
  const { supervisorTick, startSupervisor, stopSupervisor } = supervisor;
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
  const ctx = { store, env, fetchImpl, isProd, effectiveMock, engine, broadcast, sseClients,
    ...rate, publicMission, stripLeaseTokens, publicEvidence,
    planningInFlight: planner.planningInFlight, MAX_PLANNING_ATTEMPTS: planner.MAX_PLANNING_ATTEMPTS,
    planMission: planner.planMission, supervisorTick, AGENT_KEYS_NOTE, maskedAgentKeys,
    ...http, ...storage, skillsData: SKILLS_DATA, root: rootDir };
  const routes = [handlePublicRoutes, handlePublishedRoutes, handleAppDataPublic, handleAuthGate, handlePreviewRoutes, handleWhatsappWebhook,
    handleApiGuard, handleAppDataOwner, handleFactoriesTeamRoutes, handleStateRoutes, handleEditorRoutes, handleArtifactRoutes,
    handleMissionRoutes, handleMissionActionRoutes, handleProjectRoutes, handleSettingsRoutes];
  const handler = (req, res) => reqCtx.run({ method: req.method, req, pendingWhatsApp: new Set(), requestId: randomUUID() }, async () => {
    const url = new URL(req.url, "http://x");
    const path = url.pathname;
    // CSRF/Origin check (bug #19) before any route runs, so it also
    // covers the auth-gate login/logout POSTs. Exempt: the WhatsApp
    // webhook (Meta server-to-server, HMAC-verified, no browser Origin)
    // and public published-app record submissions (unauthenticated by
    // design, rate-limited, served from a sandboxed opaque origin whose
    // Origin is "null"; the session cookie grants nothing there).
    const csrfExempt = path === WHATSAPP_WEBHOOK_PATH
      || (req.method === "POST" && /^\/api\/app\/[a-f0-9]{16}\/records\/[a-z][a-z0-9-]{1,30}$/.test(path));
    if (path.startsWith("/api/") && !csrfExempt && !csrfOriginOk(req, env))
      return json(res, 403, { error: "cross-origin request refused", code: "csrf_origin_mismatch" });
    try {
      for (const route of routes) {
        await route(ctx, req, res, url, path);
        if (reqCtx.getStore()?.responseStarted || res.headersSent || res.writableEnded) return;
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
