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
  "services": [
    {
      "id": "clarify-spec",
      "name": "Clarify spec",
      "description": "Clarify architecture, scope, data model and acceptance criteria.",
      "keywords": [
        "spec",
        "architecture",
        "scope",
        "data model",
        "clarify design"
      ],
      "input": {
        "required": [
          "question"
        ],
        "properties": {
          "question": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "spec",
          "decisions",
          "risks"
        ],
        "properties": {
          "spec": {
            "type": "string"
          },
          "decisions": {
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
      "id": "scope-change",
      "name": "Scope change",
      "description": "Assess impact of a scope change on plan and build order.",
      "keywords": [
        "scope change",
        "change impact",
        "new feature impact",
        "plan change"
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
          "impact",
          "plan",
          "risks"
        ],
        "properties": {
          "impact": {
            "type": "string"
          },
          "plan": {
            "type": "string"
          },
          "risks": {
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
