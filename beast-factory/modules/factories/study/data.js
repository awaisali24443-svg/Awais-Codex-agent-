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
  "services": [
    {
      "id": "concept-brief",
      "name": "Concept brief",
      "description": "Explain a concept simply with examples.",
      "keywords": [
        "explain concept",
        "concept brief",
        "teach me",
        "what is"
      ],
      "input": {
        "required": [
          "concept"
        ],
        "properties": {
          "concept": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "explanation",
          "examples"
        ],
        "properties": {
          "explanation": {
            "type": "string"
          },
          "examples": {
            "type": "string"
          }
        }
      },
      "handler": "model"
    },
    {
      "id": "exam-drill",
      "name": "Exam drill",
      "description": "Generate exam-style drill questions with answers.",
      "keywords": [
        "exam drill",
        "practice questions",
        "quiz me",
        "mcqs"
      ],
      "input": {
        "required": [
          "topic"
        ],
        "properties": {
          "topic": {
            "type": "string"
          }
        }
      },
      "output": {
        "required": [
          "questions",
          "answers"
        ],
        "properties": {
          "questions": {
            "type": "string"
          },
          "answers": {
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
