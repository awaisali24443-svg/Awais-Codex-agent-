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
import { modelById, apiModelFor } from "../models/backend.js";
import { redactSecrets } from "../security/backend.js";
import { streamGemini } from "../thinking/backend.js";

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

const cap = (v, n) => String(v ?? "").trim().slice(0, n);
const capList = (list, maxItems, maxChars) =>
  (Array.isArray(list) ? list : [])
    .map((x) => cap(typeof x === "string" ? x : x?.title || x?.check || x?.risk || x?.name || "", maxChars))
    .filter(Boolean).slice(0, maxItems);

// factories: [{slug, name, mission}] or plain slug strings.
// skills: [{name, purpose|what}] or plain name strings.
const normFactories = (factories) => (Array.isArray(factories) ? factories : [])
  .map((f) => typeof f === "string" ? { slug: f, name: f, mission: "" }
    : { slug: f?.slug, name: f?.name || f?.slug, mission: f?.mission || f?.contract || "" })
  .filter((f) => typeof f.slug === "string" && f.slug);
const normSkills = (skills) => (Array.isArray(skills) ? skills : [])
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
const isBuildStep = (s) => s.owner === "code"
  && /\b(build|create|implement|develop|code|write|produce|deliver)\b/i.test(`${s.title} ${s.detail}`)
  && /\b(artifact|app|website|web ?site|html|file|code|page|dashboard|working|prototype|mvp)\b/i.test(`${s.title} ${s.detail}`);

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
    "- 5 to 8 steps, in execution order. Each step: a short title, ONE owner slug from the list above, a detail of 2-3 concrete sentences (exactly what that specialist does, with what inputs, producing what output — no vague filler), one observable check that proves the step is done, and dependsOn: array of earlier step numbers (1-based) whose output this step needs. Steps that only need the brief (independent research/design) get dependsOn [] or only the scope step, so Main Office can run them in parallel; build/verify/report steps depend on the work they consume.",
    "- Route work to the right specialists: Main Office only coordinates, scopes and reports; specialist work belongs to the specialist who owns it. The first non-main-office step owner becomes the mission's lead factory, so order steps so the true lead comes first among specialists.",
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
      const out = { n: i + 1, ...rest, check: s.check || `Step ${i + 1} output exists and matches its detail.` };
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

export function deterministicPlan({ objective = "", factories = [], skills = [],
  used = "structured-fallback", fallbacks = [], requestedFactory = null } = {}) {
  const goal = cap(objective, PLAN_CAPS.goal) || "User task";
  const lead = leadFactoryFor(objective, factories, requestedFactory);
  const build = isBuildRequest(objective);
  const designy = /\b(design|ui|ux|look|style|beautiful|modern)\b/i.test(String(objective));
  const sensitive = /\b(password|payment|bank|login|auth|secret|personal data|nic|cnic)\b/i.test(String(objective));
  const skillNames = normSkills(skills).map((s) => s.name);
  const steps = [
    { title: "Scope the task and success criteria", owner: "main-office",
      detail: `Main Office restates the task exactly as given ("${cap(objective, 300)}"), names the deliverable, the constraints already stated, and anything missing that would change the work. No specialist work starts on a fuzzy brief; open questions are recorded as risks, not guessed.`,
      check: "Goal, deliverable and acceptance checks are written down and match the user's words." },
    { title: build ? "Build the working artifact (code)" : lead === "main-office" ? "Do the core work" : `Core work by ${lead}`, owner: lead,
      detail: build
        ? `Code builds the actual working artifact for: ${cap(objective, 400)}. Complete, runnable files (e.g. index.html or the app source) delivered as artifact bodies in evidence — a PRD/spec/plan document alone is a failure. Work is done completely in one pass using the selected skills${skillNames.length ? ` (${skillNames.join(", ")})` : ""}, with assumptions stated where the brief was silent.`
        : `${lead === "main-office" ? "Main Office" : `The ${lead} specialist`} does the central work for: ${cap(objective, 400)}. Work is done completely in one pass using the selected skills${skillNames.length ? ` (${skillNames.join(", ")})` : ""}, producing a concrete deliverable (not a promise), with assumptions stated where the brief was silent.`,
      check: build ? "A complete working artifact exists (real file bodies), not only a document about building it."
        : "A concrete deliverable exists that addresses every part of the objective." },
    ...(build && designy ? [{ title: "Design polish on the built artifact", owner: "design",
      detail: "Design improves layout, typography, spacing and visual hierarchy of the artifact code already built, keeping it working. Polish follows the build — it never replaces or delays the working artifact.",
      check: "Built artifact still works and looks deliberate on mobile and desktop widths." }] : []),
    { title: "Complete, polish and handle edge cases", owner: lead,
      detail: "Finish the remaining parts of the objective, handle the obvious edge cases and failure modes, and remove anything half-done or placeholder. If a part cannot be done, say exactly which part and why instead of hiding it.",
      check: "No placeholder or unfinished section remains; limits are stated plainly." },
    { title: "Independent verification", owner: lead === "qa" ? "main-office" : "qa",
      detail: "Check the deliverable against the objective and the acceptance checks from a fresh angle: does it do what was asked, are claims supported by observable evidence, and what breaks first? Failures go back for one repair round with the exact defect named.",
      check: "Every acceptance check passes, or the exact failing check is named for repair." },
    ...(sensitive ? [{ title: "Security and privacy review", owner: "security",
      detail: "Review anything touching credentials, payments or personal data: secrets never leave the server, inputs are validated, and no sensitive value is stored or shown beyond its need.",
      check: "No secret or personal value is exposed in output, logs or storage." }] : []),
    { title: "Report to Awais with evidence", owner: "main-office",
      detail: "Main Office reports shortly: what was delivered, the evidence it works, which skills were applied and how, remaining risks, and the one next step if any. No claim without proof.",
      check: "Report names deliverable, evidence, skills applied and risks." },
  ].map((s, i) => ({ n: i + 1, ...s }));
  return {
    goal,
    summary: `${used === "mock" ? "[MOCK] " : ""}Structured plan for: ${cap(objective, 300)}. ` +
      `Lead specialist: ${lead}. Main Office scopes first, ${lead} does the core work completely, ` +
      `${lead === "qa" ? "Main Office" : "QA"} verifies against the acceptance checks, then Main Office reports with evidence.` +
      (fallbacks.length ? ` Planner model unavailable (${fallbacks.map((f) => f.model).join(", ")} failed) — this deterministic plan was built in code, no model wrote it.` : ""),
    steps,
    checks: [
      "Deliverable matches the objective exactly as the user stated it.",
      "Observable evidence proves the result (output, test, or artifact), not just a claim.",
      "Selected skills were applied and reported with how each changed the output.",
      "Risks and anything not done are stated plainly.",
    ],
    risks: [
      "Brief may be missing a detail that changes the work — assumptions are stated, not hidden.",
      ...(fallbacks.length ? ["Planner model call failed; plan is the deterministic fallback, so routing is keyword-based."] : []),
      "Scope creep: anything beyond the stated objective is a new task, not silent extra work.",
    ],
    skills: skillNames,
    intent: classifyIntent(objective), clarify: clarifyBrief(objective),
    planner: { requested: PLANNER_MODEL, used, fallbacks, deterministic: true },
    createdAt: new Date().toISOString(),
  };
}

// Auth/validation failures (401/403/400) will fail identically on every
// ladder model (same key, same prompt shape) — retrying only burns quota
// and time. Stop the ladder immediately; deterministic plan, honestly labelled.
export const isNonRetryablePlannerError = (e) => {
  const status = e?.status || Number(String(e?.message || "").match(/Gemini API (\d{3})\b/)?.[1]) || null;
  return [400, 401, 403].includes(status);
};
// planTask: Hydrogen first, ladder on error/unparseable, deterministic last.
// fallbacks[] records each failed attempt {model, error} in order.
// onAttempt(modelId, ok, error) fires per real attempt (breaker recording).
export const isTransientPlannerError = (e) => {
  const status = e?.status || Number(String(e?.message || "").match(/Gemini API (\d{3})\b/)?.[1]) || null;
  const msg = String(e?.message || e || "");
  if (/PerDay|per[- ]day/i.test(msg) || /PerDay/i.test(e?.quotaId || "")) return false;
  return status === 503 || status === 429 || e?.name === "TimeoutError" || e?.name === "AbortError"
    || /high demand|\bUNAVAILABLE\b|overloaded|planner timeout|timed out/i.test(msg);
};
const plannerSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function planTask({ objective, context = "", factories = [], skills = [], callModel, requestedFactory = null, onAttempt = null, maxModelCalls = 6, sleepImpl = plannerSleep, random = Math.random, ladder: ladderOverride = null } = {}) {
  const fallbacks = [];
  if (typeof callModel !== "function") {
    return deterministicPlan({ objective, factories, skills, requestedFactory,
      fallbacks: [{ model: PLANNER_MODEL, error: "no model caller configured" }] });
  }
  const prompt = buildPlannerPrompt({ objective, context, factories, skills, requestedFactory });
  const ladder = (Array.isArray(ladderOverride) && ladderOverride.length ? ladderOverride : PLANNER_LADDER).slice(0, Math.max(1, maxModelCalls));
  let attempts = 0;
  const attempt = async (modelId) => {
    attempts++;
    const text = await callModel(modelId, prompt);
    const plan = parsePlan(text, { objective, factories, skills, requestedFactory });
    try { onAttempt?.(modelId, true, null); } catch {}
    return { ...plan, intent: classifyIntent(objective), clarify: clarifyBrief(objective),
      planner: { requested: PLANNER_MODEL, used: modelId, fallbacks, deterministic: false },
      createdAt: new Date().toISOString() };
  };
  for (let i = 0; i < ladder.length; i++) {
    const modelId = ladder[i];
    try { return await attempt(modelId); }
    catch (e) {
      try { onAttempt?.(modelId, false, e); } catch {}
      fallbacks.push({ model: modelId,
        error: cap(redactSecrets(e?.message || e), PLAN_CAPS.error) || "planner call failed" });
      if (e?.plannerFatal || isNonRetryablePlannerError(e)) break;
      // Gemini 503/timeout is transient: bounded exponential backoff +
      // jitter before the next ladder model, never an instant hammer and
      // never an unbounded retry loop inside the serverless window.
      if (isTransientPlannerError(e) && i < ladder.length - 1)
        await sleepImpl(Math.min(4000, 1000 * (2 ** i)) + Math.floor(random() * 500));
    }
  }
  // One last bounded retry of the fast model after backoff when every
  // ladder failure was transient (503 storm) and call budget remains.
  if (fallbacks.length && fallbacks.length === ladder.length
      && attempts < Math.max(1, maxModelCalls)
      && fallbacks.every((f) => isTransientPlannerError({ message: f.error }))) {
    await sleepImpl(3000 + Math.floor(random() * 1000));
    try { return await attempt(ladder[ladder.length - 1]); }
    catch (e) {
      try { onAttempt?.(ladder[ladder.length - 1], false, e); } catch {}
      fallbacks.push({ model: ladder[ladder.length - 1],
        error: cap(redactSecrets(e?.message || e), PLAN_CAPS.error) || "planner retry failed" });
    }
  }
  return deterministicPlan({ objective, factories, skills, fallbacks, requestedFactory });
}

// Per-attempt timeout budget (live 2026-12-30): Hydrogen and Helium each
// burned ~30s/23s and Flash-Lite never got a turn ("time budget
// exhausted"). Reserve time for every later ladder model so the fast
// fallback is always actually attempted inside the 55s window.
// HIGH thinking stays (owner order): Hydrogen gets the big window and
// streams thought summaries live; idle timeout resets per chunk, so a
// visibly-thinking model is not cut off. Ladder still fits 55s.
export const PLANNER_ATTEMPT_TIMEOUT_MS = Object.freeze({
  hydrogen: 30000, helium: 12000, "flash-lite-3-5": 10000,
});
export function plannerTimeoutMs(modelId, remainingMs) {
  const idx = PLANNER_LADDER.indexOf(modelId);
  const later = idx >= 0 ? PLANNER_LADDER.slice(idx + 1) : [];
  const reserve = later.reduce((n, id) => n + (PLANNER_ATTEMPT_TIMEOUT_MS[id] || 12000) + 1000, 0);
  const cap = PLANNER_ATTEMPT_TIMEOUT_MS[modelId] || 15000;
  return Math.max(0, Math.min(cap, remainingMs - reserve - 2000));
}

// Raw generateContent call for the planner (server passes the ONE global
// key + fetchImpl). Model id is a catalogue key, resolved to its API model
// here — a client-supplied model string never reaches the API.
export async function callPlannerModel({ apiKey, modelId, prompt, fetchImpl = fetch,
  env = process.env, timeoutMs = 35000, onThought = null } = {}) {
  const entry = modelById(modelId);
  if (!entry || !entry.callable) throw new Error(`unknown planner model: ${modelId}`);
  const apiModel = apiModelFor(entry, env);
  try {
    const { text } = await streamGemini({ apiKey, model: apiModel, prompt, fetchImpl,
      timeoutMs: Math.max(1000, Math.min(50000, timeoutMs)), onThought,
      generationConfig: { responseMimeType: "application/json", maxOutputTokens: 6000 } });
    return text;
  } catch (e) {
    if (e?.name === "TimeoutError")
      throw new Error(`planner timeout: ${apiModel} did not reply within ${timeoutMs}ms (client abort, no HTTP status — not a quota/key rejection)`);
    throw e;
  }
}

// ---- intent router + fuzzy brief handling (sprint P4) ---------------------
// build -> Code, research -> Research, planning -> PRD (architect),
// design/video/study/security/deploy/qa by keyword, else Main Office.
export function classifyIntent(objective) {
  const t = String(objective || "");
  if (isBuildRequest(t)) return { intent: "build", lead: "code", deliverable: "working artifact (real file bodies)" };
  if (/\b(prd|product requirements|spec document|roadmap|plan for|planning)\b/i.test(t))
    return { intent: "planning", lead: "architect", deliverable: "PRD / plan document" };
  if (/\b(research|compare|comparison|investigate|find out|sources?|which is better|market)\b/i.test(t))
    return { intent: "research", lead: "research", deliverable: "sourced research report" };
  const lead = leadFactoryFor(t, [], null);
  return { intent: lead === "main-office" ? "general" : lead, lead,
    deliverable: lead === "main-office" ? "completed task with evidence" : `${lead} deliverable` };
}
// Fuzzy brief: at most 3 clarifying questions, then proceed on stated
// assumptions — never block forever on questions.
export function clarifyBrief(objective) {
  const t = String(objective || "").trim();
  const questions = [], assumptions = [];
  if (t.length < 40) { questions.push("What exactly should the final result be?"); assumptions.push("Deliver the most direct interpretation of the brief."); }
  if (isBuildRequest(t) && !/\b(for|audience|users?|customers?|client)\b/i.test(t)) {
    questions.push("Who is it for?"); assumptions.push("Built for a general user, mobile-first."); }
  if (!/\b(urdu|english|language)\b/i.test(t) && /\b(website|app|page|content|post)\b/i.test(t)) {
    questions.push("Which language: Urdu, English, or both?"); assumptions.push("English UI unless the brief implies otherwise."); }
  if (!/\b(budget|price|free|paid|rs\.?|pkr|\$)\b/i.test(t) && /\b(shop|store|sell|buy|business)\b/i.test(t)) {
    questions.push("Any budget or price limits?"); assumptions.push("Free/low-cost route, prices marked demo until confirmed."); }
  return { fuzzy: questions.length > 0, questions: questions.slice(0, 3), assumptions: assumptions.slice(0, 3),
    proceed: true, note: "Max 3 questions; work proceeds on the stated assumptions if unanswered." };
}
export const STANDARD_BRIEFS = Object.freeze([
  { name: "landing-page", objective: "Build a landing page website for a tailoring shop with services, prices and WhatsApp order button" },
  { name: "research-compare", objective: "Research and compare the best budget phones in Pakistan with sources" },
  { name: "prd", objective: "Write a PRD and roadmap plan for a clinic appointment app" },
  { name: "fuzzy-build", objective: "Make an app" },
  { name: "design-poster", objective: "Design a poster layout for a school expo" },
]);
