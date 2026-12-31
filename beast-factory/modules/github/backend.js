// Shim — implementation split into guards.js / client.js / push.js.
export { githubConfigured, githubStatus, redactGithubError, scanForSecrets,
  assertPushableFile, slugifyRepo } from "./guards.js";
export { createGitHubClient } from "./client.js";
export { recomputePushGate, verifiedPushFiles, bindPushFiles,
  isAtomicCommitFallbackEligible, pushProjectToGitHub } from "./push.js";
