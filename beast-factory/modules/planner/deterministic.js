// Deterministic structured fallback plan (split from backend.js; backend.js re-exports).
import { PLANNER_MODEL, PLAN_CAPS, cap, normSkills, isBuildRequest } from "./prompt.js";
import { leadFactoryFor } from "./validate.js";
import { classifyIntent, clarifyBrief } from "./intent.js";
import { isSimpleOnePageBuild } from "./fast-path.js";

export function deterministicPlan({ objective = "", factories = [], skills = [],
  used = "structured-fallback", fallbacks = [], requestedFactory = null } = {}) {
  const goal = cap(objective, PLAN_CAPS.goal) || "User task";
  const lead = leadFactoryFor(objective, factories, requestedFactory);
  const build = isBuildRequest(objective);
  const designy = /\b(design|ui|ux|look|style|beautiful|modern)\b/i.test(String(objective));
  const sensitive = /\b(password|payment|bank|login|auth|secret|personal data|nic|cnic)\b/i.test(String(objective));
  const skillNames = normSkills(skills).map((s) => s.name);
  const fastPath = isSimpleOnePageBuild(objective);
  if (fastPath) {
    // Speed: scope (deterministic) -> Code builds designed page in ONE
    // pass -> QA -> report (deterministic). Two model calls, not four:
    // no separate design-polish / complete-and-polish rounds.
    const steps = [
      { title: "Scope the task and success criteria", owner: "main-office",
        detail: `Main Office restates the task exactly as given ("${cap(objective, 300)}"), names the deliverable and constraints. Open questions are recorded as risks, not guessed.`,
        check: "Goal, deliverable and acceptance checks match the user's words." },
      { title: "Build the working artifact (code)", owner: "code",
        detail: `Code builds the complete one-page artifact for: ${cap(objective, 400)}. One pass, finished and designed: layout, typography, spacing, colours, mobile layout, working buttons/forms and edge cases are part of THIS step — no separate design or polish round follows. Complete runnable index.html in evidence; a spec/plan document alone is a failure.${skillNames.length ? ` Apply skills: ${skillNames.join(", ")}.` : ""}`,
        check: "A complete, designed, working one-page artifact exists (real file body), mobile and desktop." },
      { title: "Independent verification", owner: "qa",
        detail: "QA checks the page against the objective and acceptance checks: every requested section present, buttons/forms work, nothing placeholder. Failures go back for one repair round with the exact defect named.",
        check: "Every acceptance check passes, or the exact failing check is named for repair." },
      { title: "Report to Awais with evidence", owner: "main-office",
        detail: "Main Office reports shortly: what was delivered, evidence it works, skills applied, remaining risks. No claim without proof.",
        check: "Report names deliverable, evidence, skills applied and risks." },
    ].map((x, i) => ({ n: i + 1, ...x }));
    return { goal, summary: `${used === "mock" ? "[MOCK] " : ""}Fast-path one-page plan for: ${cap(objective, 300)}. Code builds the designed page in one pass, QA verifies, Main Office reports.${fallbacks.length ? ` Planner model unavailable (${fallbacks.map((f) => f.model).join(", ")} failed) — this deterministic plan was built in code, no model wrote it.` : ""}`,
      steps, checks: ["Deliverable matches the objective exactly as stated.",
        "Observable evidence proves the page works, not just a claim.",
        "No placeholder section; risks stated plainly."],
      risks: ["Brief may miss a detail — assumptions stated, not hidden."],
      skills: skillNames, intent: classifyIntent(objective), clarify: clarifyBrief(objective),
      fastPath: "simple-one-page",
      planner: { requested: PLANNER_MODEL, used, fallbacks, deterministic: true },
      createdAt: new Date().toISOString() };
  }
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
