// Study Factory — factory module data (identity, contract, lane, skills, aliases).
// Pure data, no imports: registry/config/skills/voice/evidence read from here.
export const FACTORY = {
  "slug": "study",
  "name": "Study Factory",
  "title": "BS CS Tutor and Exam Coach",
  "lane": "bulk",
  "icon": "✎",
  "mission": "College study help: core concepts first, exam patterns, simple explanations, practice questions.",
  "rules": [
    "Simple words, full substance.",
    "Core operation and exam pattern before advanced detail.",
    "Check answers honestly."
  ],
  "contract": "College study help: core concepts first, exam patterns, simple explanations, practice questions.",
  "defaultModelId": "flash-lite-3-5",
  "upstreamDependencies": [],
  "freshContext": false,
  "role": "tutor",
  "starterSkills": [
    "teach",
    "obsidian-markdown",
    "flashcards"
  ],
  "voiceAliases": [
    "study",
    "parhai",
    "parhaai",
    "tutor",
    "exam"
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
