// Skills applied (Awais, 2026-12-24): every mission runs WITH its factory's
// skills, and evidence must prove they were applied. Selection is
// deterministic code (no model call). Since 2026-12-28 selection is
// RELEVANCE-RANKED against the mission objective and ALWAYS returns the
// top 3 eligible skills when the catalogue has any: token overlap with the
// skill's name/what/why scores, adopted markings get a large boost, the
// research starter pack a smaller one, rejected skills are never injected.
// Only catalogue guidance is injected — external skill code is never
// fetched or run.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const SKILLS_DATA = JSON.parse(readFileSync(join(root, "data/skills.json"), "utf8"));

// Starter pack lives in each factory module's data.js (starterSkills);
// registry composes it. Names match data/skills.json catalogue exactly.
import { STARTER_SKILLS } from "../factories/registry.js";
export { STARTER_SKILLS };

export const skillsForFactory = (factory) => SKILLS_DATA.skills.filter((s) => s.factory === factory);
export const isStarter = (skill) => (STARTER_SKILLS[skill.factory] || []).includes(skill.name);

export const SKILLS_TOP_N = 3;
const ADOPTED_BOOST = 50; // owner's adopted marking beats relevance
const STARTER_BOOST = 15; // starter pack wins generic/single-token objectives (max 10), multi-token relevance can overtake it
const STOPWORDS = new Set(["the", "and", "for", "with", "that", "this", "from", "into", "your", "you",
  "are", "was", "will", "can", "all", "any", "one", "two", "make", "made", "use", "using", "used",
  "please", "want", "need", "task", "work", "get", "got", "how", "what", "when", "then", "than",
  "its", "it", "in", "on", "of", "to", "a", "an", "is", "be", "by", "or", "as", "at", "my", "me", "i"]);
const tokens = (text) => new Set(String(text || "").toLowerCase()
  .split(/[^a-z0-9]+/).filter((t) => t.length >= 3 && !STOPWORDS.has(t))
  .map((t) => (t.length > 4 && t.endsWith("s") ? t.slice(0, -1) : t))); // crude plural fold: tests->test

// Relevance score of one catalogue skill for an objective. Exported for
// tests/diagnostics; selection below is the only production caller.
export function skillRelevance(skill, objective = "") {
  const want = tokens(objective);
  if (!want.size) return 0;
  const name = tokens(skill.name), what = tokens(skill.what), why = tokens(skill.why);
  let score = 0;
  for (const t of want) {
    if (name.has(t)) score += 6;
    if (what.has(t)) score += 3;
    if (why.has(t)) score += 1;
  }
  return score;
}

// Always top 3 eligible (rejected excluded) when the factory catalogue is
// nonempty; fewer only when fewer than 3 are eligible. Return shape is the
// historical one; source is per skill: adopted | starter-pack |
// relevance-ranked.
export function selectSkills(store, factory, objective = "") {
  const catalogue = skillsForFactory(factory);
  // The factory's own name in the objective ("complete deploy task") is
  // not task relevance — strip it so generic objectives keep starter order.
  const factoryTokens = new Set(String(factory || "").split("-"));
  objective = [...tokens(objective)].filter((t) => !factoryTokens.has(t)).join(" ");
  const stateOf = (name) =>
    store.all("skillStates", (s) => s.factory === factory && s.skillName === name)[0]?.state || "shelf";
  const ranked = catalogue
    .map((s, i) => ({ s, i, state: stateOf(s.name), starter: isStarter(s) }))
    .filter((x) => x.state !== "rejected")
    .map((x) => ({ ...x,
      score: skillRelevance(x.s, objective)
        + (x.state === "adopted" ? ADOPTED_BOOST : 0)
        + (x.starter ? STARTER_BOOST : 0) }))
    .sort((a, b) => b.score - a.score || a.i - b.i) // catalogue order breaks ties (starter order preserved)
    .slice(0, SKILLS_TOP_N);
  return ranked.map(({ s, state, starter }) => ({
    name: s.name, url: s.url, purpose: s.what, why: s.why,
    source: state === "adopted" ? "adopted" : starter ? "starter-pack" : "relevance-ranked",
    instruction: `Apply "${s.name}" (${s.what}) to this mission: let its method shape your approach, checks and output structure, and report in skills_applied exactly how it changed what you produced.`,
  }));
}

export function skillsGuidanceBlock(skills) {
  if (!skills.length) return "";
  return "SKILLS APPLIED — you MUST work using these factory skills in this one reply:\n" +
    skills.map((s, i) => `${i + 1}. ${s.name} — ${s.purpose} (source: ${s.url}). ${s.instruction}`).join("\n");
}
