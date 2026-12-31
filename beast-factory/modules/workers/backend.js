// Shim — real code split into provider-call/evidence-finish/poll/run in this
// folder (mechanical modularization, zero behaviour change).
export { encryptSecret, decryptSecret, resolveApiKey } from "../auth-vault/backend.js";
export { buildPrompt, UPSTREAM_DEPENDENCIES, buildUpstreamArtifacts, formatUpstreamContext, buildContextPack, validateEvidence, parseEvidence, rawReplySnippet } from "../evidence/backend.js";
export { ANTIGRAVITY_AGENT_ID, summarizeSteps, interactionOutputText, interactionState, createAntigravityInteraction, pollAntigravityInteraction, ANTIGRAVITY_FILES_VARIANTS, downloadAntigravityFiles } from "../antigravity/backend.js";
export { callGemini, liveThinkingWriter, ANTIGRAVITY_INPUT_CHAR_CAP, compactPack, mockEvidence, classifyProviderError, isAutoRecoverableError } from "./provider-call.js";
export { SANDBOX_NO_PROGRESS_MS, SANDBOX_MAX_AGE_MS, sandboxStale, pollAntigravityMission } from "./poll.js";
export { runMission, runNext } from "./run.js";
export { primaryTimeoutMs, fallbackTimeoutMs, switchDelayMs, chainEligible, isPageMission } from "./provider-chain.js";
export { templateFallbackPage, templateFallbackEvidence, extractSuppliedFacts } from "./template-fallback.js";
