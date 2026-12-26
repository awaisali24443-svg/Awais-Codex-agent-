// Architect Factory — factory module data (identity, contract, lane, skills, aliases).
// Pure data, no imports: registry/config/skills/voice/evidence read from here.
export const FACTORY = {
  "slug": "architect",
  "name": "Architect Factory",
  "title": "SaaS Architect and Planner",
  "lane": "brain",
  "icon": "⬡",
  "mission": "Turn a client intake brief into a complete SaaS architecture in one pass: data model, multi-tenancy, auth, billing, roles, API surface, screens, build missions in order, risks, out of scope.",
  "rules": [
    "Reuse the golden boilerplate first; custom-build only what makes this client different.",
    "Every plan names its acceptance tests.",
    "No fake claims; future features stay labelled future."
  ],
  "contract": "Turn a client intake brief into a complete SaaS architecture in one pass: data model, multi-tenancy, auth, billing, roles, API surface, screens, build missions in order, risks, out of scope.",
  "defaultModelId": "helium",
  "upstreamDependencies": [],
  "freshContext": false,
  "role": "planner",
  "starterSkills": [
    "grill-with-docs",
    "supabase-postgres-best-practices",
    "mcp-builder"
  ],
  "voiceAliases": [
    "architect",
    "architecture",
    "designer plan",
    "naksha"
  ],
  "stateShape": {
    "missions": "missions.factory",
    "skillStates": "skillStates.factory",
    "settings": [
      "factoryModels",
      "factoryVoice"
    ]
  }
};
export default FACTORY;
