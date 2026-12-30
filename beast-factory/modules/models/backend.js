// Model catalogue + switching (Awais, 2026-12-24: "models switching in UI").
// IDs VERIFIED in the Google AI Studio model picker 2026-12-24 (fix round 2).
// HONESTY RULES:
// - idVerified:true only where the picker/Get-code showed the exact ID.
// - Helium: picker said "Paid tier", but an Architect mission completed on
//   it live — verified live on free key 2026-12-24. 3.5 Flash Lite likewise
//   verified live on free key 2026-12-24 (Research/QA/Design missions).
// - 3.8 Flash / 3.6 Flash: picker said "Paid tier" while the rate-limit
//   dashboard showed a free RPD — free quota still UNCONFIRMED; UI says so.
// - Hydrogen live 2026-12-24: 503 high demand, retry timed out at 55s.
//   Gemma 4 31B live 2026-12-24: 503 twice. Both stay selectable; neither
//   is a lane default any more (reliability, fix round 3).
// - Antigravity (antigravity-preview-09-2026) is a managed agent, NOT a
//   plain generateContent model: wired via the Gemini Interactions API
//   (background interaction + polling, sandbox agent) and LIVE-VERIFIED
//   2026-12-26 on the free key (Code mission DONE, 1 request, 8 steps,
//   3 skills, file created+run in sandbox). Builder lane default since.
// - Embedding: no ID found in the picker — kept unverified/disabled, never
//   guessed. Decision 1 likewise has no verified ID.
// Lane env overrides (GEMINI_MODEL_*) still win lane-wide when the operator
// sets them (e.g. to pin a lane to one ID).
import { LANES, factoryBySlug } from "../../src/config.js";

const PAID_PICKER = "AI Studio picker said Paid tier, rate-limit dashboard showed free RPD — free quota unconfirmed, will verify live. If it blocks, use the one-tap Flash Lite recovery on the mission card.";
const FREE_PICKER = "Free in the AI Studio picker (verified 2026-12-24).";
const LIVE_FREE = "verified live on free key 2026-12-24";
const HYDROGEN_503 = "Live 2026-12-24: Gemini API 503 high demand, retry timed out at 55s. Still selectable — if it blocks, requeue to retry or use the one-tap Switch to 3.5 Flash Lite recovery.";
const GEMMA_503 = "Live 2026-12-24: Gemini API 503 high demand twice. Still selectable — if it blocks, requeue to retry or use the one-tap Switch to 3.5 Flash Lite recovery.";

// id = stable catalogue key (allowlist). apiModel = ID actually sent to the
// Gemini API. callable=false entries cannot run a text mission — shown in
// the UI disabled with the reason, rejected by the API for missions.
export const MODELS = [
  // Builder lane — Antigravity managed agent via Interactions API.
  { id: "antigravity", name: "Antigravity (sandbox agent)", lane: "builder", rpm: 60, rpd: 100, apiModel: "antigravity-preview-09-2026", idVerified: true, callable: true, engine: "antigravity", pickerTier: null, freeQuotaUnconfirmed: false, liveVerifiedFree: true,
    note: "Sandbox agent: code+files+web in a Google-hosted Linux sandbox (Interactions API, background + polling; long builds resume without a second request). Builder lane default, verified live on free key 2026-12-26 (DONE, 1 request, 8 steps). A 503 on create auto-recovers to Helium as the repair request; other blocks: requeue or one-tap Flash Lite recovery." },
  { id: "hydrogen-builder", name: "Gemini 4 Hydrogen (Builder lane)", lane: "builder", rpm: 5, rpd: 20, apiModel: "gemini-4-hydrogen", idVerified: true, callable: true, pickerTier: null, freeQuotaUnconfirmed: true,
    note: `Selectable Builder-lane coding model (not the default — Builder defaults to Antigravity, live-verified 2026-12-26; Helium is the selectable backup). ${HYDROGEN_503}` },
  // Brain lane
  { id: "helium", name: "Gemini Helium", lane: "brain", rpm: 5, rpd: 20, apiModel: "gemini-helium", idVerified: true, callable: true, pickerTier: "paid", freeQuotaUnconfirmed: false, liveVerifiedFree: true,
    note: `Most powerful model: hardest reasoning, planning, code review; Builder backup + Antigravity 503 auto-recovery target. 1M context. Picker said Paid tier, but ${LIVE_FREE} (Architect mission completed, 1 request).` },
  { id: "hydrogen", name: "Gemini 4 Hydrogen", lane: "brain", rpm: 5, rpd: 20, apiModel: "gemini-4-hydrogen", idVerified: true, callable: true, pickerTier: null, freeQuotaUnconfirmed: true,
    note: `Backup brain; rotating Helium + Hydrogen + Flash models spreads the hard requests. ${HYDROGEN_503}` },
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
  { id: "flash-lite-3-5", name: "Gemini 3.5 Flash Lite", lane: "workhorse", rpm: 15, rpd: 500, apiModel: "gemini-3.5-flash-lite", idVerified: true, callable: true, pickerTier: "free", freeQuotaUnconfirmed: false, liveVerifiedFree: true,
    note: `Daily workhorse and Bulk default: research, writing, QA, study, video. ${FREE_PICKER} Also ${LIVE_FREE} (Research/QA/Design missions completed, 1 request each).` },
  { id: "flash-lite-3-1", name: "Gemini 3.1 Flash Lite", lane: "workhorse", rpm: 15, rpd: 500, apiModel: "gemini-3.1-flash-lite", idVerified: true, callable: true, pickerTier: "free", freeQuotaUnconfirmed: false,
    note: `Workhorse rotation (500+500 = 1,000/day). ${FREE_PICKER}` },
  // Bulk lane
  { id: "gemma-4-31b", name: "Gemma 4 31B", lane: "bulk", rpm: 30, rpd: 14400, apiModel: "gemma-4-31b-it", idVerified: true, callable: true, pickerTier: "free", freeQuotaUnconfirmed: false,
    note: `Bulk small tasks, classification, short replies. Small TPM — keep prompts short. ${FREE_PICKER} ${GEMMA_503} Bulk defaults to 3.5 Flash Lite for reliability.` },
  { id: "gemma-4-26b", name: "Gemma 4 26B", lane: "bulk", rpm: 30, rpd: 14400, apiModel: "gemma-4-26b-a4b-it", idVerified: true, callable: true, pickerTier: "free", freeQuotaUnconfirmed: false,
    note: `Bulk rotation. ${FREE_PICKER} Not live-tested yet; Gemma 4 31B returned 503 high demand twice live 2026-12-24, so Bulk defaults to 3.5 Flash Lite. Still selectable; requeue/switch recovery exists if it blocks.` },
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

// Lane defaults (fix round 3, reliability after live 2026-12-24 evidence):
// brain=Helium, builder=Antigravity (live-verified 2026-12-26; Helium
// selectable backup, Hydrogen 503/timeout live), workhorse=3.5 Flash Lite,
// bulk=3.5 Flash Lite (Gemma
// 4 31B 503 twice live; Gemma stays selectable). Builder/bulk defaults are
// the existing Helium/Flash Lite entries, so per-model RPD counting by API
// model is shared with brain/workhorse use of the same model.
export const LANE_DEFAULT_MODEL_ID = {
  builder: "antigravity", brain: "helium", workhorse: "flash-lite-3-5",
  bulk: "flash-lite-3-5", router: "decision-2", memory: "embedding-2",
};

// One-tap recovery target when a model call blocks on tier/quota/ID errors.
export const RECOVERY_MODEL_ID = "flash-lite-3-5";

// Fix #3 (2026-12-26) 503 auto-recovery: a 503/high-demand/timeout BEFORE
// any output retries ONCE on a fallback model as the recorded repair
// request. Antigravity create 503 -> Helium (still a strong builder);
// brain/builder -> 3.5 Flash Lite; workhorse/bulk -> the other Flash Lite.
export function autoRecoveryFallback(selected, env = process.env) {
  if (!selected) return null;
  let id;
  if (selected.engine === "antigravity") id = "helium";
  else if (selected.lane === "workhorse" || selected.lane === "bulk")
    id = selected.modelId === "flash-lite-3-1" ? "flash-lite-3-5" : "flash-lite-3-1";
  else id = "flash-lite-3-5";
  if (id === selected.modelId) return null;
  const e = modelById(id);
  if (!e || !e.callable) return null;
  const d = describe(e, "auto-recovery", env);
  // Quota honesty (Helium defect): the repair request belongs to the
  // mission's lane — Antigravity(builder) recovering to Helium must not
  // burn the Brain lane budget; per-model RPD still caps Helium itself.
  if (selected.lane) d.lane = selected.lane;
  return d;
}

// Allowlist validation: a client-supplied model id is only ever a catalogue
// key. Anything else is rejected in code, never passed to the API blindly.
export function validateModelChoice(modelId) {
  if (modelId == null || modelId === "") return null; // auto / clear
  const bad = (msg) => { const e = new Error(msg); e.statusCode = 400; return e; };
  const m = modelById(modelId);
  if (!m) throw bad(`unknown model: ${modelId} (not in the Beast Factory catalogue)`);
  if (!m.callable) throw bad(`model ${m.name} cannot run a text mission: ${m.note}`);
  return m.id;
}

// The API model ID an entry actually calls: lane env override wins (server
// operator's pinned ID), else the entry's verified ID (null if none found).
export function apiModelFor(entry, env = process.env) {
  // Antigravity is an agent ID for the Interactions API, not a generateContent
  // model: a GEMINI_MODEL_BUILDER pin must not replace it. ANTIGRAVITY_AGENT
  // is the operator override for the agent version.
  if (entry.engine === "antigravity") return env.ANTIGRAVITY_AGENT || entry.apiModel;
  return env[LANES[entry.lane]?.envModel] || entry.apiModel;
}

function describe(entry, source, env) {
  return {
    modelId: entry.id, name: entry.name, lane: entry.lane, rpm: entry.rpm, rpd: entry.rpd,
    apiModel: apiModelFor(entry, env), idVerified: entry.idVerified, callable: entry.callable,
    pickerTier: entry.pickerTier, freeQuotaUnconfirmed: entry.freeQuotaUnconfirmed, liveVerifiedFree: Boolean(entry.liveVerifiedFree), engine: entry.engine || "generateContent", source, note: entry.note,
  };
}

export function laneDefaultModel(lane, env = process.env) {
  const entry = modelById(LANE_DEFAULT_MODEL_ID[lane])
    || MODELS.find((m) => m.lane === lane && m.callable) || MODELS.find((m) => m.lane === lane);
  const d = describe(entry, "lane", env);
  // Operator pin for THIS lane wins even when the default entry is catalogued
  // under another lane (builder->Helium/brain, bulk->Flash Lite/workhorse).
  const laneEnv = LANES[lane]?.envModel;
  if (laneEnv && env[laneEnv] && d.engine !== "antigravity") d.apiModel = env[laneEnv];
  return d;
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
  // Factory module defaultModelId (data.js) sits where lane default sat:
  // mission > factory setting > global > factory default (= lane default).
  return pick(mission?.modelId, "mission")
    || pick(settings.factoryModels?.[factory], "factory")
    || pick(settings.globalModelId, "global")
    || pick(f.defaultModelId, "lane") // factory default == lane default, label kept
    || laneDefaultModel(f.lane, env);
}

export function catalogueForClient(env = process.env) {
  return MODELS.map((m) => ({ ...m, apiModel: apiModelFor(m, env), laneLabel: LANES[m.lane].label, laneBudget: LANES[m.lane].budgetPerDay }));
}

// Quota/timeout rotation chain (Phase0: Helium 20/20 exhausted, Design
// stuck instead of rotating). Ordered strong->cheap, all callable,
// excluding the selected model; caller checks ledger quota per candidate
// and picks the first with room. Same global key/ledger/caps — rotating
// MODELS inside one account, never multiplying quota across keys.
export function rotationCandidates(selected, env = process.env) {
  if (!selected) return [];
  const order = ["helium", "hydrogen", "flash-3-8", "flash-3-5", "flash-lite-3-5",
    "flash-lite-3-1", "gemma-4-31b", "gemma-4-26b"];
  const out = [], seen = new Set([selected.modelId]);
  const fb = autoRecoveryFallback(selected, env);
  const ids = (["brain","builder"].includes(selected.lane) ? order : [fb?.modelId, ...order]).filter(Boolean);
  for (const id of ids) {
    if (seen.has(id)) continue; seen.add(id);
    const e = modelById(id);
    if (!e || !e.callable || e.engine === "antigravity") continue;
    out.push(describe(e, "quota-rotation", env));
  }
  return out;
}
