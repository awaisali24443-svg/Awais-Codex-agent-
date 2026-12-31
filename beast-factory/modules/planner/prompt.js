// Hydrogen planner (2026-12-28): EVERY user task gets a long structured
// plan BEFORE its mission is created. Hydrogen is requested first; on
// error or an unparseable/invalid reply the ladder falls back to Helium,
// then 3.5 Flash Lite, then a deterministic structured plan built in code
// (no model call). Every attempt is recorded honestly in plan.planner —
// a fallback plan is never dressed up as a Hydrogen plan.
//
// callModel(modelId, prompt) -> text is INJECTED by the caller (server
// composition root wires the one global key + fetch; tests inject fakes).
// This module never reads env keys itself and never multiplies quota:
// the server records each real planner call in the one quota ledger.

export const PLANNER_MODEL = "hydrogen";
export const PLANNER_FALLBACKS = ["helium", "flash-lite-3-5"];
export const PLANNER_LADDER = [PLANNER_MODEL, ...PLANNER_FALLBACKS];

// Length caps: a plan is stored on the mission and injected into the
// worker prompt, so model output is bounded before it reaches either.
export const PLAN_CAPS = Object.freeze({
  goal: 500, summary: 2000, steps: 12, stepTitle: 160, stepDetail: 1200,
  stepCheck: 500, checks: 12, check: 500, risks: 10, risk: 500,
  skills: 6, skillName: 200, error: 300,
});

export const cap = (v, n) => String(v ?? "").trim().slice(0, n);
export const capList = (list, maxItems, maxChars) =>
  (Array.isArray(list) ? list : [])
    .map((x) => cap(typeof x === "string" ? x : x?.title || x?.check || x?.risk || x?.name || "", maxChars))
    .filter(Boolean).slice(0, maxItems);

// factories: [{slug, name, mission}] or plain slug strings.
// skills: [{name, purpose|what}] or plain name strings.
export const normFactories = (factories) => (Array.isArray(factories) ? factories : [])
  .map((f) => typeof f === "string" ? { slug: f, name: f, mission: "" }
    : { slug: f?.slug, name: f?.name || f?.slug, mission: f?.mission || f?.contract || "" })
  .filter((f) => typeof f.slug === "string" && f.slug);
export const normSkills = (skills) => (Array.isArray(skills) ? skills : [])
  .map((s) => typeof s === "string" ? { name: s, purpose: "" }
    : { name: s?.name, purpose: s?.purpose || s?.what || "" })
  .filter((s) => typeof s.name === "string" && s.name.trim())
  .map((s) => ({ name: cap(s.name, PLAN_CAPS.skillName), purpose: cap(s.purpose, 300) }))
  .slice(0, PLAN_CAPS.skills);

// Build requests (audit fix 2026-12-28): "build a website/app" MUST plan a
// real build-artifact step owned by code, lead owner code. A PRD/spec-only
// plan for a build request is a failure, whoever wrote the plan — prompt,
// validation repair and deterministic fallback all enforce it. Explicit
// doc-only asks ("PRD only", "no code") are not build requests.
export function isBuildRequest(objective) {
  const t = String(objective || "").toLowerCase();
  if (/\b(prd|spec|plan|roadmap|document) only\b|\bno code\b|\bdo not build\b|\bdon'?t build\b|\bjust (a |the )?(prd|spec|plan|roadmap)\b/.test(t)) return false;
  return /\b(build|create|make|develop|code|implement|launch)\b[^.]{0,60}\b(website|web ?site|web ?app|app|application|landing page|dashboard|shop|store|e-?commerce|tool|game|software|saas|platform|portal|blog|portfolio|calculator|tracker|system)\b/.test(t)
    || /\b(website|web ?app|landing page|dashboard)\b[^.]{0,40}\b(build|create|make|develop|code)\b/.test(t);
}
export const isBuildStep = (s) => s.owner === "code"
  && /\b(build|create|implement|develop|code|write|produce|deliver)\b/i.test(`${s.title} ${s.detail}`)
  && /\b(artifact|app|website|web ?site|html|file|code|page|dashboard|working|prototype|mvp)\b/i.test(`${s.title} ${s.detail}`);

// Local copy of fast-path test (fast-path.js imports this module, so
// importing it back would cycle). Keep regexes in sync with fast-path.js.
const isSimpleOnePage = (objective) => {
  const t = String(objective || "");
  return !/\b(dashboard|saas|e-?commerce|shop|store|login|log ?in|auth\w*|payment|checkout|database|multi-?page|cms|admin|api|real-?time|chat|game|crud|inventory|user accounts?|booking system|appointment system)\b/i.test(t)
    && /\b(one-?page|landing page|website|web ?site|web ?page|homepage|site)\b/i.test(t)
    && (isBuildRequest(t) || /\b(build|create|make|design|develop)\b/i.test(t));
};

export function buildPlannerPrompt({ objective, context = "", factories = [], skills = [], requestedFactory = null } = {}) {
  const facs = normFactories(factories);
  const sk = normSkills(skills);
  return [
    "You are Hydrogen, the planner for WAIS Studio (Awais Ali's studio of 10 specialist agents coordinated by Main Office).",
    "A user just gave ONE task. Before any specialist starts, you must write the complete plan for it.",
    "",
    `USER TASK: ${cap(objective, 4000)}`,
    ...(cap(context, 8000) ? [`USER CONTEXT (requirements/constraints the plan must honour): ${cap(context, 8000)}`] : []),
    ...(requestedFactory && requestedFactory !== "main-office"
      ? [`The user submitted this from the ${requestedFactory} specialist: prefer ${requestedFactory} as lead unless the task clearly belongs to another specialist.`] : []),
    "",
    "SPECIALISTS (step owners MUST be exactly one of these slugs, nothing else):",
    ...facs.map((f) => `- ${f.slug} (${f.name})${f.mission ? `: ${cap(f.mission, 300)}` : ""}`),
    ...(sk.length ? ["", "SKILLS SELECTED FOR THIS TASK (apply them in the plan, list them back in skills):",
      ...sk.map((s) => `- ${s.name}${s.purpose ? `: ${s.purpose}` : ""}`)] : []),
    "",
    "Write a comprehensive, concrete plan — not a sketch, but concise enough to return fast. Requirements:",
    "- " + (isSimpleOnePage(objective) ? "3 to 4 steps (fast path above)" : "5 to 8 steps") + ", in execution order. Each step: a short title, ONE owner slug from the list above, a detail of 2-3 concrete sentences (exactly what that specialist does, with what inputs, producing what output — no vague filler), one observable check that proves the step is done, and dependsOn: array of earlier step numbers (1-based) whose output this step needs. Steps that only need the brief (independent research/design) get dependsOn [] or only the scope step, so Main Office can run them in parallel; build/verify/report steps depend on the work they consume.",
    "- Route work to the right specialists: Main Office only coordinates, scopes and reports; specialist work belongs to the specialist who owns it. The first non-main-office step owner becomes the mission's lead factory, so order steps so the true lead comes first among specialists.",
    ...(isSimpleOnePage(objective) ? [
      "- FAST PATH (simple one-page site): 3 to 4 steps TOTAL. Main Office scope, ONE code build step that includes design/polish/edge cases in the same pass, QA verify, Main Office report. NO separate design, polish or complete-and-polish steps — they add whole model calls for no new information.",
    ] : []),
    ...(isBuildRequest(objective) ? [
      "- BUILD RULE (this is a build request): the plan MUST include a build-artifact step owned by \"code\" that produces the actual working artifact (complete files, e.g. index.html / the app), and \"code\" MUST be the first non-main-office step owner (the lead). A PRD/spec/plan-only plan is a FAILURE. A design step may follow the code build step for polish, never replace it or lead it.",
    ] : []),
    "- summary: one short paragraph (what will be delivered, approach, order of work, how quality is proven).",
    "- checks: the final acceptance checks for the whole task, each observable/verifiable, not opinions.",
    "- risks: real risks, unknowns, missing inputs and how the plan handles each. Never invent facts, prices, dates or capabilities; flag what must be verified.",
    "- skills: the selected skill names above that the plan actually uses.",
    "",
    'Reply with ONLY a JSON object, no markdown fence, no prose: {"goal":"...","summary":"...","steps":[{"title":"...","owner":"slug","detail":"...","check":"..."}],"checks":["..."],"risks":["..."],"skills":["..."]}',
  ].join("\n");
}
