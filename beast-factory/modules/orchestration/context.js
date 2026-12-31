// Split mechanically from gaps.js (modularization M6, zero behavior change).
// Context diet/memory tiers, adversarial verifier brief, context WSCI.

import { cap } from "./shared.js";
import { AGENT_PERMISSIONS } from "./contracts.js";

// ---- P1 context diet / memory tiers / adversarial verifier -------------------
export function memoryTiers(root, steps) {
  return {
    working: cap(root.objective, 500),
    episodic: steps.filter((s) => s.status === "done").map((s) => `step ${s.n} ${s.owner}: ${cap(s.summary, 200)}`),
    semantic: cap(root.plan?.summary || "", 500),
    procedural: [...new Set(steps.flatMap((s) => s.loadedSkills || []))],
  };
}
export const adversarialVerifierBrief = (step, steps) =>
  `ADVERSARIAL VERIFIER: you did NOT build this. Judge ONLY spec + evidence below. ` +
  `Rubric: acceptance met? artifacts real bodies? defects named? Default FAIL if evidence is prose without observable proof.\n` +
  steps.filter((s) => s.status === "done" && s.n !== step.n)
    .map((s) => `- step ${s.n} ${s.owner}: ${cap(s.summary, 400)} [${(s.artifacts || []).join(", ")}]`).join("\n");

// Context Write/Select/Compress/Isolate.
export function contextWSCI(root, step, steps) {
  const tiers = memoryTiers(root, steps);
  return {
    write: tiers.episodic,                       // scratchpad outside window
    select: (step.dependsOn || []).map((d) => steps[d - 1]).filter(Boolean)
      .map((s) => `step ${s.n}: ${cap(s.summary, 300)}`), // only dependencies
    compress: cap(tiers.episodic.join(" | "), 2000),
    isolate: { owner: step.owner, tools: AGENT_PERMISSIONS[step.owner] || ["read"],
      note: "fresh context: brief + selected handoff only, no peer chat history" },
  };
}
