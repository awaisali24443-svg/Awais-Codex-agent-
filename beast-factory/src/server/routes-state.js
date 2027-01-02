// Catalogue/state/SSE/artifacts-list routes (split from src/server.js).
//
// Bugfix3-09 (M13/M14/M21/L11):
// - Authenticated catalogue/state/artifacts/SSE are `private, no-store`:
//   the catalogue previously sent `cache-control: public, max-age=3600`
//   on an auth-gated route, letting shared caches store it.
// - GET /api/state is READ-ONLY. It used to create studio projects
//   (ensureStudioProjectsForFinishedRoots) and drive WhatsApp
//   notification retries + a store flush on every poll: concurrent
//   polls could double-send, and a cross-site GET could trigger sends
//   if the cookie rode along. Those jobs belong on the supervisor
//   tick / agent-poll cron (retryFailedNotifications is still driven
//   by the WhatsApp poll + webhook routes; the studio-project heal
//   needs adopting by the supervisor — flagged in the bugfix report).
// - List payloads are bounded (newest N + honest totals) and
//   storageStatus/resolveApiKey/missions are computed once per poll
//   instead of repeatedly. Raw collections (approvals/clients/
//   projects/runLog/...) pass through stripLeaseTokens so a secret
//   field stored on a record can never ride the poll payload.
// - SSE: GET-only, client cap, heartbeat comments, slow-client drop,
//   no-store, and replay gaps are explicit (`event: gap`) instead of
//   silently skipping entries when the runLog rotated under an offset.
import { ARTIFACT_CONTENT_CAP, publicArtifact, registerArtifact } from "../../modules/evidence/backend.js";
import { githubConfigured } from "../../modules/github/backend.js";
import { PROVIDER_RETRY_CAP, WORKER_REPAIR_CAP, recoveryEligible, workerRepairEligible } from "../../modules/missions/backend.js";
import { catalogueForClient, resolveModel } from "../../modules/models/backend.js";
import { classifyWorkerBlocker } from "../../modules/pipeline/backend.js";
import { registryStatus } from "../../modules/skill-loader/backend.js";
import { isStarter } from "../../modules/skills/backend.js";
import { today } from "../../modules/storage/backend.js";
import { resolveVoiceSettings } from "../../modules/voice/backend.js";
import { whatsappPanelState } from "../../modules/whatsapp/backend.js";
import { resolveApiKey } from "../../modules/workers/backend.js";
import { FACTORIES, LANES } from "../config.js";
import { isServerless } from "./http-helpers.js";
import * as teamBus from "../../modules/team-bus/backend.js";

const NO_STORE = { "cache-control": "private, no-store" };
const LIST_CAP = 1000; // approvals/clients/projects/changeRequests per poll
const SSE_MAX_CLIENTS = 100;
const SSE_HEARTBEAT_MS = 15_000;
const SSE_MAX_BUFFERED = 1_048_576;

const methodNotAllowed = (json, res, allow) =>
  json(res, 405, { error: "method not allowed" }, { ...NO_STORE, allow });

export async function handleStateRoutes(ctx, req, res, url, path) {
  const { store, env, effectiveMock, engine, sseClients, publicMission, stripLeaseTokens, AGENT_KEYS_NOTE, maskedAgentKeys, secHeaders, reqCtx, json, body, storageStatus, storeEphemeral, skillsData } = ctx;
  const cleanList = (rows, cap = LIST_CAP) =>
    (typeof stripLeaseTokens === "function" ? stripLeaseTokens(rows.slice(-cap)) : rows.slice(-cap));

  if (path === "/api/catalogue") {
    if (req.method !== "GET") return methodNotAllowed(json, res, "GET");
    // Static catalogue split out of /api/state (hardening 2): skills
    // are the bulk of the poll payload and change only on deploy.
    // It is auth-gated, so it is never shared-cacheable: no-store
    // (ETag revalidation in json() still saves the body transfer).
    return json(res, 200, {
      skills: skillsData.skills.map((s) => ({ ...s, starter: isStarter(s) })),
      mines: skillsData.mines, factories: FACTORIES, lanes: LANES,
      models: catalogueForClient(env),
    }, NO_STORE);
  }
  if (path === "/api/state") {
    if (req.method !== "GET") return methodNotAllowed(json, res, "GET");
    const light = url.searchParams.get("light") === "1"; // poll payload: no skills/mines (UI merges /api/catalogue)
    // READ-ONLY: no project creation, no WhatsApp sends, no flush on a
    // GET poll (see header). Mutations live on POST routes/supervisor.
    const skillStates = light ? undefined : Object.fromEntries(store.all("skillStates").map((s) => [`${s.factory}:${s.skillName}`, s.state]));
    const decorate = (m) => ({ ...publicMission(m), // voice-note audio already stripped by publicMission (hasAudio kept)
      recoveryEligible: recoveryEligible(m),
      workerRepairEligible: workerRepairEligible(m), workerRepairCount: m.workerRepairCount || 0, workerRepairCap: WORKER_REPAIR_CAP,
      workerBlocker: classifyWorkerBlocker(store, m, env),
      // F6: VERIFY has one clear completion path, stated on the card
      // data itself — owner verify closes root missions; accepted
      // orchestration children are supervisor-verified (never stuck).
      ...(m.status === "verify" ? { verifyAction: {
        label: "✓ Verify & close", endpoint: `/api/missions/${m.id}/verify`,
        detail: m.parentMissionId
          ? "Step child awaiting supervisor acceptance — rerun/resume the root orchestration; it closes automatically when the step is accepted."
          : "Owner verify: check the deliverable + QA evidence, then Verify & close to move this to DONE. Reject sends it back for one repair round." } } : {}),
      nextRetryAt: m.nextRetryAt || null, providerRetryCount: m.providerRetryCount || 0,
      providerRetryCap: PROVIDER_RETRY_CAP,
      // Light poll drops per-mission effectiveModel: the clean front
      // never reads it, yet it shipped a model descriptor (~15 fields)
      // for each of up to 200 missions every 2s. Full state keeps it.
      ...(light ? {} : { effectiveModel: resolveModel(store, { factory: m.factory, mission: m }, env) }) });
    const modelUse = {};
    if (!light) for (const q of store.all("quotaLedger", (x) => x.day === today() && x.status !== "released" && x.modelId)) modelUse[q.modelId] = (modelUse[q.modelId] || 0) + 1;
    // Computed once per poll (was: storageStatus() x5, resolveApiKey x2,
    // store.all("missions") x2 on every 2s poll).
    const st = storageStatus();
    const apiKey = resolveApiKey(store, env);
    const allMissions = store.all("missions");
    const approvals = store.all("approvals");
    const clients = store.all("clients");
    const projects = store.all("projects");
    const changeRequests = light ? [] : store.all("changeRequests");
    return json(res, 200, {
      factories: FACTORIES, ...(light ? {} : { lanes: LANES, quota: engine.quotaMeters() }),
      approvals: cleanList(approvals), approvalsTotal: approvals.length,
      server: { serverless: isServerless(env), storage: st.storage, storageDriver: store.driver || null, storeEphemeral: storeEphemeral(),
        storageReady: st.ready, storageDegraded: st.degraded,
        ...(st.degraded ? { storageDegradedReason: st.error, storageDegradedKind: st.degradedKind || null, storageNextProbeAt: st.nextProbeAt } : {}),
        skillRegistry: registryStatus() },
      ...(light ? {} : { models: catalogueForClient(env).map((m) => ({ ...m, usedToday: modelUse[m.id] || 0 })),
        effectiveModels: Object.fromEntries(FACTORIES.map((f) => [f.slug, resolveModel(store, { factory: f.slug }, env)])) }),
      // Latest 200 missions only (board shows newest 20/column anyway);
      // missionsTotal lets the UI say so honestly.
      // Newest 200 PLUS every active mission, however old: an active
      // Code mission pushed out of the newest-200 window vanished
      // from the board (history loss / poll "mission not found").
      missions: (() => {
        const keep = new Set(allMissions.slice(-200).map((m) => m.id));
        return allMissions.filter((m) => keep.has(m.id) || ["queued", "running", "blocked", "verify"].includes(m.status)).map(decorate); })(),
      missionsTotal: allMissions.length,
      clients: cleanList(clients), clientsTotal: clients.length,
      projects: cleanList(projects), projectsTotal: projects.length,
      ...(light ? {} : { changeRequests: cleanList(changeRequests), changeRequestsTotal: changeRequests.length,
        skills: skillsData.skills.map((s) => ({ ...s, starter: isStarter(s) })), mines: skillsData.mines, skillStates }),
      settings: { globalModelId: store.data.settings.globalModelId || null, factoryModels: store.data.settings.factoryModels || {},
        voice: resolveVoiceSettings(store, null),
        factoryVoice: Object.fromEntries(FACTORIES.map((f) => [f.slug, resolveVoiceSettings(store, f.slug)])),
        globalKeyHint: store.data.settings.globalKeyHint, keyConfigured: Boolean(apiKey.key), keySource: apiKey.source, perFactoryKeysActive: false,
        agentKeys: maskedAgentKeys(), agentKeysNote: AGENT_KEYS_NOTE,
        mock: effectiveMock(), githubConfigured: githubConfigured(env) },
      whatsapp: whatsappPanelState(store, env),
      ...(light ? {} : { teamStatus: typeof stripLeaseTokens === "function" ? stripLeaseTokens(teamBus.teamStatus(store)) : teamBus.teamStatus(store),
        teamServices: teamBus.teamServices(),
        serviceRequests: cleanList(teamBus.listServiceRequests(store), 100),
        runLog: cleanList(store.all("runLog"), 100) }),
      // Newest 100 PLUS every artifact a returned mission references
      // (own/child missionId or evidence.artifactRefs): slice(-100)
      // alone hid a visible Replaced card's file ("artifact not
      // found" on Preview) once >100 newer artifacts existed.
      artifacts: (() => {
        const all = store.all("artifacts");
        const keep = new Set(all.slice(-100).map((a) => a.id));
        const newest = new Set(allMissions.slice(-200).map((x) => x.id));
        const returned = allMissions.filter((m) => newest.has(m.id)
          || ["queued", "running", "blocked", "verify"].includes(m.status));
        const missionIds = new Set(returned.map((m) => m.id));
        const refIds = new Set(returned.flatMap((m) => (m.evidence?.artifactRefs || []).map((r) => r?.id).filter(Boolean)));
        return all.filter((a) => keep.has(a.id) || missionIds.has(a.missionId) || refIds.has(a.id)).map(publicArtifact);
      })(),
    }, NO_STORE);
  }
  if (path === "/api/events") { // SSE live log, replay from run_log offset/cursor
    if (req.method !== "GET") return methodNotAllowed(json, res, "GET");
    if (!isServerless(env) && sseClients.size >= SSE_MAX_CLIENTS)
      return json(res, 503, { error: "too many live-event clients — retry shortly", code: "sse_client_cap" },
        { ...NO_STORE, "retry-after": "5" });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "private, no-store",
      connection: "keep-alive", "x-accel-buffering": "no", ...secHeaders(req) });
    // Replay cursor: ?afterId=<runLog entry id> is rotation-proof;
    // legacy ?offset=N still works but an offset past the (trimmed)
    // log means rotation/reset — say so with a gap frame and resync
    // from the start instead of silently skipping/replaying wrongly.
    const log = store.all("runLog");
    const afterId = url.searchParams.get("afterId") || url.searchParams.get("after") || null;
    let start = 0, gap = false;
    if (afterId) {
      const idx = log.findIndex((e) => e && e.id === afterId);
      if (idx >= 0) start = idx + 1; else gap = true;
    } else {
      const raw = url.searchParams.get("offset");
      const offset = raw == null ? 0 : Math.floor(Number(raw));
      if (!Number.isFinite(offset) || offset < 0 || offset > log.length) gap = true;
      else start = offset;
    }
    const entries = log.slice(start);
    const safeEntries = typeof stripLeaseTokens === "function" ? stripLeaseTokens(entries) : entries;
    if (gap)
      res.write(`event: gap\ndata: ${JSON.stringify({ reason: "replay-gap", complete: false, resyncFrom: start, total: log.length })}\n\n`);
    for (const e of safeEntries) res.write(`event: log\ndata: ${JSON.stringify(e)}\n\n`);
    const nextOffset = start + entries.length;
    const nextCursor = entries.length ? (entries[entries.length - 1]?.id ?? null)
      : (start > 0 ? (log[start - 1]?.id ?? null) : null);
    if (isServerless(env)) {
      // Serverless functions must not hang open: replay, tell the client
      // the next offset, close. UI polls /api/state as the live fallback.
      res.write(`event: done\ndata: ${JSON.stringify({ mode: "replay", nextOffset, nextCursor, gap, complete: !gap })}\n\n`);
      return res.end();
    }
    sseClients.add(res);
    // Heartbeat comments keep idle connections alive through proxies;
    // a client whose socket buffer grows past the cap is dropped (it
    // can reconnect + replay) instead of buffering unboundedly.
    const heartbeat = setInterval(() => {
      try {
        if (res.writableEnded || res.destroyed || Number(res.writableLength) > SSE_MAX_BUFFERED) {
          clearInterval(heartbeat); sseClients.delete(res);
          if (!res.writableEnded && !res.destroyed) res.destroy?.();
          return;
        }
        res.write(": heartbeat\n\n");
      } catch { clearInterval(heartbeat); sseClients.delete(res); }
    }, SSE_HEARTBEAT_MS);
    heartbeat.unref?.();
    const cleanup = () => { clearInterval(heartbeat); sseClients.delete(res); };
    req.on("close", cleanup);
    res.on?.("close", cleanup);
    res.on?.("error", cleanup);
    if (reqCtx.getStore()) reqCtx.getStore().responseStarted = true; // SSE stays open: dispatch must stop here
    return;
  }
  if (path === "/api/artifacts") {
    if (req.method === "GET") {
      // Bounded list (was: every artifact, unbounded): newest N,
      // ?limit= clamped, honest total. Bodies never included
      // (publicArtifact); preview/download fetch by id.
      const rawLimit = Math.floor(Number(url.searchParams.get("limit")));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 500;
      const all = store.all("artifacts");
      return json(res, 200, { artifacts: all.slice(-limit).map(publicArtifact), artifactsTotal: all.length }, NO_STORE);
    }
    if (req.method !== "POST") return methodNotAllowed(json, res, "GET, POST");
    const b = await body(req);
    if (typeof b.name !== "string" || !b.name.trim()) return json(res, 400, { error: "artifact name is required" }, NO_STORE);
    if (b.content != null && typeof b.content !== "string") return json(res, 400, { error: "artifact content must be text" }, NO_STORE);
    if (typeof b.content === "string" && b.content.length > ARTIFACT_CONTENT_CAP)
      return json(res, 400, { error: `artifact content too long (max ${ARTIFACT_CONTENT_CAP} characters) — refusing to silently truncate the file` }, NO_STORE);
    if (b.name.trim().length > 200) return json(res, 400, { error: "artifact name too long (max 200 characters)" }, NO_STORE);
    if (b.projectId != null && (typeof b.projectId !== "string" || !store.get("projects", b.projectId)))
      return json(res, 400, { error: "projectId not found" }, NO_STORE);
    if (b.missionId != null && (typeof b.missionId !== "string" || !store.get("missions", b.missionId)))
      return json(res, 400, { error: "missionId not found" }, NO_STORE);
    if (b.factory != null && (typeof b.factory !== "string" || !FACTORIES.some((f) => f.slug === b.factory)))
      return json(res, 400, { error: "unknown factory" }, NO_STORE);
    const a = registerArtifact(store, { name: b.name.trim(), content: b.content || "",
      missionId: typeof b.missionId === "string" ? b.missionId : null,
      projectId: typeof b.projectId === "string" ? b.projectId : null,
      factory: typeof b.factory === "string" ? b.factory : null, producer: "manual", status: "verify" });
    return json(res, 201, { artifact: publicArtifact(a) }, NO_STORE);
  }
}
