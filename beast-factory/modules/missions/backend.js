// Shim — real code split into transitions/quota/lease/engine in this folder
// (mechanical modularization, zero behaviour change).
export { AUTONOMY_CAPS } from "../reliability/backend.js";
export { uniqueWorkerId, STATUSES, PROVIDER_FAILURE_RE, isProviderFailure, isProductionEnv, PROVIDER_RETRY_CAP, PROVIDER_RETRY_MODELS, PROVIDER_RETRY_BACKOFF_MS, providerRetryDelayMs, nextProviderRetryModel, isVerifyReject, recoveryEligible, providerRetryWaiting, WORKER_REPAIR_CAP, isWorkerBlocked, workerRepairEligible, PLANNING_STALE_MS, isPlanningMission, isStalePlanning, LEASE_HEARTBEAT_STALE_MS, isLeaseLive, isLeaseExpired, isCoordinationRoot, runningWorkCount, canTransition } from "./transitions.js";
export { Engine, missionDedupeScope, sameMissionDedupeScope } from "./engine.js";
