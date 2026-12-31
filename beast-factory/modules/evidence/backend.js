// Shim — implementation split into artifacts.js / context.js / validate.js.
export { UPSTREAM_DEPENDENCIES } from "../factories/registry.js";
export { ARTIFACT_CONTENT_CAP, artifactSha256, isReportArtifactName, buildQaReportContent,
  reportBodyIsPageCopy, registerArtifact, ARTIFACTS_MAX_ITEMS, deriveArtifactName,
  normalizeArtifactEntry, registerEvidenceArtifacts, publicArtifact, extractHtmlBody,
  artifactHasRealBody, salvageArtifactBodies, deliverableErrors } from "./artifacts.js";
export { UPSTREAM_BODY_BUDGET, buildUpstreamArtifacts, formatUpstreamContext, buildTeamResponses,
  formatTeamContext, buildGateState, formatGateState, formatPlanBlock,
  buildContextPack } from "./context.js";
export { normalizeEvidence, EVIDENCE_SCHEMA, validateEvidence, parseEvidence,
  rawReplySnippet, buildPrompt } from "./validate.js";
