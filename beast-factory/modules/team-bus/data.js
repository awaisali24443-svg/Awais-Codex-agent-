// Team Bus — data owned by this module. Factories collaborate ONLY through
// Main Office: a factory never imports/calls a sibling; it files a service
// request here, Main Office routes it, the helper runs a child mission.
export const MODULE = "team-bus";
export const MAX_TEAM_DEPTH = 4;
export const SERVICE_REQUEST_CAP = 300;
export const REQUEST_STATUSES = ["requested", "accepted", "done", "blocked"];
export const DATA = ["serviceRequests", "missions.parentMissionId", "missions.rootMissionId", "missions.serviceRequestId", "missions.teamDepth"];
export const LIMITS = [
  "Triggers are explicit (API/UI request-service), plus ONE bounded autonomous trigger: evidence-validation failure auto-files a single QA regression-check request (recorded, depth-capped, deduped, never auto-executed). A running model still cannot call the bus inside its one request.",
  "Keyword routing is deterministic; ambiguous needs return routing_ambiguous — model fallback is signaling only, never a hidden model call.",
  "UI team card has no browser click-through verification yet (owner/phone check pending).",
];
