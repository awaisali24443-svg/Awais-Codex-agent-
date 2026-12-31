// Orchestration backend shim (modularization M6): implementation split into
// single-responsibility submodules in this directory; every original export
// is re-exported here unchanged.

export { ORCH_CAPS } from "./shared.js";

export { buildDag, readySteps } from "./dag.js";
export { artifactDigest, restoreUnchangedGateSteps } from "./gate-cache.js";

export { handoffContext, selectPrimaryArtifact } from "./handoff.js";

export { runOrchestration } from "./supervisor.js";

export { approveOrchestrationStep } from "./approval.js";

export { rollbackOrchestration, orchestrationView } from "./view.js";

export { fullQaGate, previewPerRun, scoreGoldenV2, approvalView, previewAssert, executionGate, renderedDomGate, interactionGate, GOLDEN_EVALS_V2 } from "./better.js";

export { playwrightGate, BROWSER_VIEWPORTS } from "./browser-gate.js";

export { classifyEffort, dispatchPacket, validateDispatch, validateReturnPacket,
  preStepHook, requiresApproval, selectWave, executableChecks, budgetCheck, extendBudgetOnResume, orchElapsedMs,
  rollbackToCheckpoint, traceSummary, memoryTiers, scoreGolden } from "./gaps.js";

export { screenshotQaLoop, critiquePrompt, parseCritique, MAX_FIX_ITERATIONS } from "./screenshot-qa.js";
export { a11yPerfGate, contrastRatio } from "./a11y-perf-gate.js";
