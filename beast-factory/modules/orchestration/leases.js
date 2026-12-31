// Split mechanically from gaps.js (modularization M6, zero behavior change).
// File globs/locks, wave selection, file leases + hash OCC.

import { AGENT_PERMISSIONS } from "./contracts.js";

// ---- P0 file locks / integration owner --------------------------------------
export function fileGlobsFor(step) {
  if (step.owner === "code") return ["index.html", "app/**", "src/**"];
  if (step.owner === "design") return ["design/**", "*.css"];
  if (["research", "study", "qa", "security", "architect"].includes(step.owner)) return []; // read-only
  return [`${step.owner}/**`];
}
const globOverlap = (a, b) => a === b || a.replace("/**", "") === b.replace("/**", "")
  || a.startsWith(b.replace("/**", "/")) || b.startsWith(a.replace("/**", "/"));
export function selectWave(ready, capN) {
  const wave = [], locked = [];
  for (const s of ready) {
    if (wave.length >= capN) break;
    const globs = s.fileGlobs || fileGlobsFor(s);
    if (globs.some((g) => locked.some((l) => globOverlap(g, l)))) continue; // serialise conflict
    wave.push(s); locked.push(...globs);
  }
  return wave.length ? wave : ready.slice(0, 1);
}
export const integrationOwner = (steps) =>
  steps.find((s) => s.owner === "code")?.owner || "main-office";

// ---- Exhaustive study fold-in (2026-12-30 second report) -------------------
// Single-writer writes, parallel reads: at most ONE write-artifact step per
// wave; read-only steps (research/qa/security/study) may run beside it.
export const isWriter = (s) => (AGENT_PERMISSIONS[s.owner] || []).includes("write-artifact");
export function selectWaveSingleWriter(ready, capN) {
  const wave = selectWave(ready, Math.max(capN, ready.length));
  const out = []; let writer = false;
  for (const s of wave) {
    if (out.length >= capN) break;
    if (isWriter(s)) { if (writer) continue; writer = true; }
    out.push(s);
  }
  return out.length ? out : ready.slice(0, 1);
}
// File leases + hash OCC: write fails if base changed, never last-write-wins.
export function acquireLease(orch, step, ttlMs = 120000, nowMs = Date.now()) {
  orch.leases = (orch.leases || []).filter((l) => l.expiresAt > nowMs && l.step !== step.n);
  for (const g of step.fileGlobs || []) {
    const holder = orch.leases.find((l) => globOverlap(g, l.glob));
    if (holder) {
      // Structured waiting result (never a bare failure the supervisor
      // recomputes immediately in a busy loop): caller pauses with
      // nextResumeAt/backoff until the holder releases or expires.
      const retryAfterMs = Math.min(60000, Math.max(1000, (holder.expiresAt || nowMs) - nowMs));
      return { ok: false, waiting: true, reason: "file_lease_wait",
        detail: `file lease held for ${g} by step ${holder.step} (${holder.owner || "unknown"}) — waiting for release/expiry, no attempt or quota spent; retry in ~${Math.ceil(retryAfterMs / 1000)}s`,
        glob: g, holderStep: holder.step, holderOwner: holder.owner || null,
        retryAfterMs, delayMs: retryAfterMs };
    }
  }
  for (const g of step.fileGlobs || []) orch.leases.push({ glob: g, step: step.n, owner: step.owner, expiresAt: nowMs + ttlMs });
  return { ok: true, leases: (step.fileGlobs || []).length };
}
export const releaseLeases = (orch, step) => { orch.leases = (orch.leases || []).filter((l) => l.step !== step.n); };
export function occCheck(baseHash, currentHash) {
  return !baseHash || baseHash === currentHash
    ? { ok: true }
    : { ok: false, reason: `OCC conflict: base ${baseHash} != current ${currentHash} — rebase/re-plan, never last-write-wins` };
}
