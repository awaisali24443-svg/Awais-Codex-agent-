// Model catalogue + switching (Awais, 2026-12-24: "models switching in UI").
// IDs VERIFIED in the Google AI Studio model picker 2026-12-24 (fix round 2).
// HONESTY RULES:
// - idVerified:true only where the picker/Get-code showed the exact ID.
// - Helium / 3.8 Flash / 3.6 Flash: picker said "Paid tier" while the
//   rate-limit dashboard showed a free RPD — free quota is UNCONFIRMED and
//   will be verified live; the UI says so, no fake promise.
// - Antigravity (antigravity-preview-09-2026) is an agent-harness ID, NOT a
//   plain generateContent model: shown honestly, not selectable for a
//   mission until the harness is wired. Builder lane default calls Hydrogen.
// - Embedding: no ID found in the picker — kept unverified/disabled, never
//   guessed. Decision 1 likewise has no verified ID.
// Lane env overrides (GEMINI_MODEL_*) still win lane-wide when the operator
// sets them (e.g. to pin a lane to one ID).
import { LANES, factoryBySlug } from "./config.js";

const PAID_PICKER = "AI Studio picker said Paid tier, rate-limit dashboard showed free RPD — free quota unconfirmed, will verify live. If it blocks, use the one-tap Flash Lite recovery on the mission card.";
const FREE_PICKER = "Free in the AI Studio picker (verified 2026-12-24).";

// id = stable catalogue key (allowlist). apiModel = ID actually sent to the
// Gemini API. callable=false entries cannot run a text mission — shown in
// the UI disabled with the reason, rejected by the API for missions.
export const MODELS = [
  // Builder lane — Antigravity harness not wired; Hydrogen does the work.
  { id: "antigravity", name: "Antigravity (agent harness)", lane: "builder", rpm: 60, rpd: 100, apiModel: "antigravity-preview-09-2026", idVerified: true, callable: false, pickerTier: null, freeQuotaUnconfirmed: true,
    note: "Agent-harness ID, not a plain generateContent model — harness not wired yet, so it cannot be selected for a mission. Builder missions call Gemini 4 Hydrogen until it is." },
  { id: "hydrogen-builder", name: "Gemini 4 Hydrogen (Builder default)", lane: "builder", rpm: 5, rpd: 20, apiModel: "gemini-4-hydrogen", idVerified: true, callable: true, pickerTier: null, freeQuotaUnconfirmed: true,
    note: "Builder lane default until the Antigravity harness is wired: real generateContent coding model. Free quota will verify live." },
  // Brain lane
  { id: "helium", name: "Gemini Helium", lane: "brain", rpm: 5, rpd: 20, apiModel: "gemini-helium", idVerified: true, callable: true, pickerTier: "paid", freeQuotaUnconfirmed: true,
    note: `Most powerful model: hardest reasoning, planning, code review. 1M context. ${PAID_PICKER}` },
  { id: "hydrogen", name: "Gemini 4 Hydrogen", lane: "brain", rpm: 5, rpd: 20, apiModel: "gemini-4-hydrogen", idVerified: true, callable: true, pickerTier: null, freeQuotaUnconfirmed: true,
    note: "Backup brain; rotating Helium + Hydrogen + Flash models spreads the hard requests. Free quota will verify live." },
  { id: "flash-3-8", name: "Gemini 3.8 Flash", lane: "brain", rpm: 5, rpd: 20, apiModel: "gemini-3.8-flash", idVerified: true, callable: true, pickerTier: "paid", freeQuotaUnconfirmed: true,
    note: `Brain rotation. ${PAID_PICKER}` },
  { id: "flash-3-7", name: "Gemini 3.7 Flash", lane: "brain", rpm: null, rpd: null, apiModel: "gemini-3.7-flash", idVerified: true, callable: true, pickerTier: null, freeQuotaUnconfirmed: true,
    note: "Brain rotation. ID verified in picker; RPM/RPD were not in the rate-limit study — lane budget applies, free quota will verify live." },
  { id: "flash-3-6", name: "Gemini 3.6 Flash", lane: "brain", rpm: 5, rpd: 20, apiModel: "gemini-3.6-flash", idVerified: true, callable: true, pickerTier: "paid", freeQuotaUnconfirmed: true,
    note: `Brain rotation. ${PAID_PICKER}` },
  { id: "flash-3-5", name: "Gemini 3.5 Flash", lane: "brain", rpm: null, rpd: null, apiModel: "gemini-3.5-flash", idVerified: true, callable: true, pickerTier: null, freeQuotaUnconfirmed: true,
    note: "Brain/workhorse rotation. ID verified in picker; RPM/RPD were not in the rate-limit study — lane budget applies, free quota will verify live." },
  { id: "flash-3", name: "Gemini 3 Flash Preview", lane: "brain", rpm: 5, rpd: 20, apiModel: "gemini-3-flash-preview", idVerified: true, callable: true, pickerTier: null, freeQuotaUnconfirmed: true,
    note: "Brain rotation. Picker has no plain 3 Flash — this is the Preview ID. Free quota will verify live." },
  // Workhorse lane
  { id: "flash-lite-3-5", name: "Gemini 3.5 Flash Lite", lane: "workhorse", rpm: 15, rpd: 500, apiModel: "gemini-3.5-flash-lite", idVerified: true, callable: true, pickerTier: "free", freeQuotaUnconfirmed: false,
    note: `Daily workhorse: research, writing, QA, study. ${FREE_PICKER}` },
  { id: "flash-lite-3-1", name: "Gemini 3.1 Flash Lite", lane: "workhorse", rpm: 15, rpd: 500, apiModel: "gemini-3.1-flash-lite", idVerified: true, callable: true, pickerTier: "free", freeQuotaUnconfirmed: false,
    note: `Workhorse rotation (500+500 = 1,000/day). ${FREE_PICKER}` },
  // Bulk lane
  { id: "gemma-4-31b", name: "Gemma 4 31B", lane: "bulk", rpm: 30, rpd: 14400, apiModel: "gemma-4-31b-it", idVerified: true, callable: true, pickerTier: "free", freeQuotaUnconfirmed: false,
    note: `Bulk small tasks, classification, short replies. Small TPM — keep prompts short. ${FREE_PICKER}` },
  { id: "gemma-4-26b", name: "Gemma 4 26B", lane: "bulk", rpm: 30, rpd: 14400, apiModel: "gemma-4-26b-a4b-it", idVerified: true, callable: true, pickerTier: "free", freeQuotaUnconfirmed: false,
    note: `Bulk rotation. ${FREE_PICKER}` },
  // Router lane — decision models, not text-mission models
  { id: "decision-2", name: "Gemini Decision 2", lane: "router", rpm: 200, rpd: 10000, apiModel: "gemini-decision-2", idVerified: true, callable: false, pickerTier: null, freeQuotaUnconfirmed: true,
    note: "Router: lane assignment, yes/no gates. ID verified in picker. Not a text-mission model — cannot be selected for a mission." },
  { id: "decision-1", name: "Gemini Decision 1", lane: "router", rpm: 200, rpd: 10000, apiModel: null, idVerified: false, callable: false, pickerTier: null, freeQuotaUnconfirmed: true,
    note: "Router rotation. No ID found in the picker — unverified, never guessed. Not a text-mission model." },
  // Memory lane — embedding models; no ID found, never guessed
  { id: "embedding-2", name: "Gemini Embedding 2", lane: "memory", rpm: 100, rpd: 1000, apiModel: null, idVerified: false, callable: false, pickerTier: null, freeQuotaUnconfirmed: true,
    note: "Memory search. No embedding ID found in the picker — unverified/disabled, never guessed. Cannot be selected for a mission." },
  { id: "embedding-1", name: "Gemini Embedding 1", lane: "memory", rpm: 100, rpd: 1000, apiModel: null, idVerified: false, callable: false, pickerTier: null, freeQuotaUnconfirmed: true,
    note: "Memory rotation. No embedding ID found in the picker — unverified/disabled, never guessed." },
];

export const modelById = (id) => MODELS.find((m) => m.id === id) || null;

// Lane defaults (fix round 2): brain=Helium, builder=Hydrogen (until the
// Antigravity harness is wired), workhorse=3.5 Flash Lite, bulk=Gemma 4 31B.
export const LANE_DEFAULT_MODEL_ID = {
  builder: "hydrogen-builder", brain: "helium", workhorse: "flash-lite-3-5",
  bulk: "gemma-4-31b", router: "decision-2", memory: "embedding-2",
};

// One-tap recovery target when a model call blocks on tier/quota/ID errors.
export const RECOVERY_MODEL_ID = "flash-lite-3-5";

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
// operator's pinned ID), else the entry's verified ID (null if none found).
export function apiModelFor(entry, env = process.env) {
  return env[LANES[entry.lane]?.envModel] || entry.apiModel;
}

function describe(entry, source, env) {
  return {
    modelId: entry.id, name: entry.name, lane: entry.lane, rpm: entry.rpm, rpd: entry.rpd,
    apiModel: apiModelFor(entry, env), idVerified: entry.idVerified, callable: entry.callable,
    pickerTier: entry.pickerTier, freeQuotaUnconfirmed: entry.freeQuotaUnconfirmed, source, note: entry.note,
  };
}

export function laneDefaultModel(lane, env = process.env) {
  const entry = modelById(LANE_DEFAULT_MODEL_ID[lane])
    || MODELS.find((m) => m.lane === lane && m.callable) || MODELS.find((m) => m.lane === lane);
  return describe(entry, "lane", env);
}

// Precedence: mission choice > factory setting > global setting > lane
// default. Settings live in store.data.settings ({globalModelId,
// factoryModels:{slug:modelId}}). A mission that already ran keeps its
// snapshotted resolved model (repair round uses the same model) unless a
// recovery requeue explicitly switches it.
export function resolveModel(store, { factory, mission = null } = {}, env = process.env) {
  const f = factoryBySlug(factory);
  if (!f) throw new Error(`unknown factory: ${factory}`);
  if (mission?.resolvedModelId) {
    const e = modelById(mission.resolvedModelId);
    if (e && e.callable) return describe(e, mission.modelSource || "mission", env);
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
