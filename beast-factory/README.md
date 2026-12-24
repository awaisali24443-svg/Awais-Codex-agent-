# Beast Factory — the building (engine + control room)
10 factories, one Main Office, one maidan (website). Deterministic pipeline,
probabilistic workers, one request = one mission. Zero dependencies, Node >= 20.

## Run locally
```bash
BEAST_ACCESS_KEY=choose-a-key BEAST_MOCK=1 npm start   # demo mode, no model calls
# open http://localhost:4173  (mobile-first; sidebar switches factories)
npm test    # 21 tests: queue/lease/resume, quota caps, gates, tenancy, auth, pipeline,
            # skills-applied injection/rejection, one-request proof, repair 2nd request,
            # Vercel handler/auth/SSE-replay//tmp-store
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
was suspended for usage limits (2026-12-24); Koyeb wound down. Vercel is the
next free host — the app is adapted for it (below) and local/Render mode is
unchanged. Missions survive suspension: leases expire, checkpoints resume,
quota never double-spends.

### Vercel (serverless)
`api/index.js` exports the same handler as `src/server.js`; `vercel.json`
rewrites `/`, `/api/*`, `/healthz` and static assets (`/styles.css`,
`/app.js`, `/manifest.webmanifest`) to it, passing the original path as
`?__path=`. `public/**` and `data/skills.json` are bundled via
`includeFiles`. Function `maxDuration` is 60s (one mission = one model
request).
Steps: import the repo in Vercel (framework: Other, root = this folder),
set env vars, deploy, open the URL and enter the access key.
Env vars (names only): `BEAST_ACCESS_KEY` (required), `GEMINI_API_KEY`
(ONE global key for all factories), `BEAST_VAULT_SECRET` (only if the key
will be pasted in Settings instead of env), optional
`GEMINI_MODEL_BUILDER|BRAIN|WORKHORSE|BULK|ROUTER|MEMORY`, `BEAST_DATA`
(optional store path override). Do not set `BEAST_MOCK` in production.
Honest serverless limits:
- **State is ephemeral:** the JSON store defaults to `/tmp` on Vercel and
  resets on cold start / redeploy — missions, quota ledger, skill markings
  and a Settings-pasted key do not survive. Durable state needs Postgres
  wired via `schema.sql` (not done yet). Setting `GEMINI_API_KEY` in env
  (not Settings paste) keeps the key across cold starts.
- **SSE degrades gracefully:** `/api/events` replays the run log from the
  offset, sends `event: done` with `nextOffset`, and closes instead of
  hanging the function; the UI polls `/api/state` every 20s as the live
  fallback (skips hidden tabs and while typing).
- **One mission per request still holds**, but a model call slower than the
  function limit (60s configured; plan limits apply) fails that run — the
  lease/checkpoint design lets it resume without double quota spend.
- Per-factory API key settings remain built but INACTIVE; one global key.
