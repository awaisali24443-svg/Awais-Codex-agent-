// Model catalogue + switching (Awais, 2026-12-24: "models switching in UI").
// Source: MODEL-LANES.md + Google AI Studio free-tier study 2026-12-24.
// HONESTY RULE: where the real Gemini API model ID is not verified, the
// catalogue entry calls the lane's existing fallback ID (src/config.js) and
// says so (idVerified:false) — IDs are never invented silently. Set the
// lane env override (GEMINI_MODEL_*) once the real ID is confirmed in
// AI Studio and every entry in that lane will call it.
import { LANES, factoryBySlug } from "./config.js";

// id = stable catalogue key (allowlist). apiModel = ID actually sent to the
// Gemini API. callable=false entries are real catalogue models that cannot
// run a text mission (embedding/router/Antigravity engine) — shown in the
// UI disabled with the reason, rejected by the API for missions.
export const MODELS = [
  // Builder lane
  { id: "antigravity", name: "Antigravity", lane: "builder", rpm: 60, rpd: 100, apiModel: LANES.builder.defaultModel, idVerified: false, callable: true,
    note: "Main builder/coding engine (100/day). Antigravity engine itself is not wired yet — missions call the Builder fallback ID until it is." },
  // Brain lane
  { id: "helium", name: "Gemini Helium", lane: "brain", rpm: 5, rpd: 20, apiModel: LANES.brain.defaultModel, idVerified: false, callable: true,
    note: "Most powerful free model: hardest reasoning, planning, code review. 1M context. API ID unverified — calls Brain fallback until GEMINI_MODEL_BRAIN is set." },
  { id: "hydrogen", name: "Gemini 4 Hydrogen", lane: "brain", rpm: 5, rpd: 20, apiModel: LANES.brain.defaultModel, idVerified: false, callable: true,
    note: "Backup brain, same limits as Helium; rotating both = 40 hard requests/day. API ID unverified — calls Brain fallback." },
  { id: "flash-3-8", name: "Gemini 3.8 Flash", lane: "brain", rpm: 5, rpd: 20, apiModel: LANES.brain.defaultModel, idVerified: false, callable: true,
    note: "Brain rotation. API ID unverified — calls Brain fallback." },
  { id: "flash-3-6", name: "Gemini 3.6 Flash", lane: "brain", rpm: 5, rpd: 20, apiModel: LANES.brain.defaultModel, idVerified: false, callable: true,
    note: "Brain rotation. API ID unverified — calls Brain fallback." },
  { id: "flash-3", name: "Gemini 3 Flash", lane: "brain", rpm: 5, rpd: 20, apiModel: LANES.brain.defaultModel, idVerified: false, callable: true,
    note: "Brain rotation. API ID unverified — calls Brain fallback." },
  // Workhorse lane
  { id: "flash-lite-3-5", name: "Gemini 3.5 Flash Lite", lane: "workhorse", rpm: 15, rpd: 500, apiModel: LANES.workhorse.defaultModel, idVerified: false, callable: true,
    note: "Daily workhorse: research, writing, QA, study. API ID unverified — calls Workhorse fallback." },
  { id: "flash-lite-3-1", name: "Gemini 3.1 Flash Lite", lane: "workhorse", rpm: 15, rpd: 500, apiModel: LANES.workhorse.defaultModel, idVerified: false, callable: true,
    note: "Workhorse rotation (500+500 = 1,000/day). API ID unverified — calls Workhorse fallback." },
  // Bulk lane
  { id: "gemma-4-31b", name: "Gemma 4 31B", lane: "bulk", rpm: 30, rpd: 14400, apiModel: LANES.bulk.defaultModel, idVerified: false, callable: true,
    note: "Bulk small tasks, classification, short replies. Small TPM — keep prompts short. API ID unverified — calls Bulk fallback." },
  { id: "gemma-4-26b", name: "Gemma 4 26B", lane: "bulk", rpm: 30, rpd: 14400, apiModel: LANES.bulk.defaultModel, idVerified: false, callable: true,
    note: "Bulk rotation. API ID unverified — calls Bulk fallback." },
  // Router lane — decision models, not text-mission models
  { id: "decision-1", name: "Gemini Decision 1", lane: "router", rpm: 200, rpd: 10000, apiModel: LANES.router.defaultModel, idVerified: false, callable: false,
    note: "Router: lane assignment, yes/no gates. Not a text-mission model — cannot be selected for a mission." },
  { id: "decision-2", name: "Gemini Decision 2", lane: "router", rpm: 200, rpd: 10000, apiModel: LANES.router.defaultModel, idVerified: false, callable: false,
    note: "Router rotation. Not a text-mission model — cannot be selected for a mission." },
  // Memory lane — embedding models, not text-mission models
  { id: "embedding-2", name: "Gemini Embedding 2", lane: "memory", rpm: 100, rpd: 1000, apiModel: LANES.memory.defaultModel, idVerified: false, callable: false,
    note: "Memory search / finding old notes and code. Embedding model — cannot be selected for a mission." },
  { id: "embedding-1", name: "Gemini Embedding 1", lane: "memory", rpm: 100, rpd: 1000, apiModel: LANES.memory.defaultModel, idVerified: false, callable: false,
    note: "Memory rotation. Embedding model — cannot be selected for a mission." },
];

export const modelById = (id) => MODELS.find((m) => m.id === id) || null;

// Allowlist validation: a client-supplied model id is only ever a catalogue
// key. Anything else is rejected in code, never passed to the API blindly.
export function validateModelChoice(modelId) {
  if (modelId == null || modelId === "") return null; // auto / clear
  const m = modelById(modelId);
  if (!m) throw new Error(`unknown model: ${modelId} (not in the Beast Factory catalogue)`);
  if (!m.callable) throw new Error(`model ${m.name} cannot run a text mission: ${m.note}`);
  return m.id;
}

// The API model ID an entry actually calls: lane env override wins (server
// operator's verified ID), else the entry's fallback.
export function apiModelFor(entry, env = process.env) {
  return env[LANES[entry.lane]?.envModel] || entry.apiModel;
}

function describe(entry, source, env) {
  return {
    modelId: entry.id, name: entry.name, lane: entry.lane, rpm: entry.rpm, rpd: entry.rpd,
    apiModel: apiModelFor(entry, env), idVerified: entry.idVerified, source, note: entry.note,
  };
}

// Lane default as a catalogue entry: first callable entry of the lane, but
// the API ID follows the existing env/default naming exactly as before.
export function laneDefaultModel(lane, env = process.env) {
  const entry = MODELS.find((m) => m.lane === lane && m.callable) || MODELS.find((m) => m.lane === lane);
  const d = describe(entry, "lane", env);
  d.apiModel = env[LANES[lane]?.envModel] || LANES[lane]?.defaultModel;
  return d;
}

// Precedence: mission choice > factory setting > global setting > lane
// default. Settings live in store.data.settings ({globalModelId,
// factoryModels:{slug:modelId}}). A mission that already ran keeps its
// snapshotted resolved model (repair round uses the same model).
export function resolveModel(store, { factory, mission = null } = {}, env = process.env) {
  const f = factoryBySlug(factory);
  if (!f) throw new Error(`unknown factory: ${factory}`);
  if (mission?.resolvedModelId) {
    const e = modelById(mission.resolvedModelId);
    if (e) return describe(e, mission.modelSource || "mission", env);
  }
  const settings = store?.data?.settings || {};
  const pick = (id, source) => { const e = id && modelById(id); return e && e.callable ? describe(e, source, env) : null; };
  return pick(mission?.modelId, "mission")
    || pick(settings.factoryModels?.[factory], "factory")
    || pick(settings.globalModelId, "global")
    || laneDefaultModel(f.lane, env);
}

export function catalogueForClient(env = process.env) {
  return MODELS.map((m) => ({ ...m, apiModel: apiModelFor(m, env), laneLabel: LANES[m.lane].label, laneBudget: LANES[m.lane].budgetPerDay }));
}
