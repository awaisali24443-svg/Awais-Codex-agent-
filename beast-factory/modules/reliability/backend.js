// Reliability primitives (research round 2, 2026-12-27) — shim; real code
// split into events/idempotency/circuit-breaker/cost in this folder
// (mechanical modularization, zero behaviour change). Whole-document store
// stays; these records live in collections so the versioned conditional
// write + merge in storage/ protects them.
export { AUTONOMY_CAPS, estimateTokens, appendMissionEvent, missionMetrics } from "./events.js";
export { stableStringify, payloadHash, IDEMPOTENCY_TTL_MS, IDEMPOTENCY_PENDING_STALE_MS, claimIdempotency, confirmIdempotency, heartbeatIdempotency, withIdempotencyHeartbeat, IDEMPOTENCY_HEARTBEAT_MS, completeIdempotency, failIdempotency } from "./idempotency.js";
export { CIRCUIT_FAILURE_THRESHOLD, CIRCUIT_OPEN_MS, circuitState, recordProviderOutcome } from "./circuit-breaker.js";
export { estimateCostUsd, dailyCostCapUsd, DEFAULT_TASK_COST_CAP_USD, taskCostCapUsd, costLedgerForTask, costLedgerToday } from "./cost.js";
