# Beast Factory — the building (engine + control room)
10 factories, one Main Office, one maidan (website). Deterministic pipeline,
probabilistic workers, one request = one mission. Zero dependencies, Node >= 20.

## Run locally
```bash
BEAST_ACCESS_KEY=choose-a-key BEAST_MOCK=1 npm start   # demo mode, no model calls
# open http://localhost:4173  (mobile-first; sidebar switches factories)
npm test    # 17 tests: queue/lease/resume, quota caps, gates, tenancy, auth, pipeline,
            # skills-applied injection/rejection, one-request proof, repair 2nd request
npm run demo  # clinic SaaS end-to-end in mock mode
```
Live mode: set `GEMINI_API_KEY` (ONE global key for all factories) and drop
`BEAST_MOCK`. Without a key, missions block honestly with "key not configured"
— the factory never fakes output. Per-factory API key settings are built in
the UI but INACTIVE by Awais's order; the global key can also be pasted in
Settings if `BEAST_VAULT_SECRET` is set (stored AES-256-GCM encrypted, only
a ••••last4 hint is ever shown).

## Env vars (names only)
`PORT` · `BEAST_ACCESS_KEY` (required; without it API refuses unless
`BEAST_ALLOW_NO_AUTH=1` local dev) · `GEMINI_API_KEY` · `BEAST_VAULT_SECRET` ·
`BEAST_MOCK` · `BEAST_DATA` (JSON store path) ·
`GEMINI_MODEL_BUILDER|BRAIN|WORKHORSE|BULK|ROUTER|MEMORY` (optional model
overrides — verify current model IDs in AI Studio; defaults are safe
fallbacks, lane budgets come from MODEL-LANES.md checked 2026-12-24).

## Layout
- `src/config.js` lanes + 10 factory contracts · `src/db.js` store (Postgres
  mirror in `schema.sql`) · `src/engine.js` state machine, leased idempotent
  queue, checkpoint/resume, quota scheduler · `src/workers.js` context packs,
  evidence validation, Gemini call, vault, mock · `src/pipeline.js` client
  pipeline + maintenance loop · `src/server.js` auth/API/SSE/static
- `public/` mobile-first control room · `data/skills.json` 118 curated GitHub
  skills + 17 mines · `src/skills.js` skills-applied selection/injection ·
  `boilerplate/` golden SaaS template · `test/` suite

## Skills applied + one request per complete task (Awais, 2026-12-24)
Every mission runs WITH its factory's skills: adopted shelf markings win,
otherwise the research starter pack (top 3 per factory) is injected into the
one-request context pack (name, purpose, source URL, instruction — catalogue
guidance only; external skill code is never fetched or run). Evidence must
report `skills_applied` (skill + how it changed the output) matching the
injected set exactly, or the mission is blocked, not done. It is persisted on
the mission + run_log and shown on the board. Skill selection and evidence
checking are deterministic code — no extra model calls.
One complete task = exactly ONE model request: the quota ledger holds one
entry per request and the mission shows its request counter. The single
repair round is the only exception, recorded as a 2nd entry with its reason;
a crash before the model call reuses the unspent reservation (no double
spend). Verified by tests across all 10 factories + demo output.

## Deploy notes
Any free Node host works (`npm start`, health `/healthz`). Render free tier
was suspended for usage limits (2026-12-24) — a fresh service or another free
host (Railway/Fly/Koyeb class) is needed; state file needs a persistent disk
or move to Postgres via `schema.sql`. Missions survive suspension: leases
expire, checkpoints resume, quota never double-spends.
