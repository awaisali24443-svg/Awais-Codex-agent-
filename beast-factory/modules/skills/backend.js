// Skills applied (Awais, 2026-12-24): every mission runs WITH its factory's
// skills, and evidence must prove they were applied. Selection is
// deterministic code (no model call): adopted markings override, otherwise
// the research starter pack (top 3 per factory) is injected. Only catalogue
// guidance is injected — external skill code is never fetched or run.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const SKILLS_DATA = JSON.parse(readFileSync(join(root, "data/skills.json"), "utf8"));

// Starter pack = top 3 per factory from the 2026-12-24 GitHub skills research.
// Names match data/skills.json catalogue entries exactly.
export const STARTER_SKILLS = {
  "main-office": ["brainstorming", "writing-plans", "create-prd + sprint-plan + outcome-roadmap"],
  "architect": ["grill-with-docs", "supabase-postgres-best-practices", "mcp-builder"],
  "code": ["vercel-react-best-practices", "shadcn", "stripe-best-practices"],
  "qa": ["playwright-cli", "webapp-testing", "code-review"],
  "research": ["research", "competitor-profiling", "defuddle"],
  "design": ["frontend-design", "web-design-guidelines", "ui-ux-pro-max"],
  "security": ["owasp-security", "differential-review", "agentic-actions-auditor"],
  "deploy": ["deploy-to-vercel / vercel-deploy-claimable", "vercel-optimize", "wrangler + cf-cli"],
  "video": ["hyperframes (router)", "remotion-captions", "video-editing-skill"],
  "study": ["teach", "obsidian-markdown", "flashcards"],
};

export const skillsForFactory = (factory) => SKILLS_DATA.skills.filter((s) => s.factory === factory);
export const isStarter = (skill) => (STARTER_SKILLS[skill.factory] || []).includes(skill.name);

// Adopted markings win; if none adopted, starter pack. Rejected never injected.
export function selectSkills(store, factory) {
  const catalogue = skillsForFactory(factory);
  const stateOf = (name) =>
    store.all("skillStates", (s) => s.factory === factory && s.skillName === name)[0]?.state || "shelf";
  const adopted = catalogue.filter((s) => stateOf(s.name) === "adopted");
  // Cap injected skills: adopting the whole shelf would bloat the one
  // request and make exact skills_applied matching near-impossible.
  // First 6 adopted (catalogue order) are applied; UI says so.
  const chosen = adopted.length ? adopted.slice(0, 6) : catalogue.filter((s) => isStarter(s) && stateOf(s.name) !== "rejected");
  return chosen.map((s) => ({
    name: s.name, url: s.url, purpose: s.what, why: s.why,
    source: adopted.length ? "adopted" : "starter-pack",
    instruction: `Apply "${s.name}" (${s.what}) to this mission: let its method shape your approach, checks and output structure, and report in skills_applied exactly how it changed what you produced.`,
  }));
}

export function skillsGuidanceBlock(skills) {
  if (!skills.length) return "";
  return "SKILLS APPLIED — you MUST work using these factory skills in this one reply:\n" +
    skills.map((s, i) => `${i + 1}. ${s.name} — ${s.purpose} (source: ${s.url}). ${s.instruction}`).join("\n");
}
