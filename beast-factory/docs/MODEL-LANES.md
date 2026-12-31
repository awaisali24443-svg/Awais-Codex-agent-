# Model lanes

Canonical lane table. Source of truth in code: `LANES` in
`src/config.js` (budgets/defaults) and the catalogue in
`modules/models/backend.js` (IDs, verified in the Google AI Studio
picker 2026-12-24). If this file and the code disagree, the code wins —
update this file in the same change.

One Google project, ONE global API key (`GEMINI_API_KEY`, or the
vault-pasted key when `BEAST_VAULT_SECRET` is set). Per-factory key
settings exist in the UI but are INACTIVE by design. A lane's daily
budget is a request cap: one mission = one model request (the single
repair round is a recorded 2nd request).

| Lane | Label | Budget/day | Default model | Env pin | Selectable / notes |
|---|---|---|---|---|---|
| builder | Builder | 100 | `antigravity-preview-09-2026` (Antigravity sandbox agent, live-verified 2026-12-26) | `GEMINI_MODEL_BUILDER` | Helium (backup; Antigravity 503 auto-recovery target), Hydrogen (selectable; 503/timeout observed live 2026-12-24) |
| brain | Deep | 100 | `gemini-helium` | `GEMINI_MODEL_BRAIN` | Hydrogen, 3.8 / 3.7 / 3.6 / 3.5 Flash, 3 Flash Preview |
| workhorse | Fast | 1000 | `gemini-3.5-flash-lite` | `GEMINI_MODEL_WORKHORSE` | 3.1 Flash Lite |
| bulk | Bulk | 28800 | `gemini-3.5-flash-lite` | `GEMINI_MODEL_BULK` | Gemma 4 31B (selectable; 503 observed live 2026-12-24), Gemma 4 26B |
| router | Router | 20000 | `gemini-decision-2` | `GEMINI_MODEL_ROUTER` | Decision 1 (ID unverified — disabled, never guessed) |
| memory | Memory | 2000 | none (`null`) | `GEMINI_MODEL_MEMORY` | Embedding 2 / Embedding 1 (IDs unverified — disabled, never guessed) |

Rules:

- `GEMINI_MODEL_<LANE>` env pins win lane-wide when set. Client model
  ids from the UI are allowlist-validated; non-mission models are
  rejected. Selection precedence: mission > factory > global > lane
  default (env pin still wins lane-wide).
- `ANTIGRAVITY_AGENT` overrides the Antigravity agent version;
  `GEMINI_MODEL_BUILDER` does not replace it.
- Unverified catalogue entries stay disabled until an ID is verified in
  the picker — never guess an ID.
- Tier honesty (2026-12-24): Helium and 3.5 Flash Lite verified live
  on the free key; 3.8 / 3.6 Flash free quota unconfirmed.
