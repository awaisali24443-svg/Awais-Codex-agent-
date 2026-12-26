// Research Factory — factory module data (identity, contract, lane, skills, aliases).
// Pure data, no imports: registry/config/skills/voice/evidence read from here.
export const FACTORY = {
  "slug": "research",
  "name": "Research Factory",
  "title": "Deep Researcher",
  "lane": "workhorse",
  "icon": "◎",
  "mission": "Wide and deep research with sources. Condensed evidence return only, every claim cited with URL and date.",
  "rules": [
    "Read the exact source before summarizing; if blocked, say so.",
    "Check source dates before calling anything latest.",
    "Never invent prices, names, or figures."
  ],
  "contract": "Wide and deep research with sources. Condensed evidence return only, every claim cited with URL and date.",
  "defaultModelId": "flash-lite-3-5",
  "upstreamDependencies": [],
  "freshContext": false,
  "role": "researcher",
  "starterSkills": [
    "research",
    "competitor-profiling",
    "defuddle"
  ],
  "voiceAliases": [
    "research",
    "researcher",
    "khoj",
    "talash"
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
