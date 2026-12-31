// Hydrogen planner wiring (split from src/server.js).
import { apiModelFor, modelById } from "../../modules/models/backend.js";
import { callPlannerModel, deterministicPlan, planTask, plannerTimeoutMs } from "../../modules/planner/backend.js";
import { AUTONOMY_CAPS, appendMissionEvent, circuitState, estimateCostUsd, recordProviderOutcome } from "../../modules/reliability/backend.js";
import { redactSecrets } from "../../modules/security/backend.js";
import { selectSkills } from "../../modules/skills/backend.js";
import { redactDbError, today } from "../../modules/storage/backend.js";
import { resolveApiKey } from "../../modules/workers/backend.js";
import { FACTORIES, factoryBySlug } from "../config.js";

export function createPlanner(ctx) {
  const { store, env, fetchImpl, engine, broadcast, publicMission, effectiveMock } = ctx;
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
      try { await store.flush(); if (store.degraded) throw new Error("Postgres temporarily unavailable"); }
      catch (e) { // planning state not durable: pause, do not spend/plan
        broadcast("mission", publicMission(mission));
        return { mission, plan: null, plannerAttempts: [], replanned: false, storageWait: true,
          storageError: redactDbError(e, env.DATABASE_URL) };
      }
      broadcast("mission", publicMission(mission));
      const planSkills = selectSkills(store, "main-office", objective);
      const { key } = resolveApiKey(store, env);
      const plannerAttempts = [];
      const providerAttempts = new Set();
      const onAttempt = (modelId, ok) => {
        if (!providerAttempts.has(modelId)) return; // no provider call was made
        recordProviderOutcome(store, modelId, ok);
      };
      let plan;
      let plannerFatalError = null; // storage-ledger flush failure (see below)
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
              try { await store.flush(); if (store.degraded) throw new Error("Postgres temporarily unavailable"); }
              catch (e) { // never spend provider quota unrecorded
                store.update("quotaLedger", row.id, { status: "released", phase: "released", releaseReason: "planner ledger flush failed before provider call" });
                const err = new Error(`storage write failed before planner call — no model call made: ${redactDbError(e, env.DATABASE_URL)}`);
                err.plannerFatal = true; plannerFatalError = err; throw err;
              }
              plannerAttempts.push(modelId);
              providerAttempts.add(modelId);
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
        if (e?.plannerFatal) plannerFatalError = e; // never deterministic-plan on non-durable state
        else plan = deterministicPlan({ objective, factories: FACTORIES, skills: planSkills,
          requestedFactory, fallbacks: [{ model: "hydrogen", error: `planner crashed: ${redactSecrets(e.message).slice(0, 200)}` }] });
      }
      if (plannerFatalError) {
        // planTask converts a plannerFatal callModel throw into a
        // deterministic plan; that plan must NOT be persisted as planned
        // while storage is non-durable. Surface storage_wait instead —
        // mission stays in planning state and replans after recovery.
        const cur = store.get("missions", mission.id) || mission;
        broadcast("mission", publicMission(cur));
        return { mission: cur, plan: null, plannerAttempts, replanned: false, storageWait: true,
          storageError: redactSecrets(plannerFatalError.message) };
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
      broadcast("mission", publicMission(mission));
      return { mission, plan, plannerAttempts, replanned: true };
    } finally { planningInFlight.delete(mission.id); }
  }
  return { planningInFlight, MAX_PLANNING_ATTEMPTS, planMission };
}
