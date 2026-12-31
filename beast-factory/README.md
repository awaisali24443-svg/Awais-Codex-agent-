# WAIS Studio — the building (engine + control room)
10 factories, one Main Office, one maidan (website). Deterministic pipeline,
probabilistic workers, one request = one mission. Node >= 20; one runtime
dependency (`pg`, Postgres driver) plus Playwright as a devDependency.

## Run locally
```bash
BEAST_ACCESS_KEY=choose-a-key BEAST_MOCK=1 npm start   # demo mode, no model calls
# open http://localhost:4173  (mobile-first; Studio/Projects/Settings tabs)
npm test    # full suite (node --test): queue/lease/resume, quota caps, gates,
            # auth/login gate, pipeline, skills-applied, voice, WhatsApp,
            # team bus, UI audits, hosting adapters. Count changes as
            # regression tests land — run it, don't trust a number here.
            # (Baseline 488 on 2026-12-31 before that day's fix batches.)
npm run demo  # clinic SaaS end-to-end in mock mode
```
Live mode: set `GEMINI_API_KEY` (ONE global key for all factories) and drop
`BEAST_MOCK`. Without a key, missions block honestly with "key not configured"
— the factory never fakes output. Per-factory API key settings are built in
the UI but INACTIVE by Awais's order; the global key can also be pasted in
Settings if `BEAST_VAULT_SECRET` is set (stored AES-256-GCM encrypted, only
a ••••last4 hint is ever shown).

## Env vars (names only)
Canonical list: `.env.example` (grouped, with defaults/notes) — this
section mirrors it; keep the two in sync. Names only, never values.
- Core: `NODE_ENV` (**set `production` on every deployed host** —
  Railway/Render included; without it a non-Vercel host is treated as
  development, so the login gate does not fail closed and
  `BEAST_MOCK`/unsigned webhooks would be honoured) · `PORT` ·
  `BEAST_ACCESS_KEY` (owner login key, gate ON: required in
  production — unset = every data request refused 503, fail closed) ·
  `GEMINI_API_KEY` · `BEAST_VAULT_SECRET` · `BEAST_MOCK` (refused in
  production) · `BEAST_DATA` (JSON store path) · `DATABASE_URL`
  (Postgres — see Persistent storage below) · `GITHUB_TOKEN` ·
  `BEAST_TRUST_PROXY` (1 only behind a trusted proxy; Vercel auto).
- Model lanes: `GEMINI_MODEL_BUILDER|BRAIN|WORKHORSE|BULK|ROUTER|MEMORY`
  (optional lane model pins — catalogue IDs verified in AI Studio
  2026-12-24; lane budgets/defaults in docs/MODEL-LANES.md) ·
  `ANTIGRAVITY_AGENT` (agent version override).
- WhatsApp: `WHATSAPP_AGENT_API_KEY` (Personal Agent route — or paste
  key in Settings, vault-encrypted) · `WHATSAPP_AGENT_BASE` ·
  `WHATSAPP_VERIFY_TOKEN` · `WHATSAPP_APP_SECRET` · `WHATSAPP_TOKEN` ·
  `WHATSAPP_PHONE_NUMBER_ID` · `WHATSAPP_ALLOWED_NUMBERS` ·
  `WHATSAPP_GRAPH_VERSION` · `WHATSAPP_ALLOW_UNSIGNED_WEBHOOK`
  (dev only, refused in production). See WHATSAPP-SETUP.md; unset =
  panel shows exactly what is missing, replies recorded
  not-configured, never fake-sent.
- Cost caps: `WAIS_DAILY_COST_CAP_USD` · `WAIS_TASK_COST_CAP_USD` ·
  `WAIS_EST_COST_PER_1K_TOKENS_USD`.
- Advanced/tuning (sane defaults, rarely set): `BEAST_SUPERVISOR`,
  `BEAST_SUPERVISOR_TICK_MS`, `BEAST_ASYNC_SUBMIT`, `BEAST_SERVERLESS`,
  `BEAST_FALLBACK_DATA`, `BEAST_PER_TABLE`, `BEAST_BROWSER_GATE`,
  `BEAST_ALLOW_DEMO_FLAGS`, `BEAST_SANDBOX_NO_PROGRESS_MS`,
  `BEAST_SANDBOX_MAX_AGE_MS`, `BEAST_RATE_LIMIT_*`,
  `BEAST_HEALTH_PROBE_WAIT_MS`, `BEAST_READINESS_PROBE_WAIT_MS`.
- Platform-set, never set by hand: `VERCEL`, `RAILWAY_ENVIRONMENT`,
  `RAILWAY_PROJECT_ID`.

## Layout (verified against code 2026-12-31)
- Real code lives in small modules under `modules/<name>/` (missions,
  workers, orchestration, pipeline, storage, evidence, models, skills,
  voice, whatsapp, auth, auth-vault, github, planner, reliability,
  security, supervisor, thinking, evals, antigravity, preview-deploy,
  repo-edit, skill-loader, team-bus, factories/<slug>). Each module's
  `backend.js` is a thin re-export shim over its small sibling files
  (e.g. `modules/missions/{engine,lease,quota,transitions}.js`,
  `modules/storage/{state,store,merge,pg,postgres,persist,…}.js`); the old
  5-file `{data,backend,api,ui,test}.js` stub layout is deleted except
  where a file is real (factory `data/api/ui/test.js`, team-bus, planner
  and skill-loader tests).
- `src/server.js` is the thin entry; implementation is `src/server/*`
  (app, auth-gate, routes-*, supervisor, boot). Other `src/*.js`
  (db/engine/models/pipeline/skills/voice/whatsapp/workers/pg-store) are
  2-line compatibility shims re-exporting `modules/*/backend.js`;
  `src/config.js` holds lanes + factory registry wiring.
- `public/` mobile-first control room: `index.html` + `styles.css` +
  ES modules in `public/app-js/` (entry `public/app-js/main.js`; there is
  no `public/app.js` any more). `data/skills.json` curated skills catalogue +
  `data/skills_registry.json` orchestration-skill registry
  · `boilerplate/` golden SaaS template · `test/` suite.
- `MODULES-A-TO-Z.md` module map (2026-12-26 plan + 2026-12-31 current-layout
  correction at the top) · `STRATEGY-A-TO-Z.md` strategy/history.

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

Evidence reliability (fix round 4, live 2026-12-25: 9/10 factories done
req=1 skills=3; Study blocked on a non-JSON reply): the Gemini call now
requests structured JSON (`generationConfig.responseMimeType:
"application/json"` — deliberately no `responseSchema`, whose support
varies across catalogue models and whose rejection would burn the one
request). `parseEvidence` extracts the first balanced evidence object from
prose/fences and repairs only mechanical damage (trailing commas, raw
control chars in strings) — missing/truncated fields are never invented,
validation still rejects them. On invalid evidence the blocked reason
carries the first ~300 chars of the raw reply, sanitized (API key and
key-shaped strings redacted), so the mission card shows what came back.

## Client pipeline (artifact chaining, Helium AI Studio 2026-12-26)
The pipeline never self-certifies: `autoVerify` defaults OFF, so missions
hold in Verify for Main Office; explicit `autoVerify:true` (demo/tests)
still refuses partial status or empty artifacts/evidence. Each project
mission receives the verified upstream output (Architect spec -> Code ->
QA/Security/Video -> Deploy); QA/Security stay fresh-context with upstream
artifacts as checkTarget. Build must be verified before QA/Security/Video
run, stage is monotonic, `step:true` runs one mission per call with a
`nextAction`, and GET handover/report are read-only. Cloud WhatsApp webhook
fails closed without `WHATSAPP_APP_SECRET` (503; dev bypass
`WHATSAPP_ALLOW_UNSIGNED_WEBHOOK=1`); Personal Agent poll unaffected.
Deferred honestly: boilerplate production rewrite, whole-state jsonb redesign.

## Team bus (workers helping workers, through Main Office)
Every factory offers 2 services in its `modules/factories/<slug>/data.js`
(e.g. research `verify-facts`, qa `test-plan`, security `security-review`;
Main Office `triage-brief`/`collect-reports` are zero-model, quota 0).
A worker that needs help files a service request — factories never import
or call each other; Main Office routes (explicit service or deterministic
keywords; ambiguous = `routing_ambiguous` 400, no hidden model call), the
helper runs a child mission (1 request = 1 mission on the helper lane,
repair exception recorded), and the completed response feeds the
requester's next context pack. Deadlock protection: `self_loop`,
`cycle_deadlock`, `max_depth` (4) all 409. API: `GET /api/team/services|
status|requests`, `POST /api/team/requests[/:id/accept|complete|block|
execute]`, `GET /api/missions/:id/timeline`, per-factory `GET
/api/factories/:slug/services` + `POST .../request-service`. (The old
`#teamCard` UI panel was removed in the clean-front shell; team state is
on the mission cards/timeline.) Honest limits: triggers
are explicit (API/UI), not autonomous mid-mission; UI click-through not
yet browser/phone verified.

## Deploy notes
**Live host is Railway** (long-lived Node process, `npm start`; the
server-side supervisor tick runs there, so an open browser tab is not
required for planning/orchestration/recovery). Set env vars in Railway
Variables — `NODE_ENV=production` and `BEAST_ACCESS_KEY` first: the login gate is ON and production
without it refuses every data request (503, fail closed). Platform
healthcheck `/healthz` = liveness, always 200 with degraded storage
disclosed; `/readyz` = readiness, 503 until state is servable. Render
(`render.yaml`) and Vercel (below) remain optional alternative hosts.
Missions survive restarts: leases expire, checkpoints resume, quota never
double-spends.

### Vercel (optional, serverless)
`api/index.js` exports the same handler as `src/server.js`; `vercel.json`
rewrites `/`, `/api/*`, `/healthz`, `/readyz` and static assets (`/styles.css`,
`/app-js/main.js`, `/app-js/*`, `/manifest.webmanifest`) to it, passing the
original path as `?__path=`. `public/**`, `data/skills.json`, `data/skills_registry.json`,
`skills/*.md` and `modules/**` are bundled via `includeFiles`. Function `maxDuration` is 60s (one mission = one model
request). Serverless limits: no supervisor interval (tab/poll driven),
ephemeral `/tmp` store unless `DATABASE_URL` is set.
Steps: import the repo in Vercel (framework: Other, root = this folder),
set env vars, deploy, open the URL and enter the access key.
Env vars (names only; canonical list in `.env.example` / Env vars
above): `NODE_ENV=production`, `BEAST_ACCESS_KEY` (required),
`GEMINI_API_KEY` (ONE global key for all factories),
`BEAST_VAULT_SECRET` (only if the key will be pasted in Settings
instead of env), `DATABASE_URL` (required for state to survive cold
starts — see below), `GITHUB_TOKEN` (push/PR), the `WHATSAPP_*` set
(front door), `ANTIGRAVITY_AGENT` and the `WAIS_*` cost caps
(optional), optional
`GEMINI_MODEL_BUILDER|BRAIN|WORKHORSE|BULK|ROUTER|MEMORY`, `BEAST_DATA`
(optional store path override). `BEAST_TRUST_PROXY` is not needed on
Vercel (detected automatically). Do not set `BEAST_MOCK` in production.
Honest serverless limits:
- **State persistence depends on `DATABASE_URL`:** set it (Postgres) and
  state survives cold starts/redeploys. Unset, the JSON store defaults to
  `/tmp` on Vercel and resets on cold start — missions, quota ledger, skill
  markings and a Settings-pasted key do not survive; the UI banner and
  `/healthz` (`storage: json-ephemeral`) say so honestly.
- **SSE degrades gracefully:** `/api/events` replays the run log from the
  offset, sends `event: done` with `nextOffset`, and closes instead of
  hanging the function; the UI polls `/api/state` as the live fallback
  (2–3s while work runs, 15s in Verify, 60s idle; skips hidden tabs).
- **One mission per request still holds**, but a model call slower than the
  function limit (60s configured; plan limits apply) fails that run — the
  lease/checkpoint design lets it resume without double quota spend.
- Per-factory API key settings remain built but INACTIVE; one global key.

## Model switching in UI (Awais, 2026-12-24; IDs verified fix round 2)
Switch models at three levels, precedence **mission > factory > global >
lane default**: per-task selector on the mission form, per-factory selector
and global selector in Settings. Changing a model immediately updates the
"Effective now" text + model chip and toasts the new model. The factory
page and every mission card show the effective model, RPD, source and the
exact API ID it calls. Catalogue (`modules/models/backend.js`, 17 entries; IDs verified
in the Google AI Studio picker 2026-12-24): Antigravity
`antigravity-preview-09-2026` (managed sandbox agent, wired 2026-12-26 via
the Interactions API — see below; Builder lane default, live-verified
2026-12-26), Helium `gemini-helium`, Hydrogen `gemini-4-hydrogen`,
3.8 Flash `gemini-3.8-flash`, 3.7 Flash `gemini-3.7-flash`, 3.6 Flash
`gemini-3.6-flash`, 3.5 Flash `gemini-3.5-flash`, 3 Flash Preview
`gemini-3-flash-preview` (no plain 3 Flash in picker), 3.5 Flash Lite
`gemini-3.5-flash-lite` (Free), 3.1 Flash Lite `gemini-3.1-flash-lite`
(Free), Gemma 4 31B `gemma-4-31b-it` (Free), Gemma 4 26B
`gemma-4-26b-a4b-it` (Free), Decision 2 `gemini-decision-2`; Decision 1 and
Embedding 1/2 have no ID in the picker — unverified/disabled, never guessed.
Lane defaults: brain=Helium, builder=Antigravity (live-verified
2026-12-26; Helium selectable backup), workhorse=3.5 Flash Lite, bulk=3.5 Flash
Lite. Hydrogen (503 high demand, retry timed out at 55s live) and Gemma 4
31B (503 twice live) stay selectable but are no longer defaults; their
catalogue notes say so. **Tier honesty:** Helium and 3.5 Flash Lite are
**verified live on free key 2026-12-24** (Architect on Helium and
Research/QA/Design on Flash Lite completed, 1 request each) despite the
picker's Paid-tier label on Helium; 3.8 / 3.6 Flash remain "free quota
unconfirmed, will verify live", no fake promise. **503 auto-recovery
(fix #3, 2026-12-26):** a 503/high-demand/timeout before any output
retries ONCE on a fallback model (Antigravity create -> Helium,
brain/builder -> 3.5 Flash Lite, workhorse/bulk -> the other Flash Lite)
as the recorded repair request — requestCount 2, both requests in the
ledger with reason `auto-recovery: <model> 503`, card shows the switch.
Auth/quota/validation errors never auto-retry; a fallback failure or
exhausted fallback RPD blocks honestly; never a third request. Other
model errors block with the exact error and the card offers requeue plus
one-tap **"Switch to 3.5 Flash Lite & requeue"** (switching spends no
quota; the requeued run is the repair request). Verify verdicts are strict: `POST /api/missions/:id/verify`
requires a boolean `pass` (notes optional string) — missing/non-boolean
is a 400 and leaves the mission unchanged, never a silent repair queue. Client model ids
are allowlist-validated; non-mission models are rejected. The selected
model is used for the mission's ONE request, recorded on request + quota
ledger, and quota charges the selected model's lane (same API model under
two catalogue ids shares one per-model RPD). `GEMINI_MODEL_*` env overrides
still win lane-wide when set.
UI fix round 2 also (historical — current shell is Studio/Projects/Settings,
Main Office only; per-factory pages/hash routing were removed): hash routing `#/factory/<slug>` (back/forward/
deep-link/refresh keep factory, `document.title` per factory; final round:
bare `/`/empty or invalid hash renders Main Office and canonicalizes via
`replaceState` to `#/factory/main-office` without breaking deep links,
unknown slugs fall back to Main Office, and switching factories clears
the skills search so it cannot leak a misleading "0 skills" into the
next factory), branded
loading skeleton, expandable mission-card text and live-log entries (no
silent truncation, show-all toggle), clearer skill-state buttons (filled
active state, 52px tap targets, `aria-pressed`), readable quota bars
(used/budget, remaining, %).

## Voice A-to-Z (Awais, 2026-12-24)
Browser-native, zero quota: dictation into the task box (Urdu ur-PK /
English en-US toggle, live transcript, edit before submit), spoken commands
parsed deterministically in code (`modules/voice/backend.js`, English + Roman Urdu:
"open Code Factory", "Research factory kholo", "create task …",
"task banao …", "run task", "agla task chalao", "status batao",
"awaz band karo") with recognized command + action shown, unknown commands
answered honestly. Text-to-speech reads results/status aloud with global +
per-factory voice settings (system voice choice, rate, pitch, language,
auto-read on completion, default off) and play/stop controls. Voice notes
record per mission (MediaRecorder) with playback; transcript comes from
browser recognition only — **transcription never burns model quota**.
Honest limits: speech recognition availability varies by browser (best in
Chrome/Edge; unsupported browsers get a disabled button with the reason,
typing always works), mic permission denial is messaged plainly. On
serverless/ephemeral storage voice-note audio lives in the ephemeral
store until `DATABASE_URL` (Postgres) is set.

## Real-user audit + fix loop (2026-12-24)
Walked like a real user (mock + no-key, HTTP + UI files) until clean;
12 new regression tests in `test/audit.test.js` (43 total), plus a
35-check HTTP walkthrough (all 10 factories, gates, persistence restart,
concurrent double-run) passing locally. Blockers fixed: client-sent
`estimate` quota bypass (one request = one unit, server-side); blocked
missions stuck forever (Requeue button/API, request cap still enforced);
model network/timeout errors leaving missions "running" (now blocked with
exact error, quota spent, 55s timeout, lease heartbeat); pipeline running
other projects'/personal missions and generating handover for unfinished
work (project-scoped runs, unfinished = waiting, no handover); per-model
RPD cap inside lane budget (Helium stops at 20/day); rejecting all starter
skills blocking every mission; Phase 5/6 client projects had no UI (now:
create project, run pipeline, approve spec/deploy gates, change requests,
progress report, handover bundle in the control room). Majors fixed:
silent UI errors (toast on every action), no verify-reject/repair button,
no logout, Enter-to-login, full evidence/artifacts/risks on mission cards,
blocked/failed status badges, voice-note dataUrl validation (stored-XSS
shape rejected), junk skill-state records, invalid-JSON/body-size handling,
corrupt store recovery, quota day in Asia/Karachi, ephemeral-storage
banner in UI, model used-today counters, favicon/manifest icons +
host rewrites for them, mobile overflow/tap-target/focus CSS.
Boundaries unchanged: one global key, per-factory key UI inactive, no
fake features. Live-verified 2026-12-24: Helium + 3.5 Flash Lite work on
the free key; Hydrogen 503/timeout and Gemma 4 31B 503x2 observed (defaults
moved, both still selectable). Still honestly untestable locally: real
microphone/speech in Awais's browser, free-quota behaviour of 3.8/3.6
Flash, serverless cold-start state reset when `DATABASE_URL` is unset.

## Persistent storage — Postgres via DATABASE_URL (2026-12-26)
Set `DATABASE_URL` and state (missions, quota ledger, settings, skill
markings, voice notes) lives in Postgres, surviving restarts/redeploys on
Railway (live) or cold starts on serverless. Driver is picked by host:
`*.neon.tech` uses Neon's serverless HTTP API; every other Postgres
(Supabase pooler/direct included) uses the real `pg` driver (the one
runtime dependency in `package.json`). Connection string is never logged — errors
are redacted. `/api/state` reports `server.storageDriver` (`pg`|`neon-http`).
- **Setup (Supabase or Neon free):** create a project, copy its Postgres
  connection string (Supabase: `postgresql://postgres.<ref>:<pass>@aws-0-<region>.pooler.supabase.com:6543/postgres`;
  Neon: `postgresql://user:pass@ep-….neon.tech/db?sslmode=require`), set
  it as `DATABASE_URL` in the host env (Railway Variables on the live
  deploy), redeploy/restart. The
  `beast_store(key, value jsonb, version, updated_at)` table is auto-created
  on first request; `/healthz` then reports `storage: "postgres"`.
- **Migration:** none needed for a fresh start — first boot seeds an empty
  state. Existing ephemeral `/tmp` state is NOT auto-imported (it resets on
  cold start anyway); export/recreate anything that matters before switching.
- **Concurrency:** optimistic version check on every write; on conflict
  (another instance wrote first) the store reloads and merges — collections
  union by id, locally-changed records win — then retries, so missions are
  not silently lost. Same-record simultaneous edits: last writer wins.
  Mutating API responses wait for the write to land; a failed write is an
  honest 500, an unreachable database an honest 503 on `/readyz` and the
  data API (`/healthz` stays 200 liveness with `ready:false, degraded:true`
  so platform healthchecks cannot deadlock a deploy) — never fake state.
- **Limits:** whole-document writes (voice-note audio included) — right for
  this scale, not a big-data design. Proper per-collection tables remain in
  `schema.sql` if/when state outgrows one jsonb row. Unset `DATABASE_URL`
  to fall back to the JSON store (local dev unchanged).

## Antigravity backend + frontend (Awais, 2026-12-26)
Antigravity is selectable at all three levels (task/factory/global), builder
lane, 100/day. Backend: when selected, the worker calls the Gemini
**Interactions API** (`POST /v1beta/interactions`, `agent:
antigravity-preview-09-2026`, `environment: "remote"`, `background: true`)
instead of generateContent, with the same context pack, skills injection and
evidence-JSON output contract (incl. exact `skills_applied`). **One
background interaction = the mission's one request** (builder-lane quota
entry + request record, recorded before the call; interaction/environment
ids stored immediately). The worker polls inside a ~50s window; a sandbox
build still running after that leaves the mission `running` at checkpoint
`antigravity-running` and resumes by **polling only** — `POST
/api/missions/:id/poll`, run-next resume, and UI auto-poll never reserve
quota, never increment `requestCount`, and never create a second
interaction for the same attempt. Completed `output_text` goes through the
same evidence parser/validator; steps count/types, interaction/environment
ids and poll count show on the mission card. Sandbox files:
`GET /api/missions/:id/files` (auth required, key server-side) tries the
documented download variants in order — `environments/{id}/files/workspace
?alt=media&recursive=true`, legacy `files/environment-{id}:download?alt=media`,
root recursive, root — because the plain root path returned 404
"Directory not found or is empty" live 2026-12-26 (agent files live under
the sandbox workspace). The winning variant is reported in the
`x-beast-files-variant` response header; total failure is an honest 502
listing every variant's status. Variant success is **not yet live-proven**
(parent re-tests). Failed interactions block with the exact error +
requeue / one-tap Flash Lite recovery; a 503 on interaction create
auto-recovers to Helium (fix #3); requeue/verify-reject clears the
interaction so the repair round creates a fresh one. **Live-verified
2026-12-26** on the free key: Code mission DONE, 1 request, 8 steps,
3 skills, file created and run in the sandbox (~2.5 min background
polling) — Antigravity is the Builder lane default, Helium the backup.
`ANTIGRAVITY_AGENT` env
overrides the agent version; `GEMINI_MODEL_BUILDER` does not replace it.

## WhatsApp front door (fix #4, 2026-12-26)
**Personal Agent route first (Awais's choice):** WhatsApp Settings →
Agents third-party agent (launched late 2026). Reported API (no official
public dev docs; two integrators agree — unverified until a live poll with
Awais's key): base `https://api.whatsapp.com/agent/v1`, Bearer agent key,
long-poll `GET /updates` (<=25s, one at a time, 2nd = 409), `POST
/messages` (text <=4096, quoted replies), `POST /statuses` (typing).
Key via Settings paste (AES-256-GCM vault, only ••••last4 shown) or env
`WHATSAPP_AGENT_API_KEY`. `POST /api/whatsapp/agent/poll` (access-key
auth) runs one poll cycle into the same command router, dedupes by
message id, replies quoted, non-text gets an honest text-only reply,
409 = already-polling, 401/403 = stored blocked state (regenerate key).
Agent only messages its creator (no allowlist needed); agent chats are
NOT end-to-end encrypted. Background trigger: parent Muse cron calls the
poll endpoint every minute; UI auto-poll chains it while the page is open
(25s long-poll; on optional Vercel hosting it fits the 60s function limit). Setup steps in WHATSAPP-SETUP.md.
**Cloud API route alongside:** Official WhatsApp Business Cloud API — no QR/linked-device bridge
(number-ban risk, documented in WHATSAPP-SETUP.md). Built without Awais's
number/token: `GET/POST /api/whatsapp/webhook` (hub challenge against
`WHATSAPP_VERIFY_TOKEN`; HMAC `x-hub-signature-256` verified when
`WHATSAPP_APP_SECRET` set; sender allowlist `WHATSAPP_ALLOWED_NUMBERS`,
empty = nobody), deterministic EN/Roman-Urdu commands (`status`/`hal`,
`factories`, `quota`, `task <factory>: <text>`, `run <factory>`/`chalao`,
`help`/`madad`) at zero model quota (`run` spends the mission's normal
one request), duplicate Meta message ids never run twice, outbound via
Graph API (`WHATSAPP_TOKEN` + `WHATSAPP_PHONE_NUMBER_ID`) recorded first
in the outbox — unset env = status `not-configured`, never fake-sent.
Mission done/blocked/failed notifies allowlisted numbers (deduped).
Settings panel shows configured/missing env names, webhook URL, allowlist
count, masked recent inbound/outbox log, setup checklist. **Not
live-tested**: needs Awais's Meta app + number + token (exact steps and
what he must supply in WHATSAPP-SETUP.md).
