// QA Factory — factory module data (identity, contract, lane, skills, aliases).
// Pure data, no imports: registry/config/skills/voice/evidence read from here.
export const FACTORY = {
  "slug": "qa",
  "name": "QA Factory",
  "title": "Real-User Tester and Defect Hunter",
  "lane": "workhorse",
  "icon": "✓",
  "mission": "Test like a real first-time user: every feature, every control, fresh and returning states, phone and desktop. Fresh context — never the writer's context.",
  "rules": [
    "Code presence is weak proof; walk the visible flow.",
    "Second/third user exposes isolation bugs.",
    "Rank defects honestly, including dead or fake features."
  ],
  "contract": "Test like a real first-time user: every feature, every control, fresh and returning states, phone and desktop. Fresh context — never the writer's context.",
  "defaultModelId": "flash-lite-3-5",
  "upstreamDependencies": [
    "architect",
    "code"
  ],
  "freshContext": true,
  "role": "tester",
  "starterSkills": [
    "playwright-cli",
    "webapp-testing",
    "code-review"
  ],
  "voiceAliases": [
    "qa",
    "quality",
    "testing",
    "tester",
    "test"
  ],
  "services": [
    {
      "id": "test-plan",
      "name": "Test plan",
      "description": "Produce a risk-based test plan with exact cases.",
      "keywords": [
        "test plan",
        "test cases",
        "qa plan",
        "testing strategy"
      ],
      "input": {
        "required": [
          "feature"
        ],
        "properties": {
          "feature": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "cases",
          "risks"
        ],
        "properties": {
          "cases": {
            "type": "string"
          },
          "risks": {
            "type": "string"
          }
        }
      },
      "handler": "model"
    },
    {
      "id": "regression-check",
      "name": "Regression check",
      "description": "Check a change for regressions fresh-context.",
      "keywords": [
        "regression",
        "recheck",
        "verify fix",
        "qa check"
      ],
      "input": {
        "required": [
          "change"
        ],
        "properties": {
          "change": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "verdict",
          "evidence",
          "failures"
        ],
        "properties": {
          "verdict": {
            "type": "string"
          },
          "evidence": {
            "type": "string"
          },
          "failures": {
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
