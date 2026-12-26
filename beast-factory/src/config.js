// Beast Factory configuration: lanes (MODEL-LANES.md, checked 2026-12-24)
// and the 10 factories. ONE Google project, ONE global API key.
// Per-factory key settings exist in the UI but are INACTIVE by design.
import { FACTORIES, factoryBySlug } from "../modules/factories/registry.js";
export { FACTORIES, factoryBySlug };
export const LANES = {
  builder:   { label: "Builder",   budgetPerDay: 100,   models: ["Antigravity sandbox agent (default; live-verified 2026-12-26)", "Helium (backup; Antigravity 503 auto-recovery target)", "Hydrogen (selectable; 503/timeout observed live 2026-12-24)"], envModel: "GEMINI_MODEL_BUILDER", defaultModel: "antigravity-preview-09-2026" },
  brain:     { label: "Brain",     budgetPerDay: 100,   models: ["Helium", "Hydrogen", "3.8 Flash", "3.7 Flash", "3.6 Flash", "3.5 Flash", "3 Flash Preview"], envModel: "GEMINI_MODEL_BRAIN", defaultModel: "gemini-helium" },
  workhorse: { label: "Workhorse", budgetPerDay: 1000,  models: ["3.5 Flash Lite", "3.1 Flash Lite"], envModel: "GEMINI_MODEL_WORKHORSE", defaultModel: "gemini-3.5-flash-lite" },
  bulk:      { label: "Bulk",      budgetPerDay: 28800, models: ["3.5 Flash Lite (default)", "Gemma 4 31B (selectable; 503 observed live 2026-12-24)", "Gemma 4 26B"], envModel: "GEMINI_MODEL_BULK", defaultModel: "gemini-3.5-flash-lite" },
  router:    { label: "Router",    budgetPerDay: 20000, models: ["Decision 2", "Decision 1 (ID unverified)"], envModel: "GEMINI_MODEL_ROUTER", defaultModel: "gemini-decision-2" },
  memory:    { label: "Memory",    budgetPerDay: 2000,  models: ["Embedding 2 (ID unverified)", "Embedding 1 (ID unverified)"], envModel: "GEMINI_MODEL_MEMORY", defaultModel: null },
};

// FACTORIES: each worker owns modules/factories/<slug>/ (data/backend/api/ui/test);
// registry.js composes them. LANES stay shared core here.

export const modelForLane = (lane, env = process.env) => env[LANES[lane]?.envModel] || LANES[lane]?.defaultModel;
