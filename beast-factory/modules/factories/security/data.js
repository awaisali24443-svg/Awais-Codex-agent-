// Security Factory — factory module data (identity, contract, lane, skills, aliases).
// Pure data, no imports: registry/config/skills/voice/evidence read from here.
export const FACTORY = {
  "slug": "security",
  "name": "Security Factory",
  "title": "Security and Claims Auditor",
  "lane": "brain",
  "icon": "⛨",
  "mission": "Security review and honesty audit: auth, data exposure, RLS, secrets, public claims. Fresh context review.",
  "rules": [
    "Claims must match the verified live thing.",
    "Flag exposed secrets and unsafe defaults with the one fix that matters.",
    "Big technology words only where true."
  ],
  "contract": "Security review and honesty audit: auth, data exposure, RLS, secrets, public claims. Fresh context review.",
  "defaultModelId": "helium",
  "upstreamDependencies": [
    "architect",
    "code"
  ],
  "freshContext": true,
  "role": "auditor",
  "starterSkills": [
    "owasp-security",
    "differential-review",
    "agentic-actions-auditor"
  ],
  "voiceAliases": [
    "security",
    "secure",
    "hifazat"
  ],
  "services": [
    {
      "id": "security-review",
      "name": "Security review",
      "description": "Fresh-context security review of code or design.",
      "keywords": [
        "security review",
        "vulnerability",
        "auth check",
        "secrets audit"
      ],
      "input": {
        "required": [
          "target"
        ],
        "properties": {
          "target": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "findings",
          "severity",
          "fixes"
        ],
        "properties": {
          "findings": {
            "type": "string"
          },
          "severity": {
            "type": "string"
          },
          "fixes": {
            "type": "string"
          }
        }
      },
      "handler": "model"
    },
    {
      "id": "threat-check",
      "name": "Threat check",
      "description": "Threat-model a feature: actors, abuse cases, controls.",
      "keywords": [
        "threat model",
        "abuse case",
        "attack surface",
        "threat check"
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
          "threats",
          "controls"
        ],
        "properties": {
          "threats": {
            "type": "string"
          },
          "controls": {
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
