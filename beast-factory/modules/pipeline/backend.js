// Shim — implementation split into projects.js / planning.js / runner.js /
// handover.js / push.js.
export { STAGES, sanitizeIntake, createClientProject, isPipelineMission,
  approveGate, hasApproval, ensureStudioProject, isStudioLinkedRoot,
  ensureStudioProjectsForFinishedRoots } from "./projects.js";
export { PIPELINE_SINGLETONS, planMissions, SUPERSEDABLE_DUPLICATE_STATES,
  reconcileProjectDuplicates, advanceStage, shouldAutoVerify, syncProjectArtifacts,
  classifyWorkerBlocker, workerRepairContext } from "./planning.js";
export { runProjectPipeline } from "./runner.js";
export { generateHandover, createChangeRequest, clientProgressReport,
  projectArtifactBodies } from "./handover.js";
export { pushGateMissing, pushProjectArtifactsToGitHub } from "./push.js";
