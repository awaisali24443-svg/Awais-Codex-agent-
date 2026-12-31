// Gate-result cache keyed by artifact content hash (speed slice).
// A gate verdict on byte-identical artifacts cannot change, so rerunning
// QA/security model calls (or the browser gate) on the same bytes only
// burns wall time and quota. Any byte change -> different digest ->
// gates rerun in full. No verdict is ever reused across changed code.
import { hashOf } from "./shared.js";

export function artifactDigest(steps = []) {
  // Deliverable bodies only, latest version per name: gate/report
  // bodies are cleared on invalidation and must not change the digest,
  // and a repair returning the same index.html must digest identically.
  const latest = new Map();
  for (const s of steps) {
    if (s.gate || ["qa", "security"].includes(s.owner)) continue;
    for (const a of s.artifactBodies || [])
      if (a?.content && !/(qa|security|test|verification)[-_ ]?report/i.test(a.name || ""))
        latest.set(a.name, hashOf(a.content));
  }
  const parts = [...latest].map(([name, h]) => `${name}:${h}`);
  return parts.length ? hashOf(parts.sort().join("|")) : null;
}

// After a gate-repair step completes with artifacts UNCHANGED from the
// pre-repair digest, the invalidated QA/security steps would re-verify
// identical bytes. Restore their recorded verdicts instead (the final
// deterministic gate still runs and will block/repair again if defects
// remain — restoring only skips the redundant model calls).
export function restoreUnchangedGateSteps(orch) {
  if (!orch?.gateRepairBaseDigest) return [];
  const repair = [...(orch.steps || [])].reverse().find((s) => s.gateRepair);
  if (!repair || repair.status !== "done") return [];
  if (artifactDigest(orch.steps) !== orch.gateRepairBaseDigest) return [];
  const restored = [];
  for (const s of orch.steps) {
    if (s.status !== "pending" || !s.rerunAfterGateRepair || !s.staleQaEvidence) continue;
    if (!(s.gate || ["qa", "security"].includes(s.owner))) continue;
    s.status = "done";
    s.summary = s.staleQaEvidence.summary;
    s.finishedAt = s.staleQaEvidence.finishedAt || s.finishedAt;
    s.error = null;
    s.gateVerdictReused = { digest: orch.gateRepairBaseDigest,
      reason: "artifact bytes unchanged by gate repair; prior verdict on identical bytes reused, final gate still applies" };
    restored.push(s.n);
  }
  if (restored.length) orch.gateRepairBaseDigest = null;
  return restored;
}
