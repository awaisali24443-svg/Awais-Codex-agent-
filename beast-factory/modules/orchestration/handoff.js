// Split mechanically from backend.js (modularization M6, zero behavior change).
// Handoff context pack and primary-artifact selection.

import { cap, ORCH_CAPS } from "./shared.js";
import { adversarialVerifierBrief } from "./context.js";

// ---- handoff context --------------------------------------------------------
// What the next agent receives: goal, its step, and the evidence summaries
// + artifact names of every completed dependency (handoff pattern). Capped.
export function handoffContext(root, step, steps) {
  const done = steps.filter((s) => s.status === "done" && step.dependsOn.includes(s.n));
  const lines = [
    `ORCHESTRATED TASK (Main Office supervisor): ${cap(root.objective, 1000)}`,
    `YOUR STEP ${step.n}/${steps.length} (${step.owner}): ${step.title}`,
    `DETAIL: ${step.detail}`,
    `CHECK THAT PROVES IT DONE: ${step.check}`,
    "Do ONLY your step, completely. Other agents do the other steps; Main Office joins the results.",
  ];
  if (done.length) {
    lines.push("", "HANDOFF FROM PREVIOUS AGENTS (their evidence — build on it, do not redo it):");
    let bodyBudget = 8000;
    for (const d of done) {
      lines.push(`- Step ${d.n} ${d.owner} "${d.title}": ${cap(d.summary, 1500)}${d.artifacts?.length ? ` [artifacts: ${d.artifacts.join(", ")}]` : ""}`);
      for (const b of d.artifactBodies || []) {
        if (bodyBudget <= 0) break;
        const body = String(b.content || "").slice(0, bodyBudget); bodyBudget -= body.length;
        lines.push(`--- artifact ${b.name} from step ${d.n}${body.length < String(b.content || "").length ? " (truncated)" : ""} ---\n${body}`);
      }
    }
  }
  if (step.gate) lines.push("", adversarialVerifierBrief(step, steps), `CROSS-CHECK GATE (${step.gate}): you are checking OTHER agents' work, not your own. Be strict: pass only with observable evidence, name every defect exactly.`);
  return lines.join("\n").slice(0, ORCH_CAPS.handoffChars);
}

export function selectPrimaryArtifact(bodies = []) {
  const html = bodies.filter((a) => a?.content && (/\.html?$/i.test(a.name || "") || /<html[\s>]/i.test(String(a.content).slice(0,2000))));
  const pool = html.length ? html : bodies.filter((a) => a?.content);
  if (!pool.length) return null;
  const score = (a) => (["code","design"].includes(a.owner) ? 3 : a.gate || ["qa","security"].includes(a.owner) ? 0 : 1);
  return [...pool].sort((x,y) => score(y)-score(x) || (y.step||0)-(x.step||0) || String(y.content).length-String(x.content).length)[0]; // latest writer (Design/repair) beats larger older Code draft
}
