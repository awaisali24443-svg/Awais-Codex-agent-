// Planner — data owned by this module. The plan lives on the mission;
// each real planner model call is one row in the ONE quota ledger
// (missionId null + plannerMissionId, so it counts toward lane/model caps
// without eating the mission's 1-request + 1-repair allowance).
export const MODULE = "planner";
export const DATA = ["missions.plan", "quotaLedger (kind=planner, plannerMissionId)"];
export const LIMITS = [
  "Hydrogen first, then Helium, then 3.5 Flash Lite, then a deterministic structured plan — every failed attempt recorded in plan.planner.fallbacks, never hidden.",
  "Mock mode and no-key mode make NO model call: deterministic plan, planner.used says so (mock / structured-fallback).",
  "Per-agent API keys are organization-only and never used by the planner: one global key, one quota ledger, one set of caps. Separate keys/projects must not be wired to multiply free quota.",
];
