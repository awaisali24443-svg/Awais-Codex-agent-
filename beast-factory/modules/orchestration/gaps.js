// Orchestration gaps shim (modularization M6): implementation split into
// shared/contracts/leases/evidence-checks/retry/checkpoints/context/golden/
// dag; every original export re-exported unchanged.

export { hashOf } from "./shared.js";

export { classifyEffort } from "./dag.js";

export { AGENT_PERMISSIONS, checkPermission, preStepHook, requiresApproval,
  dispatchPacket, validateDispatch, validateReturnPacket, routeStep, parseStrict } from "./contracts.js";

export { fileGlobsFor, selectWave, integrationOwner, isWriter,
  selectWaveSingleWriter, acquireLease, releaseLeases, occCheck } from "./leases.js";

export { executableChecks } from "./evidence-checks.js";

export { orchElapsedMs, budgetCheck, extendBudgetOnResume, recordProgress,
  loopDetector, mastLabel } from "./retry.js";

export { makeCheckpoint, rollbackToCheckpoint, recordSpan, traceSummary } from "./checkpoints.js";

export { memoryTiers, adversarialVerifierBrief, contextWSCI } from "./context.js";

export { GOLDEN_EVALS, scoreGolden } from "./golden.js";
