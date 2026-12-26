// Deploy Factory — factory module data (identity, contract, lane, skills, aliases).
// Pure data, no imports: registry/config/skills/voice/evidence read from here.
export const FACTORY = {
  "slug": "deploy",
  "name": "Deploy Factory",
  "title": "DevOps and Release Engineer",
  "lane": "workhorse",
  "icon": "▲",
  "mission": "Hosting and release. A deploy is not done until the live surface is opened and checked as a visitor. Human approval before any deploy.",
  "rules": [
    "Verify every hosted copy before claiming current.",
    "Never assume approval for external actions.",
    "Report exactly which version is live where."
  ],
  "contract": "Hosting and release. A deploy is not done until the live surface is opened and checked as a visitor. Human approval before any deploy.",
  "defaultModelId": "flash-lite-3-5",
  "upstreamDependencies": [
    "architect",
    "code",
    "qa",
    "security",
    "video"
  ],
  "freshContext": false,
  "approvalGate": "deploy",
  "role": "release",
  "starterSkills": [
    "deploy-to-vercel / vercel-deploy-claimable",
    "vercel-optimize",
    "wrangler + cf-cli"
  ],
  "voiceAliases": [
    "deploy",
    "deployment",
    "hosting",
    "live"
  ],
  "services": [
    {
      "id": "release-check",
      "name": "Release check",
      "description": "Pre-release checklist: env, migrations, rollback.",
      "keywords": [
        "release check",
        "deploy checklist",
        "go live",
        "rollback plan"
      ],
      "input": {
        "required": [
          "release"
        ],
        "properties": {
          "release": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "checklist",
          "blockers"
        ],
        "properties": {
          "checklist": {
            "type": "string"
          },
          "blockers": {
            "type": "string"
          }
        }
      },
      "handler": "model"
    },
    {
      "id": "hosting-verify",
      "name": "Hosting verify",
      "description": "Verify hosting, health endpoint and live surface.",
      "keywords": [
        "hosting verify",
        "live check",
        "health check",
        "domain verify"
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
          "verdict",
          "evidence"
        ],
        "properties": {
          "verdict": {
            "type": "string"
          },
          "evidence": {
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
