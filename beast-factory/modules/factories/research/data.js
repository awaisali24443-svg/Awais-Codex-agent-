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
  "services": [
    {
      "id": "verify-facts",
      "name": "Verify facts",
      "description": "Verify facts against sources and flag uncertainty.",
      "keywords": [
        "verify facts",
        "fact check",
        "sources",
        "is this true",
        "research"
      ],
      "input": {
        "required": [
          "claim"
        ],
        "properties": {
          "claim": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "verdict",
          "sources",
          "uncertainty"
        ],
        "properties": {
          "verdict": {
            "type": "string"
          },
          "sources": {
            "type": "string"
          },
          "uncertainty": {
            "type": "string"
          }
        }
      },
      "handler": "model"
    },
    {
      "id": "compare-options",
      "name": "Compare options",
      "description": "Compare options with pros, cons and a recommendation.",
      "keywords": [
        "compare options",
        "pros cons",
        "which is better",
        "alternatives"
      ],
      "input": {
        "required": [
          "options"
        ],
        "properties": {
          "options": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "comparison",
          "recommendation"
        ],
        "properties": {
          "comparison": {
            "type": "string"
          },
          "recommendation": {
            "type": "string"
          }
        }
      },
      "handler": "model"
    }
  ],
  "stateShape": {
    "missions": "missions.factory",
    "skillStates": "skillStates.factory",
    "serviceRequests": "serviceRequests.toFactory/fromFactory",
    "settings": [
      "factoryModels",
      "factoryVoice"
    ]
  }
};
export default FACTORY;
