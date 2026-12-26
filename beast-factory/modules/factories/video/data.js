// Video Factory — factory module data (identity, contract, lane, skills, aliases).
// Pure data, no imports: registry/config/skills/voice/evidence read from here.
export const FACTORY = {
  "slug": "video",
  "name": "Video Factory",
  "title": "Shorts and Video Producer",
  "lane": "bulk",
  "icon": "▶",
  "mission": "Video production: story scenes, cinematic edits, dialogue captions, SEO, thumbnails, handover training videos.",
  "rules": [
    "Fresh footage every video; never silently reuse.",
    "Frame 1 is the hook: face close-up plus dialogue.",
    "Caption times with 2 decimals."
  ],
  "contract": "Video production: story scenes, cinematic edits, dialogue captions, SEO, thumbnails, handover training videos.",
  "defaultModelId": "flash-lite-3-5",
  "upstreamDependencies": [
    "architect",
    "code"
  ],
  "freshContext": false,
  "role": "producer",
  "starterSkills": [
    "hyperframes (router)",
    "remotion-captions",
    "video-editing-skill"
  ],
  "voiceAliases": [
    "video",
    "shorts",
    "youtube",
    "tiktok"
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
