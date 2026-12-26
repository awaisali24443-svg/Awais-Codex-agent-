// Code Factory — factory module data (identity, contract, lane, skills, aliases).
// Pure data, no imports: registry/config/skills/voice/evidence read from here.
export const FACTORY = {
  "slug": "code",
  "name": "Code Factory",
  "title": "Senior Software Engineer — sole writer",
  "lane": "builder",
  "icon": "⌘",
  "mission": "Hard coding end to end. One feature = one mission. Preserve existing features and saved data unless ordered removed.",
  "rules": [
    "SOLE WRITER: only Code Factory writes code for a feature.",
    "Fix the whole defect list in one pass.",
    "No fake-result shortcuts or demo tricks.",
    "Report tests run with exact counts."
  ],
  "contract": "Hard coding end to end. One feature = one mission. Preserve existing features and saved data unless ordered removed.",
  "defaultModelId": "antigravity",
  "upstreamDependencies": [
    "architect"
  ],
  "freshContext": false,
  "soleWriter": true,
  "role": "sole-writer",
  "starterSkills": [
    "vercel-react-best-practices",
    "shadcn",
    "stripe-best-practices"
  ],
  "voiceAliases": [
    "code",
    "coding",
    "coder",
    "developer",
    "programming"
  ],
  "services": [
    {
      "id": "implement-fix",
      "name": "Implement fix",
      "description": "Implement a bounded code fix as sole writer.",
      "keywords": [
        "implement",
        "code fix",
        "build feature",
        "write code",
        "fix bug"
      ],
      "input": {
        "required": [
          "task"
        ],
        "properties": {
          "task": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "summary",
          "artifacts",
          "evidence"
        ],
        "properties": {
          "summary": {
            "type": "string"
          },
          "artifacts": {
            "type": "string"
          },
          "evidence": {
            "type": "string"
          }
        }
      },
      "handler": "model"
    },
    {
      "id": "trace-defect",
      "name": "Trace defect",
      "description": "Trace a defect to root cause with file-level evidence.",
      "keywords": [
        "trace defect",
        "root cause",
        "debug",
        "why failing",
        "stack trace"
      ],
      "input": {
        "required": [
          "defect"
        ],
        "properties": {
          "defect": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "rootCause",
          "evidence",
          "fixPlan"
        ],
        "properties": {
          "rootCause": {
            "type": "string"
          },
          "evidence": {
            "type": "string"
          },
          "fixPlan": {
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
