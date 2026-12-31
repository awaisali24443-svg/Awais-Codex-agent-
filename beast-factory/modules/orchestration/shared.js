// Split mechanically from backend.js/gaps.js/better.js (modularization M6, zero behavior change).
// Shared caps/helpers used across the orchestration submodules.

import { createHash } from "node:crypto";
import { AUTONOMY_CAPS } from "../reliability/backend.js";

export const cap = (v, n) => String(v ?? "").trim().slice(0, n);

export const now = () => new Date().toISOString();

export const hashOf = (v) => createHash("sha256").update(String(v ?? "")).digest("hex").slice(0, 16);

export const ORCH_CAPS = Object.freeze({
  maxParallel: Math.min(3, AUTONOMY_CAPS.maxParallel), // waves, incl. root lease
  maxSteps: 12,
  repairCap: 2,          // repair rounds per step, then visible block
  maxModelCalls: 25,     // whole orchestration, children+repairs combined
  handoffChars: 12000,
});
