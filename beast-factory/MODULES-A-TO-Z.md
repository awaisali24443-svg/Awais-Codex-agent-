# WAIS Studio — Modules A to Z (chhote chhote modules)

## Current layout (2026-12-31 correction — this section wins)
Verified against the code on 2026-12-31; everything below this section is
the 2026-12-26 plan/history and its "Current:"/"target" lines are
superseded where they differ.
- Backend: small single-responsibility files under `modules/<name>/`
  (missions, workers, orchestration, pipeline, storage, evidence, models,
  skills, voice, whatsapp, auth, auth-vault, github, planner, reliability,
  security, supervisor, thinking, evals, antigravity, preview-deploy,
  repo-edit, skill-loader, team-bus, factories/<slug>). Each
  `modules/<name>/backend.js` is a thin re-export shim over its sibling
  files. The old 5-file `{data,backend,api,ui,test}.js` stub layout is
  deleted (api/data/ui/test stubs removed) except real files: factory
  `data/api/ui/test.js`, team-bus `data/ui/test.js`, planner/skill-loader
  `test.js`, and real `ui.js` descriptors.
- Server: `src/server.js` thin entry, implementation in `src/server/*`
  (app, auth-gate, routes-*, supervisor, boot). Other `src/*.js` are
  2-line compatibility shims; `src/config.js` is lanes/registry wiring.
- Frontend: `public/index.html` + `public/styles.css` + ES modules in
  `public/app-js/` (entry `public/app-js/main.js`: state, nav, api,
  missions, poll, composer, load, settings, preview, render, voice,
  projects, chrome). `public/app.js` is deleted; the ESM cutover is done,
  not deferred.
- Hosting/login: live on Railway (long-lived process + supervisor tick);
  Vercel (`api/index.js` + `vercel.json`) and Render (`render.yaml`) are
  optional alternatives. Login gate is ON: `BEAST_ACCESS_KEY` required in
  production, unset = data requests refused 503 (fail closed).
- Tests: `npm test` (node --test). Baseline was 488 on 2026-12-31 before
  that day's fix batches; counts in the historical sections below are
  as-of their dates, not current.

Source: Helium breakdown in Google AI Studio, 2026-12-26 (correct branch
`beast-factory`, Awais ki order: har module ka apna UI, apna backend, sab
kuch A to Z, small small modules). **ADOPTED 2026-12-26 owner-review merge:** asal code `modules/<storage,auth-vault,models,skills,missions,evidence,workers,antigravity,pipeline,voice,whatsapp>/{data,backend,api,ui,test}.js` mein hai, `src/*.js` shims hain, `src/server.js` thin composition root hai. Naam mapping: M1=auth-vault, M2=models, M3=skills, M4=missions, M5=evidence, M6=workers+antigravity, M7=pipeline, M8=voice, M9=whatsapp, M10=public/app.js (live controller, ESM cutover deferred), M11=hosting/boilerplate, Shared=storage+src/config.js. UI descriptors `/modules/<slug>/ui.js` par served hain. Har module ke saath: aaj ki asal files (current) aur
target structure. Rule: aik module build/test/replace ho sake baghair
dusron ko chhuye; modules sirf narrow interfaces se baat karte hain;
shared core mein feature logic nahi.

## Shared/Core (sab se pehle, sab se chhota)
Zero-dependency, koi feature logic nahi:
- `src/config.js` — LANES, FACTORIES, factoryBySlug, modelForLane
  (+ factory aliases yahan move hon voice.js se, target)
- `src/db.js` — COLLECTIONS, emptyState, Store, today() (Asia/Karachi)
- `src/pg-store.js` — NeonStore, mergeStates (Postgres whole-document;
  per-collection tables future design `schema.sql` mein)
- `schema.sql`
- `src/http-utils.js` (target, server.js se nikle): SEC headers + CSP,
  json() flush barrier, body() 4.5MB cap, HMAC helpers
- Current: config/db/pg-store/schema mojood; http-utils abhi server.js ke andar hai.

## M1. Identity & Secrets Vault
- Kaam: access-key auth, AES-256-GCM secret encryption (per-cipher random
  salt v2 format, legacy static-salt cipher decrypt hota hai), key hints
  (••••last4 only).
- UI: `public/modules/vault.js` (target) — login, global key form,
  WhatsApp agent key form. Current: public/app.js + index.html ke hisse.
- Backend: `src/vault.js`, `src/auth.js`, `src/routes/auth-keys.js`
  (target). Current: workers.js (encrypt/decrypt/resolveApiKey) +
  server.js (authed, settings routes).
- Data: settings.globalKeyCipher/Hint, whatsappAgentKeyCipher/Hint.
- API: POST /api/settings/global-key[/clear],
  POST /api/settings/whatsapp-agent-key[/clear].
- Tests: vault roundtrip, legacy decrypt, hint masking, auth 401.

## M2. Model Catalogue & Routing
- Kaam: verified model catalogue, allowlists, selection precedence
  (mission > factory > global > lane), lane defaults, 503 auto-recovery
  fallback (mission ki lane par charge, per-model RPD cap).
- UI: `public/modules/models.js` (target) — selectors, effective chip.
  Current: app.js renderModelSelectors.
- Backend: `src/models.js` (current, taqreeban module-ready).
- Data: settings.globalModelId, factoryModels; quotaLedger modelId/model.
- API: POST /api/settings/model; catalogue /api/state mein.
- Tests: allowlist, precedence, env pins, fallback lane/env.

## M3. Skills Shelf & Selection
- Kaam: 118-skill catalogue, 17 mines, per-factory starter top-3,
  adopted override, rejected kabhi inject nahi, skills_applied exact-match.
- UI: `public/modules/skills.js` (target) — shelf, search, state buttons,
  mines. Current: app.js renderSkills/renderMines.
- Backend: `src/skills.js` + `data/skills.json` (current).
- Data: skillStates collection.
- API: POST /api/skills/state.
- Tests: selection, cap 6, evidence skills match.

## M4. Mission Queue & Quota Engine
- Kaam: lifecycle state machine, leased claiming, sole-writer Code lock,
  idempotency, checkpoint/resume, one-request quota ledger + repair cap,
  per-model RPD, crash-resume bina double-spend.
- UI: `public/modules/board.js` (target) — queued/running/verify/done
  board, mission cards. Current: app.js render board hissa.
- Backend: `src/engine.js` (current, module-ready).
- Data: missions, quotaLedger, checkpoints, runLog.
- API: POST /api/missions, /api/run-next, /:id/verify, /:id/requeue.
- Tests: transitions, lease, quota caps, request cap.

## M5. Evidence & Artifact Chaining
- Kaam: context packs, upstream artifacts (verified output agle mission
  ko), fresh-context QA/Security (checkTarget), evidence contract +
  parser + validation, skills_applied enforcement.
- UI: mission card evidence/details (board module ke saath).
- Backend: `src/evidence.js`, `src/context-pack.js` (target).
  Current: workers.js buildContextPack/buildUpstreamArtifacts/
  validateEvidence/parseEvidence.
- Data: mission.evidence, injectedSkills, skillsApplied, project.artifacts/spec.
- API: koi direct nahi (engine/providers ke andar).
- Tests: parser repair, validation, chaining pack, fresh-context.

## M6. Execution Providers (Gemini, Antigravity, Mock)
- Kaam: aik mission aik provider se, execute() interface ke peeche;
  Antigravity background interaction + polling resume (poll = quota nahi),
  sandbox files download variants, 503 auto-recovery.
- UI: `public/modules/providers.js` (target) — Antigravity badge/poll/
  files, auto-recovery line. Current: app.js card hisse.
- Backend: `src/providers/gemini.js`, `src/providers/antigravity.js`,
  `src/runner.js` (target). Current: workers.js callGemini/Antigravity/
  runMission/pollAntigravityMission/mock.
- Data: mission.antigravity, autoRecovery, requests[].
- API: POST /api/run-next, /api/missions/:id/poll, GET /:id/files.
- Tests: fake-fetch provider flows, poll resume, recovery accounting.

## M7. Client Pipeline & Maintenance
- Kaam: client projects, intake sanitization, spec/deploy approval gates,
  staged artifact chaining (build gated QA se pehle), NO self-certify
  (autoVerify default off, partial/empty refuse), step mode, monotonic
  stage, handover read-only render + persist at stage, change requests.
- UI: `public/modules/projects.js` (target). Current: app.js
  renderProjects (Run pipeline = step:true, nextAction toast).
- Backend: `src/pipeline.js` (current).
- Data: clients, projects, approvals, changeRequests.
- API: POST /api/projects, /:id/run-pipeline, /:id/approve,
  /:id/change-requests, GET /:id/report, GET /:id/handover.
- Tests: test/pipeline-helium.test.js (hold, chaining, gating, step).

## M8. Voice Control & Voice Notes
- Kaam: EN/Roman-Urdu command parser (zero quota), dictation, TTS
  settings per factory, voice notes record/transcript (browser-only).
- UI: `public/modules/voice.js` (target). Current: app.js voice hissa.
- Backend: `src/voice.js` (current; aliases core mein move target).
- Data: settings.voice/factoryVoice, mission.voiceNotes.
- API: POST /api/voice/command, /api/settings/voice,
  /api/missions/:id/voice-notes[/:noteId].
- Tests: parser, matchFactory boundary, settings sanitize.

## M9. WhatsApp Front Door (Personal Agent + Cloud API)
- Kaam: Personal Agent long-poll (creator-only), Cloud webhook
  (fail-closed signature), command router, outbox record-first,
  mission notifications dedupe eventKey, panel state (names/masked only).
- UI: `public/modules/whatsapp.js` (target). Current: app.js
  renderWhatsApp + key/poll controls.
- Backend: `src/whatsapp/{router,cloud,agent,panel}.js` (target).
  Current: src/whatsapp.js aik file.
- Data: whatsappMessages, whatsappOutbox, settings.whatsappAgentState.
- API: GET/POST /api/whatsapp/webhook, POST /api/whatsapp/agent/poll.
- Tests: webhook signature/503, allowlist, dedupe, 409/401, outbox.

## M10. Control Room Shell & Live Log
- Kaam: SPA frame, hash routing (#/factory/<slug>), drawer/sidebar,
  toasts, double-submit locking, open-panel-preserving poll render,
  SSE replay + state poll, quota meters.
- UI: `public/modules/{router,ui,log}.js` + patla `public/app.js`
  (target). Current: public/app.js (524 lines, sab UI) + index.html +
  styles.css.
- Backend: server.js static + state/events routes.
- Data: runLog (log), /api/state aggregate.
- API: GET /healthz, /api/state, /api/events.
- Tests: ui-routing markers, state shape, CSP header.

## M11. Hosting Adapters & Client Boilerplate
- Kaam: local/Render/Vercel adapters, client SaaS starter.
- UI: boilerplate apni PWA shell.
- Backend: `api/index.js`, `vercel.json`, `render.yaml` (target check),
  `boilerplate/` (hardened 2026-12-26: timing-safe auth, 1MB cap, JSON validation, security headers, tenant records; billing stubbed).
- Data: boilerplate apna store; WAIS Studio ka DATABASE_URL env.
- API: Vercel handler = createApp().handler.
- Tests: vercel.test.js, boilerplate boot.

## Build Order (strict dependency)
Shared/Core → M1 Vault → M2 Models ∥ M3 Skills (parallel) → M4 Engine →
M5 Evidence/Chaining → M6 Providers → M7 Pipeline → M8 Voice ∥ M9
WhatsApp (parallel front doors) → M10 Control Room Shell → M11
Hosting/Boilerplate.

## Rewrite rule
Module aik aik karke nikle: pehle interface + tests, phir code move,
phir purani jagah se delete — behavior change alag commit mein. Modules nikal chuke hain; naya code module ke andar jaye, src shim sirf compatibility hai.

## Factory Modules (har worker ka apna module — adopted 2026-12-26)
Helium project-head phase 2 (AI Studio 131/131 reported), owner-review merge
repo mein: `modules/factories/<slug>/{data,backend,api,ui,test}.js` har
worker ke liye — main-office, architect, code, qa, research, design,
security, deploy, video, study. Helpers: `_runtime.js` (shared machinery,
execution injected), `_ui.js` (allowlist), `registry.js` (composition),
`routers.js` (route mounting).
- data.js: identity, contract, rules, lane, defaultModelId, starterSkills,
  voiceAliases, upstreamDependencies, freshContext, soleWriter/approvalGate,
  stateShape. Pure data, koi import nahi.
- backend.js: skill selection, model resolve, context pack, prompt, run
  (injected execution). Main Office: validateBrief/dispatch (injected,
  sibling import nahi)/collectReports.
- api.js: `GET /api/factories/<slug>`, `/skills`, `POST .../missions`,
  `POST .../run`; main-office `GET .../reports`. Auth server composition
  root par hai — factory routes bhi access key ke peeche hain.
- ui.js: renderHeader/renderPanel role callouts, served
  `/modules/factories/<slug>/ui.js` + `data.js`; live controller abhi bhi
  public/app.js (ESM cutover deferred, owner review).
- test.js: contract/lane/skills/context + assertNoCrossFactoryImports
  (factories aik dusre ko import nahi karti — sab Main Office se guzarta hai).
- Defaults: main-office/research/design/deploy workhorse flash-lite-3-5;
  architect/security brain helium (security fresh-context); code builder
  antigravity sole-writer upstream [architect]; qa workhorse fresh
  [architect,code]; video/study bulk flash-lite-3-5; deploy approval gate.
- Wiring: config FACTORIES registry se, skills STARTER factory data se,
  voice ALIASES factory data se, evidence UPSTREAM + fresh-context factory
  data se, models factory defaultModelId (= lane default), server routers
  mount + ui/data allowlist, package.json test glob factory tests shamil.
- Limits imaandari se: skills.json shared catalogue hai, engine shared
  injected hai, registry/routers composition hain — factory module apni
  identity/contract/skills/aliases/routes ka malik hai, machinery shared.

## Team Bus (workers aik team — adopted 2026-12-26)
Hydrogen project-head phase (AI Studio 136/136 reported), owner-review merge
repo mein: `modules/team-bus/{data,backend,api,ui,test}.js`. Factories sirf
Main Office ke through collaborate karti hain — 0 cross-factory imports
(factory tests assert karte hain).
- Service catalogue har factory ke data.js mein, 2 services har worker:
  main-office triage-brief/collect-reports (zero-model, quota 0);
  architect clarify-spec/scope-change; code implement-fix/trace-defect;
  qa test-plan/regression-check; research verify-facts/compare-options;
  design ui-spec/visual-asset-brief; security security-review/threat-check;
  deploy release-check/hosting-verify; video demo-script/caption-plan;
  study concept-brief/exam-drill. Har service: keywords + input/output
  contract (required fields validate hote hain).
- Routing deterministic: explicit serviceId ya keyword score; tie par
  `routing_ambiguous` 400 + candidates (model fallback sirf signaling,
  chhupa model call kabhi nahi).
- Lifecycle requested → accepted → done|blocked; execute helper ka child
  mission banata hai (parentMissionId/rootMissionId/serviceRequestId/
  teamDepth), quota 1 request = 1 mission helper lane par, repair/
  auto-recovery dusri request exception ke tor par record. Completed
  response requester ke agle buildContextPack mein (teamResponses/
  teamContext; QA/Security fresh-context mein checkTarget).
- Deadlock protection 409: self_loop, cycle_deadlock (ancestor chain +
  active edge), max_depth (MAX_TEAM_DEPTH 4).
- API: GET /api/team/services|status|requests, POST /api/team/requests,
  POST /api/team/requests/:id/accept|complete|block|execute,
  GET /api/missions/:id/timeline, per-factory GET .../services +
  POST .../request-service; /api/state mein teamStatus/teamServices/
  serviceRequests. Storage: serviceRequests collection cap 300.
- UI: #teamCard (team tab) — working/waiting/blocked/idle har factory,
  interactive team nodes (tap = us worker ki requests filter), service
  request form, who-helped-whom list, timeline panel + close button.
- Limits imaandari se: triggers explicit hain (API/UI), autonomous
  mid-mission nahi (aik request ke andar model bus nahi bula sakta);
  UI click-through browser/phone par abhi verify nahi.

## UI shell (Hydrogen overhaul, adopted 2026-12-26)
- public/index.html: factoryStrip, #mobileNav tab bar, data-panel
  work|team|projects|skills|setup, #netError+retry (login se alag),
  board/skill filters, projectOut wrap, team timeline wrap,
  show/hide toggles, labels; dead per-factory controls removed.
- public/app.js: setActiveTab, classifyApiError (401=login, baqi=net),
  showNetError, withBusy double-tap guard, crDrafts draft preservation,
  copy webhook, listenOnce settled-once, voiceLang preserve.
- public/styles.css: mobile bottom nav + safe-area, toast above nav,
  44px/16px/tabular-nums, quota warn/danger, strip chips, team nodes.
- Tests: test/ui-audit-mobile.test.js (4) — suite 148/148.
- Deferred imaandari se: ES-module UI cutover (app.js controller rehta
  hai), real browser/phone click-through verify baqi.

## Fix-all audit modules (2026-12-26)
- storage: collections artifacts + whatsappDedupe, COLLECTION_CAPS,
  field-level mergeRecord + dedupeCollection in mergeStates.
- missions: uniqueWorkerId, lease token/fence/claimedAt, confirmClaim,
  quota phases + dispatchQuota, completeToVerify fence check.
- evidence: registerArtifact/registerEvidenceArtifacts/publicArtifact.
- whatsapp: claimDedupe (durable, cap 5000).
- server: httpStatusForError, prod auth guard, auth rate limit, minimal
  public healthz, /api/artifacts endpoints, request ids.
- UI: factory descriptor panel integrated, safeUrl https-only.
- Tests: test/fix-all-audit.test.js (7) — suite 148/148.

## Arena refine round (2026-12-26)
- Suite 159/159. UI redesign + backend defects, see REVIEW-2026-12-26.md.

## ChatGPT PR-review concurrency round (2026-12-26)
- storage: statusAt-aware status merge, lease fence, dedupe TTL/prune cap 20000.
- missions/workers: confirmQuota arbitration gate before model/fallback call.
- whatsapp: claimDedupe TTL, agent hash timestamp/window, retryFailedNotifications.
- server: clientIpFor proxy trust, retry drive on agent poll.
- Tests: test/concurrency-chatgpt-pr.test.js (11) — suite 179/179 declutter UI.
