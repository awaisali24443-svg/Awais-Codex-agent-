// Plan extraction/validation + lead routing (split from backend.js; backend.js re-exports).
import { PLAN_CAPS, cap, capList, normFactories, normSkills, isBuildRequest, isBuildStep } from "./prompt.js";
import { isSimpleOnePageBuild } from "./fast-path.js";
// Extract the first balanced JSON object from a model reply (fences/prose
// tolerated). Never invents missing fields — validation decides.
function extractJsonObject(text) {
  const s = String(text || "").replace(/^\uFEFF/, "").trim()
    .replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  if (!s) return null;
  try { const v = JSON.parse(s); if (v && typeof v === "object" && !Array.isArray(v)) return v; } catch {}
  for (let start = s.indexOf("{"); start >= 0; start = s.indexOf("{", start + 1)) {
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (esc) { esc = false; continue; }
      if (c === "\\" && inStr) { esc = true; continue; }
      if (c === '"') inStr = !inStr;
      else if (!inStr && c === "{") depth++;
      else if (!inStr && c === "}" && --depth === 0) { end = i; break; }
    }
    if (end < 0) continue;
    try {
      const v = JSON.parse(s.slice(start, end + 1));
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {}
  }
  return null;
}

// Validate + normalize a parsed plan. Throws (caller falls back) when the
// reply is not a usable plan: fewer than 3 real steps. Invalid owners are
// rerouted to main-office, never trusted. All lengths capped.
export function validatePlan(raw, { objective = "", factories = [], skills = [], requestedFactory = null } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("planner reply was not a JSON plan object");
  const slugs = new Set(normFactories(factories).map((f) => f.slug));
  const fallbackOwner = slugs.has("main-office") ? "main-office" : [...slugs][0] || "main-office";
  // dependsOn refers to ORIGINAL 1-based positions. Filtering unusable
  // steps, slicing, and the build-step insert/move below all renumber —
  // remap through step identity each time, or a step ends up depending
  // on itself / a later step (orchestration deadlock/wrong handoff).
  const renumber = (list) => {
    const pos = new Map(list.map((s, i) => [s._orig, i + 1]));
    return list.map((s, i) => {
      const { _orig, dependsOn, ...rest } = s;
      const out = { ...rest, n: i + 1, check: s.check || `Step ${i + 1} output exists and matches its detail.` }; // n after rest: trimmed plans must renumber, not keep old positions
      // Keep dependsOn in _orig space until the final strip converts it;
      // drop deps on filtered-out or now-later steps.
      if (Array.isArray(dependsOn))
        out.dependsOn = [...new Set(dependsOn.filter((d) => pos.get(d) >= 1 && pos.get(d) < i + 1))];
      return { ...out, _orig };
    });
  };
  let steps = renumber((Array.isArray(raw.steps) ? raw.steps : [])
    .map((s, i) => ({
      _orig: i + 1,
      title: cap(s?.title, PLAN_CAPS.stepTitle),
      owner: slugs.has(s?.owner) ? s.owner : fallbackOwner,
      detail: cap(s?.detail, PLAN_CAPS.stepDetail),
      check: cap(s?.check, PLAN_CAPS.stepCheck),
      ...(Array.isArray(s?.dependsOn) ? { dependsOn: [...new Set(s.dependsOn.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d < i + 1))] } : {}),
    }))
    .filter((s) => s.title && s.detail)
    .slice(0, PLAN_CAPS.steps));
  if (steps.length < 3)
    throw new Error(`planner reply had ${steps.length} usable step(s), need at least 3`);
  const wantedSkills = normSkills(skills).map((s) => s.name);
  const modelSkills = capList(raw.skills, PLAN_CAPS.skills, PLAN_CAPS.skillName);
  // Selected skills are system truth: keep the model's subset of them, or
  // the full selected set when the model named none/invented names.
  const planSkills = wantedSkills.length
    ? (modelSkills.filter((n) => wantedSkills.includes(n)).length
      ? modelSkills.filter((n) => wantedSkills.includes(n)) : wantedSkills)
    : modelSkills;
  const checks = capList(raw.checks, PLAN_CAPS.checks, PLAN_CAPS.check);
  // Build-rule repair: a model plan for a build request with no code
  // build-artifact step, or led by a non-code specialist, is fixed in
  // code (insert/move the code build step to lead) instead of burning
  // the fallback ladder — and flagged honestly on the plan.
  let buildArtifactEnforced = false;
  if (isBuildRequest(objective) && slugs.has("code")) {
    const leadIdx = steps.findIndex((s) => s.owner !== "main-office");
    const buildIdx = steps.findIndex(isBuildStep);
    if (buildIdx < 0) {
      const insertAt = leadIdx >= 0 ? leadIdx : steps.length;
      steps.splice(insertAt, 0, {
        _orig: 0, dependsOn: insertAt > 0 ? [steps[insertAt - 1]._orig] : [],
        title: "Build the working artifact (code)", owner: "code",
        detail: `Code builds the actual working artifact for: ${cap(objective, 400)}. Complete, runnable files (e.g. index.html or the app source) delivered as artifact bodies — not a PRD, spec or plan document. Design polish may follow, but the build itself is code-owned and leads.`,
        check: "A complete working artifact exists (real file bodies), not only a document about building it.",
      });
      buildArtifactEnforced = true;
    } else if (leadIdx >= 0 && steps[leadIdx].owner !== "code") {
      const [buildStep] = steps.splice(buildIdx, 1);
      steps.splice(leadIdx, 0, buildStep); // code leads; design/spec steps follow
      buildArtifactEnforced = true;
    }
    if (buildArtifactEnforced)
      steps = renumber(steps.slice(0, PLAN_CAPS.steps));
  }
  // Fast path enforcement: planner sometimes ignores the 3-4 step rule
  // and adds design/polish rounds. On a simple one-page build those are
  // whole extra model calls; Code's build step already includes design.
  let fastPathTrimmed = 0;
  if (isSimpleOnePageBuild(objective) && steps.some((x) => x.owner === "code")) {
    const kept = steps.filter((x) => x.owner !== "design"
      && !/\b(polish|complete,? polish|edge cases|design polish)\b/i.test(x.title));
    if (kept.length >= 3 && kept.some((x) => x.owner === "code")) {
      fastPathTrimmed = steps.length - kept.length;
      if (fastPathTrimmed) steps = renumber(kept);
    }
  }
  { const pos = new Map(steps.map((s, i) => [s._orig, i + 1]));
    steps = steps.map(({ _orig, dependsOn, ...s }) => Array.isArray(dependsOn)
      ? { ...s, dependsOn: [...new Set(dependsOn.map((d) => pos.get(d)).filter((d) => d >= 1 && d < s.n))] } : s); }
  // Requested-specialist repair: an all-main-office plan for a task the
  // user gave a named specialist routes its core step to that specialist
  // (generic objective, no clearer owner) instead of stranding it.
  if (!steps.some((x) => x.owner !== "main-office")
    && requestedFactory && requestedFactory !== "main-office" && slugs.has(requestedFactory)) {
    const coreIdx = steps.length > 1 ? 1 : 0;
    steps = steps.map((x, i) => i === coreIdx ? { ...x, owner: requestedFactory } : x);
  }
  return {
    ...(buildArtifactEnforced ? { buildArtifactEnforced: true } : {}),
    ...(fastPathTrimmed ? { fastPath: "simple-one-page", fastPathTrimmed } : {}),
    goal: cap(raw.goal, PLAN_CAPS.goal) || cap(objective, PLAN_CAPS.goal),
    summary: cap(raw.summary, PLAN_CAPS.summary) ||
      `Plan for: ${cap(objective, 300)} (${steps.length} steps, lead: ${steps.find((s) => s.owner !== "main-office")?.owner || "main-office"}).`,
    steps,
    checks: checks.length ? checks : steps.map((s) => s.check).slice(0, PLAN_CAPS.checks),
    risks: capList(raw.risks, PLAN_CAPS.risks, PLAN_CAPS.risk),
    skills: planSkills,
  };
}

export function parsePlan(text, ctx = {}) {
  const raw = extractJsonObject(text);
  if (!raw) throw new Error("planner reply was not parseable JSON");
  return validatePlan(raw, ctx);
}

// ---- deterministic structured fallback (no model call) --------------------
// Keyword routing picks the lead specialist; Main Office scopes/reports,
// QA verifies. Honest label: planner.used says exactly what produced it
// ("structured-fallback", or "mock" in mock mode).
const LEAD_ROUTES = [
  ["security", /\b(security|vulnerabilit\w*|penetration|auth audit|owasp|encryption review)\b/i],
  ["deploy", /\b(deploy\w*|publish\w*|hosting|vercel|go live|release to production)\b/i],
  ["video", /\b(video|reel|shorts|thumbnail|youtube|tiktok|animation)\b/i],
  ["study", /\b(study|exam|quiz|flashcards?|learn|revise|homework|lecture)\b/i],
  ["design", /\b(design|logo|poster|ui|ux|layout|branding|banner|mockup)\b/i],
  ["qa", /\b(test plan|qa|regression|test cases?|verify the|check for bugs)\b/i],
  ["research", /\b(research|compare|comparison|find out|investigate|sources?|market|price check|which is better)\b/i],
  ["code", /\b(build|code|coding|app|website|web ?site|api|database|bug|fix|feature|software|script|program\w*|saas|dashboard)\b/i],
  ["architect", /\b(architect\w*|system design|roadmap|strategy|blueprint)\b/i],
];
export function leadFactoryFor(objective, factories = [], requestedFactory = null) {
  const slugs = new Set(normFactories(factories).map((f) => f.slug));
  const text = String(objective || "");
  // Build requests lead with code even when design/security words appear.
  if (isBuildRequest(text) && (!slugs.size || slugs.has("code"))) return "code";
  for (const [slug, re] of LEAD_ROUTES)
    if (re.test(text) && (!slugs.size || slugs.has(slug))) return slug;
  // No clear keyword owner: the specialist the user chose leads.
  if (requestedFactory && (!slugs.size || slugs.has(requestedFactory))) return requestedFactory;
  return "main-office";
}
