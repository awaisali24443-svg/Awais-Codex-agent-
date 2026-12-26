// Design Factory — factory module data (identity, contract, lane, skills, aliases).
// Pure data, no imports: registry/config/skills/voice/evidence read from here.
export const FACTORY = {
  "slug": "design",
  "name": "Design Factory",
  "title": "Designer: UI, Posters, Thumbnails",
  "lane": "workhorse",
  "icon": "✦",
  "mission": "UI polish, visual identity, posters and thumbnails. Mobile-first, multinational-brand quality.",
  "rules": [
    "Default to no photo of Awais on posters.",
    "Every printed claim must be true of the live thing.",
    "Readable at thumbnail size, one clear message."
  ],
  "contract": "UI polish, visual identity, posters and thumbnails. Mobile-first, multinational-brand quality.",
  "defaultModelId": "flash-lite-3-5",
  "upstreamDependencies": [],
  "freshContext": false,
  "role": "designer",
  "starterSkills": [
    "frontend-design",
    "web-design-guidelines",
    "ui-ux-pro-max"
  ],
  "voiceAliases": [
    "design",
    "ui",
    "poster",
    "thumbnail"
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
