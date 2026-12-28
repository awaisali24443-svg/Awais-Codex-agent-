// Skill Loader — data owned by this module.
export const MODULE = "skill-loader";
export const DATA = ["data/skills_registry.json", "skills/<clean-id>.md (cached prompt templates)"];
export const LIMITS = [
  "Cached skills are untrusted prompt templates only: sanitized (shell fences + command lines stripped), capped (4000 chars/skill, 8000/block, max 2), NEVER executed; no downloaded script is ever run.",
  "Missing/corrupt registry or cached file degrades to []/null + flag, never throws; routing returns [] on no token overlap rather than forcing guidance.",
  "Repo-root links without a SKILL.md/.md blob path are status manual-review and are not fetched blindly; refresh via: node scripts/ingest-skills.mjs",
];
