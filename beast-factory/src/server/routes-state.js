// Catalogue/state/SSE/artifacts-list routes (split from src/server.js).
import { ARTIFACT_CONTENT_CAP, publicArtifact, registerArtifact } from "../../modules/evidence/backend.js";
import { githubConfigured } from "../../modules/github/backend.js";
import { PROVIDER_RETRY_CAP, WORKER_REPAIR_CAP, recoveryEligible, workerRepairEligible } from "../../modules/missions/backend.js";
import { catalogueForClient, resolveModel } from "../../modules/models/backend.js";
import { classifyWorkerBlocker, ensureStudioProjectsForFinishedRoots } from "../../modules/pipeline/backend.js";
import { registryStatus } from "../../modules/skill-loader/backend.js";
import { isStarter } from "../../modules/skills/backend.js";
import { today } from "../../modules/storage/backend.js";
import { resolveVoiceSettings } from "../../modules/voice/backend.js";
import { retryFailedNotifications, whatsappPanelState } from "../../modules/whatsapp/backend.js";
import { resolveApiKey } from "../../modules/workers/backend.js";
import { FACTORIES, LANES } from "../config.js";
import { isServerless } from "./http-helpers.js";
import * as teamBus from "../../modules/team-bus/backend.js";

export async function handleStateRoutes(ctx, req, res, url, path) {
  const { store, env, fetchImpl, effectiveMock, engine, sseClients, publicMission, AGENT_KEYS_NOTE, maskedAgentKeys, secHeaders, reqCtx, json, body, storageStatus, storeEphemeral, skillsData } = ctx;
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
    // F6 heal: roots finished before studio-project linking get their
    // Projects record (idempotent, bounded; no-op once linked).
    try { ensureStudioProjectsForFinishedRoots(store); } catch {}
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
    sseClients.add(res); req.on("close", () => sseClients.delete(res));
    if (reqCtx.getStore()) reqCtx.getStore().responseStarted = true; // SSE stays open: dispatch must stop here
    return;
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
}
