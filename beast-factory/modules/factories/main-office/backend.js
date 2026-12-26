// Main Office — factory backend. Shared runtime does the work; execution is
// injected by the composition root. No sibling factory imports, ever.
import FACTORY from "./data.js";
import { createFactoryBackend } from "../_runtime.js";
export { FACTORY };
const backend = createFactoryBackend(FACTORY);
export const { selectSkills, resolveModel, buildContextPack, buildPrompt, run } = backend;
export default backend;

// Main Office only: brief validation + dispatch + report collection.
// Dispatch is INJECTED by the composition root — this module never imports
// a sibling factory (factories do not talk to each other; Main Office joins).
export function validateBrief(brief = {}) {
  const errors = [];
  if (typeof brief.title !== "string" || !brief.title.trim()) errors.push("title is required");
  if (typeof brief.objective !== "string" || !brief.objective.trim()) errors.push("objective is required");
  return { ok: errors.length === 0, errors };
}
export async function dispatch(brief, { createMission, runMission } = {}) {
  const v = validateBrief(brief);
  if (!v.ok) throw new Error(`fuzzy brief rejected: ${v.errors.join("; ")}`);
  if (typeof createMission !== "function") throw new Error("dispatch requires injected createMission");
  const created = createMission(brief);
  return runMission ? runMission(created.mission ?? created) : created;
}
export function collectReports(store) {
  const byFactory = {};
  for (const m of store.all("missions")) {
    byFactory[m.factory] ??= { total:0, queued:0, running:0, verify:0, done:0, blocked:0, failed:0 };
    byFactory[m.factory].total++; if (byFactory[m.factory][m.status] != null) byFactory[m.factory][m.status]++;
  }
  return { factories: byFactory, missions: store.all("missions").length };
}
