// Main Office — factory module data (identity, contract, lane, skills, aliases).
// Pure data, no imports: registry/config/skills/voice/evidence read from here.
export const FACTORY = {
  "slug": "main-office",
  "name": "Main Office",
  "title": "Commander WAIS — intake, dispatch, evidence, report",
  "lane": "workhorse",
  "icon": "◆",
  "mission": "Take the brief, decompose into missions, dispatch to factories, verify evidence, report to Awais. Never do specialist work yourself.",
  "rules": [
    "Factories never talk to each other or clients — everything passes through Main Office.",
    "Reject fuzzy briefs; ask intake questions first.",
    "Evidence, not claims: no mission closes without validated evidence."
  ],
  "contract": "Take the brief, decompose into missions, dispatch to factories, verify evidence, report to Awais. Never do specialist work yourself.",
  "defaultModelId": "flash-lite-3-5",
  "upstreamDependencies": [],
  "freshContext": false,
  "role": "commander",
  "starterSkills": [
    "brainstorming",
    "writing-plans",
    "create-prd + sprint-plan + outcome-roadmap"
  ],
  "voiceAliases": [
    "main office",
    "mainoffice",
    "commander",
    "wais",
    "head office"
  ],
  "services": [
    {
      "id": "triage-brief",
      "name": "Triage brief",
      "description": "Validate and route a brief to the right factory deterministically.",
      "keywords": [
        "brief",
        "triage",
        "route this",
        "which factory",
        "dispatch"
      ],
      "input": {
        "required": [
          "brief"
        ],
        "properties": {
          "brief": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "factory",
          "objective",
          "missing"
        ],
        "properties": {
          "factory": {
            "type": "string"
          },
          "objective": {
            "type": "string"
          },
          "missing": {
            "type": "string"
          }
        }
      },
      "handler": "zero-model"
    },
    {
      "id": "collect-reports",
      "name": "Collect reports",
      "description": "Aggregate mission and team status across factories.",
      "keywords": [
        "status report",
        "collect reports",
        "progress report",
        "team status"
      ],
      "input": {
        "required": [
          "scope"
        ],
        "properties": {
          "scope": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "summary",
          "factories"
        ],
        "properties": {
          "summary": {
            "type": "string"
          },
          "factories": {
            "type": "string"
          }
        }
      },
      "handler": "zero-model"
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
