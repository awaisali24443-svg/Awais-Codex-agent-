# WAIS Studio — Strategy A to Z (har step)

Owner: Awais Ali. Commander/PA: WAIS (Main Office). Live: Railway (long-lived process; Vercel is an optional serverless alternative, not the live host)
App code: `~/workspace/beast-factory-app/` · System files: `~/workspace/beast-system/`
Last updated: 2026-12-31 (correction note below; dated entries under it are history as of their dates). Har step ke saath status: ✅ done/live-verified · 🔄 chal raha hai · ⏳ baqi · 🔒 boundary (nahi hoga).

> **Correction (2026-12-31):** Live host Railway hai (supervisor tick wahan chalta hai); Vercel/Render optional alternatives hain — neeche purani entries mein "Vercel live/env" us waqt ki baat hai. Frontend ab `public/app-js/main.js` ES modules hai (`public/app.js` deleted, ESM cutover done). Backend chhote modules `modules/<name>/` mein hai, `backend.js` files re-export shims hain, purana 5-file stub layout deleted hai. Test baseline 2026-12-31 fix batches se pehle 488 tha; neeche ke counts apni date ke hain.
>
> **Step 1 login (2026-12-30, Awais order — 2026-12-28 access-key removal ulta):** Login gate ON hai. Server har data request bina login refuse karta hai (state/projects read, download/bundle, preview/app, settings, GitHub push, agent poll — sirf mutations nahi). `BEAST_ACCESS_KEY` host env mein lazmi hai (live: Railway Variables); production mein unset = fail closed 503, kabhi silently open nahi. Session = HttpOnly HMAC cookie 7 din, key rotate = sab sessions khatam, login guessing rate-limit. WhatsApp webhook session se exempt hai lekin apni HMAC signature + sender allowlist par fail-closed hai.

---

## A. Maqsad (Purpose)
- WAIS Studio Awais ki **apni factory** hai jis ke zariye wo **clients ke liye SaaS/projects** banata hai. WAIS Studio khud bikne wali product nahi hai. ✅
- WAIS = bhai/PA/commander: brief lena, kaam baantna, evidence check, report. Hard specialist kaam (coding waghera) expert worker factories ka hai. ✅
- Client ko tayyar product milta hai; client kabhi Awais ki model quota ko haath nahi lagata. ✅

## B. Structure — 10 Factories, aik maidan
- Aik website, sidebar se switch: **Main Office, Architect, Code, QA, Research, Design, Security, Deploy, Video, Study**. ✅
- Har factory: apna kaam, apna board (Queued → Running → Verify → Done), apni skills shelf, apni settings, apna model. ✅
- Factories aik dusre ko nahi janti, client se direct baat nahi karti. **WAIS hi join hai**: task aik ko, result lekar agle ko. ✅
- Mobile-first, multinational brand quality. ✅ (desktop live-verified; phone viewport Awais ke phone par final check baqi)

## C. Client Pipeline — step by step
1. **Intake**: client name, business, project name, features (UI form). ✅
2. **Spec mission**: Architect spec banata hai (1 request). ✅
3. **Spec approval gate**: Awais approve kare tabhi aage; baghair approval build nahi. ✅
4. **Build missions**: har feature aik mission, Code factory (sole writer). ✅
5. **QA + Security missions**: fresh context mein review. ✅
6. **Video/promo mission** agar chahiye. ✅
7. **Deploy approval gate**: Awais ki marzi ke baghair deploy nahi. ✅
8. **Deploy check + handover bundle**: client ko tayyar product + report. ✅
9. **Maintenance**: change request → work mission + regression QA mission → progress report. ✅
- Jhoota completion band hai: kaam adhoora ho to pipeline "waiting" dikhati hai, handover nahi banati. ✅
- **Artifact chaining + no self-certify (Helium AI Studio 2026-12-26)** ✅ code+tests, 🔄 deploy baqi: pipeline khud verify nahi karti (autoVerify default OFF; explicit true bhi partial/empty-artifact refuse), har mission ko upstream ka asal verified output milta hai (QA/Security fresh-context checkTarget mein), build verified hue baghair QA/Security/Video gated, stage kabhi peeche nahi, step mode aik mission/call, handover GET read-only.

## D. One Request Rule (quota ki jaan)
- **One request = one complete mission.** Context pehle se pack, sawaal batch mein, output contract fixed, self-check usi request ke andar. ✅
- Har mission ka `requestCount` aur quota ledger entry card par dikhta hai. Normal mission = exactly 1. ✅ live-verified 9/10 factories
- Sirf aik **repair round** allowed hai (dusri request, wajah likhi hui). Teesri kabhi nahi. ✅
- Crash/lease-expiry par resume hota hai, quota dobara nahi kat-ti (crash test proven). ✅
- Halki lane pehle; Brain sirf jab kaam asal mein mushkil ho ya workhorse fail ho. ✅

## E. Models — lanes aur asal IDs (AI Studio se verified 2026-12-24)
| Lane | Model | API ID | Roz limit (free study) | Status |
|---|---|---|---|---|
| Brain | Gemini Helium | `gemini-helium` | 20/day | ✅ free key par live chala |
| Builder | Antigravity Agent | `antigravity-preview-09-2026` | 100/day | ✅ LIVE DONE 2026-12-26 (1 request, 8 steps, 3 skills, sandbox file run) — Builder default |
| Backup brain | Gemini 4 Hydrogen | `gemini-4-hydrogen` | 20/day | ⚠️ aksar 503 high demand |
| Flash | 3.8 / 3.7 / 3.6 / 3.5 Flash, 3 Flash Preview | `gemini-3.8-flash` waghera | 20/day (3.7/3.5 RPD unconfirmed) | selectable |
| Workhorse | 3.5 Flash Lite | `gemini-3.5-flash-lite` | 500/day | ✅ live-verified |
| Workhorse 2 | 3.1 Flash Lite | `gemini-3.1-flash-lite` | 500/day | selectable |
| Bulk | Gemma 4 31B / 26B | `gemma-4-31b-it` / `gemma-4-26b-a4b-it` | 14,400/day | ⚠️ 503 dekha gaya |
| Router | Decision 2 | `gemini-decision-2` | 10,000/day | catalogue mein, mission model nahi |
| Memory | Embedding | ID nahi mili | — | 🔒 guess nahi hoga, disabled |
- Purani band IDs (`gemini-2.5-*`, `gemma-3-*`) khatam. ✅
- Default hamesha **live-proven** model: Brain=Helium, Builder=Antigravity (live DONE 2026-12-26, Helium backup), Workhorse/Bulk=3.5 Flash Lite. ✅
- Har model ki apni roz limit enforce hoti hai, API model ke hisaab se shared. ✅

## F. Model Switching (UI)
- Teen jagah: **task banate waqt, factory setting, global setting**. Precedence: mission > factory > global > lane default, card par "via …" likha aata hai. ✅
- Badalte hi toast + "Effective now" foran update. ✅ live-verified
- Jo model mission ke liye nahi (Decision/Embedding) disabled + wajah likhi hui. ✅
- Antigravity frontend mein selectable builder hai aur Code factory ka default hai (sandbox agent: code+files+web, card par interaction/environment/steps, files download button, auto-poll). ✅ live-verified

## G. Skills — 118 GitHub skills
- 17 skill mines se **118 curated skills** (10–13/factory), har factory starter top-3. 100+/factory jaan boojh kar nahi — unvetted bulk slop hota. ✅
- Mission mein skills inject hoti hain (Adopted marking starter ko override karti hai, Rejected kabhi inject nahi). ✅
- Worker ko evidence mein `skills_applied` exact wahi set likhna padta hai; mismatch = mission block, jhoota done nahi. ✅ live-verified har factory 3 skills
- Script/hook wali skills: pehle SKILL.md + scripts parho, sandbox trial, phir adopt. Bulk install kabhi nahi. 🔒
- Abhi catalogue guidance inject hoti hai, asal upstream SKILL.md nahi — vetting ke baad hi. ⏳

## H. Voice A to Z
- Bol kar task likho (Urdu ur-PK / English en-US), edit karke submit — auto-submit kabhi nahi. ✅ UI
- Voice commands baghair quota: "Research factory kholo", "task chalao", "status batao", "awaz band karo". ✅ parser tested
- Result/status bol kar sunna, har factory apni awaaz/speed/pitch/language, auto-read default off. ✅ UI
- Mission par voice note record/playback, transcript browser se — quota zero. ✅ UI
- Jo browser mic nahi de sakta, UI saaf kehti hai — fake feature nahi. Asal mic test Awais ke phone par baqi. ⏳

## H2. WhatsApp Front Door (fix #4, 2026-12-26)
- **Pehla route Awais ka chuna hua: WhatsApp Personal Agent** (Settings → Agents, late 2026 launch). Reported API (official public dev docs nahi, do integrators mutafiq — Awais ki asal key se live poll tak unverified): `api.whatsapp.com/agent/v1`, Bearer agent key, long-poll `/updates` (≤25s, aik waqt mein aik, dusra 409), `/messages` quoted reply, `/statuses` typing. ✅ code+tests
- Agent key Settings mein paste (AES-256-GCM vault, sirf ••••last4) ya env `WHATSAPP_AGENT_API_KEY`; chat/git mein kabhi nahi. `POST /api/whatsapp/agent/poll` aik cycle: wahi command router, message-id dedupe, non-text par imaandar text-only jawab, 409 = already-polling, 401/403 = blocked state + key regenerate ka ishara UI mein. ✅ tests
- Agent sirf creator ko message karta hai (allowlist nahi chahiye); agent chat **end-to-end encrypted nahi** — UI mein saaf warning. Background trigger parent Muse cron har minute poll endpoint; page khula ho to auto-poll toggle. Limits reported: send ≤12/min, fetch ≤15/min, 5 agents, limited countries (Pakistan rolling out). ⏳ live saboot Awais ki key + pehle 'status' message par
- Dusra route saath: **official WhatsApp Business Cloud API** (Meta Graph API). QR/linked-device bridge 🔒 kabhi nahi — number ban ka risk. ✅ code
- Webhook `/api/whatsapp/webhook`: hub challenge + HMAC signature check + sender allowlist (khaali allowlist = koi nahi). ✅ tests
- Commands quota-free (EN + Roman Urdu): `status`/`hal`, `factories`, `quota`, `task code: <kaam>`, `run code`/`chalao`, `madad`. Sirf `run` mission ki wahi 1 request leta hai. ✅ tests
- Mission done/blocked/failed par allowlist numbers ko notification; duplicate webhook dobara nahi chalta. ✅ tests
- Token/number na ho to jawab outbox mein `not-configured` likha jata hai — fake "sent" kabhi nahi; Settings panel mein missing env names + webhook URL + log dikhta hai. ✅
- ⏳ Live test baqi: Awais ko Meta app + business number + permanent token + app secret + verify token + apna allowlist number dena hai (exact steps `WHATSAPP-SETUP.md`). Pehle Meta ke test number par, asal personal number kabhi nahi.

## I. Engine (deterministic factory, probabilistic workers)
- State machine: illegal transition refuse. Leased idempotent queue + heartbeat + checkpoint resume. ✅
- Code factory sole writer per project; parallel sirf read-only (Research/QA/Security). ✅
- Context pack andar, structured evidence bahar — code validate karta hai, model ki baat par bharosa nahi. ✅
- Evidence: structured JSON output + mazboot parser; invalid reply par raw snippet card par, task atakta nahi. ✅
- Model error: 503/high-demand/timeout par **auto-recovery** (neeche), baqi errors par task blocked + exact error + Requeue / one-tap model switch. ✅
- Antigravity mission: aik background interaction = aik request; lamba sandbox build poll se resume hota hai, dusri interaction/quota kabhi nahi. ✅ live DONE 2026-12-26
- **503 auto-recovery (fix 3)** ✅ code / 🔄 deploy+live-test baqi: 503/high-demand/timeout output se pehle aaye to engine khud aik dafa fallback model par retry karta hai (Antigravity create 503→Helium, brain/builder→3.5 Flash Lite, workhorse/bulk→dusra Flash Lite) — yehi repair request hai, requestCount 2, dono ledger mein wajah `auto-recovery: <model> 503` ke saath, card par switch dikhta hai. Auth/quota/validation error par kabhi auto-retry nahi; fallback bhi fail ya us ki RPD khatam to honest blocked; teesri request kabhi nahi. Client pipeline missions ko bhi yehi recovery milti hai.
- Sandbox files download: root path live 404 ("Directory not found or is empty") diya 2026-12-26, is liye documented variants tartib se try hote hain (workspace recursive → legacy files download → root recursive → root), jeetne wala variant response header mein; sab fail to har variant ka status likh kar honest 502. 🔄 variant success live-proven nahi, parent re-test karega.

## J. Storage
- Abhi: Vercel par JSON store ephemeral tha — **Postgres (Neon) fix chal raha hai**: `DATABASE_URL` ho to state Postgres mein, write confirm ho tabhi success jawab, do instances takrayen to merge, koi mission ghayab nahi. 🔄 code deploy ho gaya, database connect ho raha hai
- Health sach bolta hai: `storage: postgres | json-ephemeral | json-file`; DB band ho to 503, fake-ok kabhi nahi. ✅ code
- Voice-note audio bhi usi document mein — is scale par theek, bara data ho to alag tables/object storage future. ⏳

## K. Keys aur Quota Boundary
- **Aik Google project, aik global key** sab factories ke liye (AI Studio "Gemini Project", key naam `beast-factory`, Vercel env mein). ✅
- Per-factory key wala phase UI mein bana hua hai lekin **inactive** hai (Awais ka order). ✅
- 🔒 **Separate projects bana kar free quota multiply nahi hoga** — quota per project hai, aik hi pipeline ko projects mein baantna Google terms ke khilaf hai aur account suspension ka risk client kaam ke beech mein hai. Awais ne risk manzoor kiya tha, boundary phir bhi khari hai. Factory kabhi asal alag product bane (apne users/billing) to us ka apna project jaiz hoga.
- Keys kabhi chat/prompt/git mein nahi; vault/server env sirf. Access key se app lock hai, ghalat key par saaf error. ✅

## L. Hosting
- Vercel free (beast-factory.vercel.app), GitHub branch `beast-factory` se auto-deploy. ✅
- Render free limit khatam, Koyeb band — dono try karke saboot ke saath chhode. ✅
- Har deploy ke baad live check: health, auth 401, skills 118, asal task. Push hona live hone ka saboot nahi. ✅ rule

## M. Boilerplate (client speed)
- `boilerplate/` zero-dep SaaS template: auth, tenant isolation (cross-tenant refuse), admin shell, PWA, billing honestly stubbed. ✅ boot-verified
- Maqsad: har client ~70% tayyar se shuru ho. TypeScript version ka faisla Awais ka baqi. ⏳

## N. Testing Rule (real user, UI se kaam tak)
- Har feature: entry point se click, result, saved state — code/test pass akela saboot nahi. ✅
- Negative case bhi: ghalat key, duplicate, empty, lamba text, refresh, double-click, logout/login. ✅
- Live surface par verify, phir claim. Half-dead/untested alag likho. ✅
- 25 Dec verdict: **READY** — 10/10 factories DONE, UI round 8 PASS/1 partial, defects fix, 50/50 tests, live checks PASS. ✅

## O. Fix Queue — "sab theek karo aik kai baad aik" (2026-12-26)
1. ✅ **Postgres database** — Neon live, `storage: postgres`, proof mission redeploy ke baad bhi zinda
2. ✅ **Antigravity backend + frontend** — live DONE 2026-12-26 (1 request, 8 steps, 3 skills); Builder default Antigravity, Helium backup; files download variants wired, live re-test baqi
3. 🔄 **503 auto-recovery** — code+tests done (72/72), busy model par khud switch + complete; deploy + live-test baqi
4. 🔄 **WhatsApp front door** — code+tests done (109/109 suite): Personal Agent route pehle (key paste/vault, poll endpoint, cron trigger parent ke paas) + Cloud API saath; deploy + Awais ki agent key paste + pehla live `status` baqi (`WHATSAPP-SETUP.md`)
5. ⏳ **Voice phone test** — Awais ke phone par exact steps ke saath
6. 🔄 **Helium findings** — code+tests done (109/109): artifact-chaining pipeline, webhook fail-closed (secret lazmi), vault per-cipher salt, quota lane fix, CSP, UI double-submit/prompt-hataya; deploy + live verify baqi. Boilerplate hardened; deferred imaandari se: whole-state jsonb redesign, UI ESM cutover. Modules adopted: `modules/*` + har worker ka apna `modules/factories/<slug>/` module + `modules/team-bus/` (workers aik team: service catalogue 2/worker, Main Office routing, child missions, deadlock 409, timeline, #teamCard; Hydrogen phase, owner-review merge), plan `MODULES-A-TO-Z.md`.
- Har fix: tests → deploy (Allow card Awais ka) → live verify → agli fix.

## P. Roz ka Kaam (operating rhythm)
- Subah: quota lanes dekho (Brain 20 sab se qeemti — Helium sirf mushkil kaam par).
- Client kaam: intake → spec approval → build/QA/security → deploy approval → handover. Gate skip nahi.
- Task block ho: card par exact error parho → Requeue ya model switch. Repair sirf aik.
- Din ke aakhir: jo done hua us ka evidence card par hai; jo nahi hua wo blocked likha hai — andaza nahi.

## Q. Kabhi Nahi (never list)
- 🔒 Fake result/done, fake skills-applied, fake voice, fake storage-saved.
- 🔒 Quota multiply karne ke liye alag projects/keys ka jaal.
- 🔒 Keys/secrets chat, git, prompt, ya report mein.
- 🔒 Baghair approval deploy/client ko kuch bhejna.
- 🔒 Unvetted skill script chalana.
- 🔒 Claim live se aage: jo deploy nahi, wo "ready" nahi.

## R. Agle Bade Faisle (Awais ke)
- Pehla asal client project kab aur kaun sa?
- Boilerplate TypeScript mein banana hai ya zero-dep hi rakhen?
- WhatsApp Personal Agent: Settings → Agents mein WAIS Studio agent bana kar key WAIS Studio Settings mein paste karna (`WHATSAPP-SETUP.md`); Cloud API route chahiye to Meta app + alag business number baad mein.
- Voice phone test ka result.

---
*Ye file strategy ka asal record hai. Jab koi step badle, pehle ye file update hogi, phir kaam hoga — taake plan aur asal hamesha aik hon.*

## UI overhaul (Hydrogen audit, adopted 2026-12-26, 148/148 local)
- 4500px scroll wall khatam: tab panels work|team|projects|skills|setup,
  sticky bottom mobileNav (safe-area), factoryStrip 1-tap factory bar.
- Network error alag #netError + retry; sirf 401 login par le jata hai.
- Board filter, skill search clear + state filter, mission objective
  textarea, project output wrap (title/summary/close/collapsible raw JSON),
  team nodes interactive (filter) + timeline panel with close, copy
  webhook URL, show/hide password toggles, labels, dead per-factory key
  controls removed (inactive note rehta hai).
- Voice: listenOnce terminal callback aik dafa, runVoiceCommand error
  handling + double-fire guard, voiceLang form reset/render se reset nahi.
- Double-tap guard withBusy/act; change-request drafts poll re-render
  mein preserve. Styles: 44px touch, 16px inputs, tabular nums, compact
  topbar, toast mobile nav ke upar, quota warn/danger.
- ESM UI cutover abhi bhi deferred (public/app.js live controller;
  vercel includeFiles modules/** pehle se hai). UI click-through
  browser/phone par verify baqi hai.

## Fix-all round (ChatGPT real-code audit BF-01..BF-14, 2026-12-26, 148/148 local)
- BF-01 atomic claim: unique worker ids, lease token+fence+claimedAt,
  first claim wins merge, confirmClaim flush+refresh+token check before
  any model call (claim_lost = no spend).
- BF-02 quota: unique mission+requestNumber, merge dedupe by
  idempotencyKey, phases reserved->dispatched->spent/confirmed,
  dispatched crash-resume reuses same entry.
- BF-03 field-level merge: arrays union, status monotonic, counters max,
  checkpoint newer, lease first-claim — same-record edits survive.
- BF-04 WhatsApp dedupe apni collection (cap 5000, merge-union), display
  history trim se alag; notify/cloud/agent teeno isi se.
- BF-05 HTTP error classes 400/401/403/404/409/429/503/500 + request id;
  BF-06 production auth guard (no key = refuse start); BF-07 per-IP
  failed-auth rate limit (10/5min -> 5min lock, 429); BF-09 public
  /healthz minimal, diagnostics key ke peeche.
- BF-11 artifact registry: versioned records hash/parent/producer/status,
  capped content, GET /api/artifacts + /:id/download, evidence se auto.
- BF-13 factory ui.js descriptors live UI mein integrated (contract &
  rules panel, dynamic import); safeUrl https-only.
- BF-14 concurrency tests (test/fix-all-audit.test.js, 7); caps:
  checkpoints/artifacts 1000, dedupe 5000, serviceRequests 1000.
- Deferred imaandari se: normalized per-table Postgres (whole-doc +
  field-merge abhi), object storage for voice audio/artifacts, multi-user
  resource authz (single-owner design), ESM UI cutover, browser/phone
  click-through. Deploy parent ke paas.

## Arena Agent Mode refine (PR #3, adopted locally 2026-12-26, 159/159)
- UI scratch redesign (public/index.html, styles.css, app.js — same ids/hooks/APIs), backend line-by-line refine: 11 defects fixed (transition-log from, UTF-8 chunk split, error statuses 400/409/429, Postgres merge clone crash, WhatsApp per-message isolation, team-bus false cycle + stuck request, store id/createdAt forgery, pipeline intake whitelist, SSE dead-client + headers, context:null).
- Tests 159/159 (11 new test/refine-2026-12-26.test.js), demo exit 0, smoke root/healthz/state 401/200. Detail: REVIEW-2026-12-26.md. Deploy pending Allow card.

## ChatGPT PR-review concurrency round (2026-12-26, 170/170 declutter UI local)
- BF-03 statusAt merge: newer queued (requeue/repair) beats blocked/failed/verify; done terminal; lease fence arbitration (newer attempt fences, same attempt first claim, non-running clears lease).
- BF-01/02 confirmClaim + confirmQuota gates: flush+refresh before model call; quota arbitration spent-first/earliest-reserve, excess released pre-call; duplicate ledger rows count once (lane + model RPD).
- BF-15/16 dedupe claimedAt/expiresAt 45d TTL, cap 20000, expired pruned before eviction; agent content-hash includes provider timestamp or 15-min window so repeated "status" runs, redelivery dedupes.
- BF-17 x-forwarded-for trusted only on Vercel/BEAST_TRUST_PROXY=1, else socket IP. BF-18 failed WhatsApp notifications retry queue (backoff 1m/5m/25m/2h, max 5, driven by agent-poll cron), retry reuses outbox record.
- Tests 170/170 declutter UI (11 new test/concurrency-chatgpt-pr.test.js: 50 claims, quota race, requeue merge, duplicate webhook, repeated agent msg, retry, proxy trust), demo exit 0.
- Honest limit: whole-document Postgres still cannot give true DB transactions/unique constraints; gates+merge arbitration prevent double-spend in tested races, per-table Postgres remains the real transactional fix. Deploy pending Allow card, no push by subagent.
- Agent residuals round: confirmQuota also arbitrates per-model RPD (modelRpd stored on ledger, catalogue fallback, shared API-model counting); render.yaml BEAST_TRUST_PROXY=1 + .env.example note; BF-18 retries also driven by webhook + /api/state, agent-channel sends retry with backoff, concurrent-driver claim guard (WeakSet + retryClaim); BF-16 no-timestamp bucket 15m→2m; tests +5 (model-RPD race, equal-ms claims, dedupe cap, no-ts repeat, agent retry/concurrent) = 170/170 declutter UI, demo exit 0.

## Claude audit round (2026-12-26, 179/179)
Fixed: boilerplate per-tenant token (hashed, issued once; shared key alone cannot pick a tenant; record id forgery closed), quota day = Pacific (Google reset), 55s run deadline (40s first call, recovery only with >=15s left), 429 classified (retryDelay + Pacific reset, no auto-retry burn), recordRequest idempotent per requestNumber + cap, double-run inFlight guard, gate approvals stage-checked + idempotent, WhatsApp dedupe pending/done (stale pending reprocessable — crash cannot lose task), voice Urdu-script commands mapped, refresh merges dirty local edits instead of overwriting.
Honest defer: whole-document Postgres still no true DB transactions (per-table = real fix); boilerplate tenants in-memory (persist per client build); Agent provider payload shape unverified.

## GitHub integration module (2026-12-27, local only — not pushed/deployed)
- Goal: after Awais approves the deploy gate, WAIS Studio pushes verified
  project artifacts to GitHub and reports repo URL + commit SHA; deployment
  itself stays behind the existing deploy approval (no auto-deploy).
- New isolated module `modules/github/` (backend/data/api/ui/test
  descriptors, zero cross-factory imports): GitHub REST client over fetch,
  token ONLY from server env `GITHUB_TOKEN`; never stored in the store,
  never logged, redacted from every error; health/settings expose only
  `githubConfigured` boolean (no token, no hint).
- Client surface: status/configured, get repo, create repo (private by
  default), create branch, upsert files via Contents API (create vs update
  by existing sha), open PR, list recent workflow runs / deployments.
  Missing token = fail closed with a clear error; pipeline push becomes a
  dry-run preview naming repo/branch/files instead of a fake success.
- Pipeline wiring: `pushProjectToGitHub` refuses unless the deploy gate is
  approved for that project (409), refuses unverified/empty artifacts,
  pushes to a named repo/branch (default branch `wais-studio/<slug>`),
  records `project.github = {repo, branch, url, commitSha, at}` + run log.
  HTTP: `GET /api/github/status`, `POST /api/projects/:id/github-push`
  (access-key auth like every /api route).
- PAT setup (Awais, later): fine-grained PAT, 90-day expiry, only the
  repos WAIS Studio may touch; permissions Contents RW, Pull requests RW,
  Metadata RO, plus Administration RW ONLY if WAIS Studio must create new
  client repos. Put it in Vercel env as `GITHUB_TOKEN`, then redeploy.
  Never paste the token in chat/code/store.
- Honest limits: no live GitHub call has been made (no token yet); Vercel
  deploy triggering/verification from the pushed repo is NOT wired —
  push + workflow/deployment status read only. Live test after PAT lands.

## Backend hardening batch 1 + provider-retry ladder (2026-12-27, local only — coordinator pushes once)

Research decisions (sources recorded, not re-derived):
- GitHub PR flow per REST docs https://docs.github.com/en/rest/pulls/pulls
  (list open PRs by head `owner:branch` + base, create only if none, 422 =
  list again) and fine-grained PAT permissions (Contents/Pull requests RW,
  Metadata RO; Administration/Repository creation only because WAIS Studio
  creates client repos). Token stays env-only `GITHUB_TOKEN`.
- Vercel deploy triggering from a pushed client repo needs a separate
  `VERCEL_TOKEN` — `GITHUB_TOKEN` is insufficient; not wired yet. Flag:
  Vercel Hobby is non-commercial; client SaaS hosting needs a plan check
  before selling deployments.
- Neon per-table Postgres deferred until measured pain (whole-document
  store + merge arbitration stands); hybrid strangler migration later,
  not a big-bang rewrite.
- Gemini retry per https://aistudio.google.com/docs/troubleshooting —
  exponential backoff + jitter, transient errors only (503/429-short/
  timeout). PerDay quota never retries.

What changed:
- `/healthz` key oracle closed: wrong supplied key counts toward lockout,
  lockout respected, diagnostics only for correct key while unlocked;
  hash-compare (sha256 + timingSafeEqual, no length leak); short key
  (<32 chars) surfaces `keyStrengthWarning` instead of locking Awais out.
  `clientIpFor` uses the LAST x-forwarded-for hop (platform-appended).
- Gate integrity: HTTP `run-pipeline` rejects autoApprove/autoVerify
  unless `BEAST_ALLOW_DEMO_FLAGS=1` outside production; `BEAST_MOCK` and
  `WHATSAPP_ALLOW_UNSIGNED_WEBHOOK` refused in production (fail closed).
- GitHub push blast radius: HTTP route ignores client owner/repo/branch/
  files (only dryRun). Real push requires deploy approval AND
  qa+security+video+deploy verified; dry-run preview allowed earlier,
  labelled partial with missing list (e.g. "security not verified").
  NOTE: live push on 2026-12-27 succeeded before Security was verified
  under the old approval-only gate — the new gate closes that.
  `.github/workflows/**` + `.git/**` blocked, secret scan refuses
  credential-shaped content (path only in error), default-branch push
  refused, 10s fetch timeout, GitHub `data.errors` preserved.
- PR after push: ensurePullRequest (list-open -> existing, else create,
  422 -> relist); record carries `pr {number,url,state,existing}` or
  `prError`; PR failure never throws after files landed.
- Duplicate repo collision: existing repo whose description is not
  "WAIS Studio client project: <name>" (or recorded by another project)
  is not reused — slug + `-` + projectId prefix instead; recorded repo
  kept on re-push.
- Caps/validation: evidence caps (summary 8000, artifacts 100x500,
  evidence 100x1000, risks 50x500, skills how 1000), voice notes max
  20/mission, artifact projectId/missionId must exist, `/api/state` +
  team timeline strip lease token (timeline also voice dataUrl).
- Recovery eligibility is structured: `mission.providerFailure` set only
  on the workers' provider-error path; legacy text fallback only before
  first recovery and never for verify-rejects (notes containing "503"
  grant nothing). 429 model errors eligible at cap; PerDay never.
- Delayed fallback: 503 sleeps 2-5s+jitter before fallback when deadline
  leaves >=15s; Retry-After/retryDelay + quotaId parsed; 429-short may
  delayed-fallback, 429 PerDay never. Ledger unchanged (1+1+ladder).
- Bounded provider-retry ladder (live evidence 2026-12-27: Security
  Flash Lite 503'd again on request 3 with no path left): structured
  provider failures only, rotate 3.5 Flash Lite -> 3.1 Flash Lite ->
  Gemma 4 31B -> back, backoff 1m -> 3m -> 8m + jitter stored as
  `nextRetryAt`, hard cap 6 total requests, each attempt in quota ledger
  (`provider-retry-N`). `recoveryEligible` only at/after `nextRetryAt`
  past first recovery; `/api/state` exposes `nextRetryAt`,
  `providerRetryCount`, `providerRetryCap`. Pipeline reports
  "waiting: provider retry at <time>" during backoff. Never infinite,
  never fake verify, non-provider failures never eligible.
- WhatsApp webhook: max 20 messages per payload; non-allowlisted senders
  dropped without reply.
- Run-by-mission: `POST /api/run-next {missionId}` claims that specific
  queued mission (lease/quota unchanged), 409 if not queued, 404 unknown.

## Backend hardening cycle 2 (2026-12-27, local only — coordinator pushes once)

Tests 216 -> 225/225 (`test/hardening-batch2.test.js`, +9; one UI marker
assertion updated for the light-state call shape, same intent).

- **Rate/concurrency limits**: per-IP token buckets on expensive authed
  ops — run group (run-next, run-pipeline, mission poll, factory
  run/request-service, team requests/execute) 30/min, github-push
  10/min, WhatsApp agent poll 30/min; max 4 concurrent expensive ops/IP.
  Honest 429 + `Retry-After` header + `retryAfterSec`, before any
  quota/provider work. Env-tunable (`BEAST_RATE_LIMIT_*`). LIMIT:
  in-memory = per-instance on serverless, so the effective ceiling
  scales with instance count; a shared store (Postgres/Redis counter)
  is the upgrade if abuse ever becomes real — not built now.
- **Boilerplate**: failed-auth lockout (10/5min -> 5min, access key AND
  tenant token), caps 100 tenants / 1000 records per tenant (429),
  `cache-control: no-store`, hash-compare access key + tenant token,
  same header set as main app. Still self-contained, tenants in-memory.
- **Headers**: HSTS only on https/prod (never plain-http localhost),
  `Permissions-Policy: microphone=(self), camera=(), geolocation=(),
  payment=()`, COOP/CORP `same-origin`; CSP unchanged.
- **Unified `redactSecrets()`** (`modules/security/backend.js`, zero
  imports): exact known values + shapes (Google AIza, GitHub PATs,
  Bearer, api-key/token/secret/password assignments, postgres URLs,
  sk-/JWT). Applied at: mission `blockedReason` storage (transition
  choke point — provider, verify-reject, ladder), raw-reply snippet,
  GitHub/DB error redactors (delegate), sandbox-files 502, top-level
  catch + server log, WhatsApp notification/outbox text + errors +
  command-error replies. Fake-shape tests only, no real secrets.
- **WhatsApp Personal Agent**: poll processes max 20 updates, reports
  `truncated` (not dedupe-claimed; next poll takes redelivery).
  `WHATSAPP_AGENT_BASE` must be https (http only localhost dev) or the
  poll refuses before sending the Bearer key (`agent_base_invalid`);
  panel state surfaces `baseValid/baseError`. Graph version must match
  `vNN.N`, phone-number id digits-only — invalid shape = `canSend`
  false + `invalid[]` names, never URL-path injection.
- **Catalogue split**: `GET /api/catalogue` (authed,
  `cache-control: private, max-age=3600`) = skills/mines/factories/
  lanes/models; `/api/state?light=1` excludes skills/mines (full state
  keeps them for compat). UI fetches catalogue once, polls light,
  merges, falls back to full state if catalogue fails. Measured on an
  empty store: full state 77,429 B -> light 49,431 B (−27,998 B, −36%
  per poll); catalogue 55,126 B once, browser-cached 1h.
- **Bounded autonomous Team Bus**: exactly one autonomous trigger —
  evidence-validation failure in `finishEvidence` auto-files ONE QA
  `regression-check` service request (`trigger:
  "auto-evidence-validation"`, recorded in history + run log,
  deduped per mission, depth/cycle/self-loop rules still enforced,
  refusal logged as `team.autoQaSkipped`). It is NOT auto-executed:
  spending the helper's request stays a human/Main Office action, so
  autonomy can never burn quota unattended. No other mid-mission
  autonomy; a running model still cannot call the bus in its one
  request.
- **Store growth metrics**: authed `/healthz` adds `storeBytes`
  (whole-document JSON bytes) + per-collection counts — the
  measurement gate for per-table Postgres migration: migrate when
  bytes/write latency actually hurt, decided from these numbers.
  Public healthz stays minimal.
- Honest limits unchanged: whole-document Postgres (no true DB
  transactions), boilerplate tenants in-memory, WhatsApp Agent payload
  shape unverified live, rate limits per-instance (above).

## Hardening round 2 — worker-BLOCKED repair + gate-state injection (2026-12-27)

Live evidence (19:52 PKT browser retest): Security provider-retry ladder
completed + verified, GitHub configured/test OK, then Deploy mission
worker-returned BLOCKED claiming awaiting final deployment approval +
production env details despite deploy gate approved; no repair control,
Run pipeline looped, handover/Push unreachable. Desktop: narrow main
column, white void, specialist list covered by menu.

Research basis (checked 2026-12-27): approval must be workflow state,
not a message the agent guesses at; human intervention triggers are
high-risk actions and exceeding failure thresholds, with run history
attached on escalation; retries classified + capped per run so loops
cannot burn budget (dev.to guardrails for workflow agents; agentdraft
human-in-the-loop approval as persisted state machine; approval-gate
design: approver sees structured state, pause/resume durable).

Fixes:
- **Gate-state injection**: every project mission context pack carries
  recorded spec/deploy approval + GitHub-configured boolean + stage
  (`buildGateState`/`formatGateState`, evidence module). Deploy contract
  in prompt: deliverable = checklist + smoke-test plan + rollback note;
  execution = Push to GitHub button after verification; blocked only
  for a named truly-absent input. Plan objective updated to match.
- **Worker-BLOCKED repair** (distinct from provider ladder): structured
  `workerBlocked` flag (summary/next/risks) at block time; classifier
  (`classifyWorkerBlocker`) separates false/stale blockers (approval
  claimed but recorded approved -> repair) from real human decisions
  (gate truly unapproved, GitHub unconfigured, repair cap spent ->
  exact decision + exact button surfaced in UI/pipeline nextAction).
  Repair = recorded round, corrected context (blocker + gate state)
  appended to mission, hard cap 2 rounds, reserve/record caps honour
  only the recorded approval; never fake-verify. Run pipeline
  auto-repairs once per run; mission card + project panel show
  "Repair & requeue (n/2)" or the decision text.
- **Next-action honesty**: every pipeline nextAction names a clickable
  control that exists (Verify & close / Approve spec|deploy / Repair &
  requeue / Run pipeline / Push to GitHub buttons).
- **Desktop layout**: >=860px main uses width beside 300px sidebar to
  1180px (was 760px cap = white void); specialist list scrolls in its
  own flex region with sidebar bottom padding reserving menu space (no
  overlap). Mobile unchanged. Look verdict remains Awais's.
- Tests 226 -> 230 (`test/hardening-round2.test.js` + layout assertion
  updated): gate injection, auto-repair to verify, cap + human-decision
  surfacing, layout/UI markers.

## Hardening round 3 — duplicate repair task + desktop specialist list (2026-12-27)

Live evidence: browser retest passed end-to-end (Deploy repair -> verify
-> handover -> Push + PR #1), residuals: project 6/7 done with an extra
queued Deploy mission (Deploy "2 active"), desktop left specialist list
not visible/clickable under Sections menu.

Root cause (duplicate): planMissions ran on every pipeline run and the
Deploy objective text had changed in round 2; objective was part of the
idempotency key, so planning created a second Deploy mission beside the
blocked original. Repair correctly requeued the original; the duplicate
stayed queued forever.

Research basis (checked 2026-12-27): retries must carry the same logical
identity — one stable idempotency key per intended effect, generated
outside the retried path, attempts recorded durably
(https://woml.org/blog/retry-safe-api-workflows/ ;
https://blog.codewithfaisal.com/articles/background-job-idempotent-retries).
Sidebar: fixed header/footer + flexible scrolling middle needs
flex:1 + min-height:0 + overflow-y:auto on the list, and no fixed
overlay reserving space via giant padding
(https://www.simmanchith.com/how-to/html-css/scrolling-flexbox-overflowing-content.html ;
https://css.dev/how-to/dashboard-layout).

Fixes:
- Stable pipeline identity: planMissions reuses the existing project
  mission for each stage (singleton factories architect/qa/security/
  deploy/video by factory; code by feature title) regardless of
  objective wording, and stamps new missions with
  `pipeline:<projectId>:<factory>[:feature]` idempotency keys. Repair
  always requeues the same mission; planning never creates a duplicate
  active pipeline task.
- Stale duplicates already in live data: `reconcileProjectDuplicates`
  runs at pipeline start — when a verified (done) same-stage mission
  exists, extra duplicates in any non-running, non-done state
  (queued/blocked/failed/verify) are marked `superseded` with recorded
  reason + supersededBy id (never deleted, never silently).
  Verify-state added 2026-12-27 after live retest: duplicate Deploy
  awaiting verify beside the verified one kept the project at 6/7
  ("2 active"); awaiting-verify is not in flight once a verified
  same-stage result exists — its output stays on the record, it just
  stops counting/blocking. Running duplicates and the verified
  mission are never superseded. Project counts exclude superseded
  from the denominator and show an honest "N superseded duplicate(s)"
  note. Superseded is terminal; merge rank places it above verify
  (done still supreme) so merges cannot resurrect it.
- Desktop sidebar: Sections menu node moves into the sidebar flow at
  >=860px (back outside on mobile, where fixed bottom nav must escape
  the transformed drawer); sidebar is a flex column — head, specialist
  list (flex:1, min-height:0, overflow-y:auto, overscroll contain),
  menu, foot — no 296px padding reservation, nothing overlays the
  list. Mobile unchanged. Look verdict remains Awais's.

## Butter-smooth UI (2026-12-27, local, awaiting Awais push permission)
Research: ~/workspace/research_notes/wais-studio-smooth-ui-20261227-1518/report.md
(Linear dim chrome, Claude warm paper, ChatGPT one composer, Gemini
shimmer status, Vercel mono/semantic, Raycast Cmd+K, Apple/Material
labelled bottom nav; official docs preferred there, values directional).
Implemented vanilla, no framework: warm-paper light + dark tokens
(system + manual toggle), one violet accent, semantic status with words,
type/spacing/radius/shadow tokens, mono tabular data; motion
100/150/220/300ms ease-out cubic-bezier(.16,1,.3,1), transform/opacity
only (zero layout transitions, test-enforced), reduced-motion +
reduced-transparency; floating sticky composer above labelled bottom
nav (Studio/Help/Projects/Skills/Settings), safe-area, 16px inputs,
>=44px targets; starter chips, shimmer status line collapsing to
Done/blocked/Ready, optimistic Working on submit; Cmd/Ctrl+K local
fuzzy palette (sections/specialists/projects/theme); diff-before-DOM
poll render (unchanged = no writes), rAF-batched, content-visibility
on result/skill blocks, hidden-tab poll pause (existing), Latest pill
instead of scroll yank. Send->Stop morph NOT added: runs are server
missions without a cancel endpoint — faking Stop would lie; status
line + card recovery remain the honest control. Look verdict is
Awais's phone check, not claimed here.

## Research round 2 implementation (2026-12-27, local, awaiting Awais push permission)
Research: ~/workspace/research_notes/wais-studio-everything-research-20261227-1522/report.md
(web-derived; official docs preferred there, secondary flagged; exact
Gemini/Antigravity quotas, WhatsApp Pakistan policy, Vercel rollback fields
remain unverified — not coded as facts).
Implemented (modules/reliability/ + wiring, tests test/research-round.test.js):
- P0-1: versioned conditional document writes already existed (NeonStore
  UPDATE ... WHERE version + 409-style merge/retry in storage); added
  missionEvents append-only trace (seq per mission, cap 5000) on
  create/transition/model-request, idempotencyKeys collection (Stripe
  pattern: replay same key+payload, 409 mismatch/in-flight, 24h retention,
  failed retryable) wired to POST /api/run-next and github-push via
  Idempotency-Key header/body; merge dedupes idempotency by scope:key,
  done wins.
- P0-2: AUTONOMY_CAPS server-set on every mission budget {maxSteps 25,
  maxModelCalls 6, maxTokensPerMission 120k estimate, deadlineMs 55s,
  maxParallel 3 enforced in claim, evaluatorIters 3 enforced on
  verify-reject}; approval gates already server-enforced (spec/deploy,
  push requires QA+Security+Video+Deploy verified).
- P0-3: Gemini wrapper audit — transient-only classify (503/timeout/
  429-short, PerDay never), backoff+jitter + ladder already present;
  added per-model circuit breaker (3 straight provider failures -> open
  60s, fallback skip recorded as mission event, success closes),
  quota ledger estTokens + estCostUsd (0 free-tier, pricing never
  invented), WAIS_DAILY_COST_CAP_USD hard cap when Awais sets it,
  structured JSON mime + parse/validate evidence (responseSchema still
  deliberately not sent: catalogue support varies, schema rejection
  would burn the one request), usageMetadata captured when sent.
- P0-5: WhatsApp signature verify + wamid dedupe already present;
  added ack-fast (202 after 3s, dedupe claim first, background
  continuation best-effort on serverless — durable record is claimed
  message + outbox), owner-only positioning text. POLICY RISK: Meta
  bars general-purpose AI assistant as primary WhatsApp Business
  functionality (research §6, secondary sources, Pakistan unverified);
  WAIS WhatsApp stays owner-only control channel, never a public
  assistant, web app remains primary.
- P1-6: GitHub Git Data API atomic multi-file commit (blob/tree/commit/
  ref, force:false) with Contents fallback recorded (atomic flag);
  secret scan + workflow-path refusal verified by tests; PR ensure
  idempotent already present.
- P1-9: authed /healthz metrics (success rate, events, requests,
  est tokens/cost, 429/503, fallbacks, approvals, pushes, PRs; public
  healthz stays minimal); golden evals = 36 deterministic assertions
  in tests (no live model quota).
- P2-10: voice ur-PK/en-US selector already present; added
  confirm-before-send for voice commands (interim transcript shown,
  explicit Confirm tap, voice never directly triggers side effects),
  feature-detect already present, no-Urdu-voice warning + TTS sentence
  chunking + lang-prefix voice pick.
Deferred with reasons: GitHub App migration (before multi-user/
commercial; PAT fine-grained 90d now), passkey auth (recovery/lockout
design + Awais devices), Neon per-table strangler (metrics gate:
storeBytes/collections in authed healthz; whole-doc versioned merge
holds at this scale), Vercel token/client deploy + Hobby-vs-Pro
(Awais decision, token blast radius), SSE (polling + existing SSE log
sufficient single-owner; revisit on latency pain).

## 3D design layer (2026-12-27, local, awaiting Awais push permission)
Awais order: "3d design ui". Tasteful depth over clutter, pure CSS/JS,
NO WebGL (mobile data + performance first; gradient orbs + perspective
grid floor instead of a 3D engine). Basis: MDN CSS transforms /
perspective / will-change guidance (transform+opacity composite without
layout), Apple HIG materials (glass only on floating controls:
https://developer.apple.com/design/human-interface-guidelines/materials),
Material 3 elevation/motion (https://m3.material.io/blog/m3-expressive-motion-theming),
smooth-UI research round patterns (Linear/Claude/ChatGPT calm chrome).
Implemented: depth shadow tokens (--depth-1/2/3), perspective containers,
mission/project/skill/team cards tilt max ~5-6deg on hover-capable
pointers only (rAF-throttled pointermove, transform only, disabled on
touch + prefers-reduced-motion, reset on leave), glass composer
(backdrop blur + depth shadow, reduced-transparency fallback), ambient
hero scene (3 gradient orbs slow drift + pointer parallax vars,
perspective grid floor rotateX(64deg) masked fade), 3D pipeline stepper
(raised gradient nodes, done filled/check, current scaled + accent ring,
horizontal scroll on mobile, stage label readable), badge/palette/toast
depth. Contrast/readability unchanged (text on surface tokens, orbs
behind hero only, z-index -1/-2, pointer-events none), >=44px targets
unchanged, zero layout transitions test-enforced, CSS/JS size budgets
in tests. Look verdict is Awais's phone check — not claimed here.

## Access key removed — open access (2026-12-28, owner decision) — SUPERSEDED 2026-12-30
> Historical only: Step 1 login (top of this file) reversed this. The
> `BEAST_ACCESS_KEY` gate is ON; do not treat the URL as open access.
Awais ordered "access key mukammal remove karo" AFTER an explicit risk
warning (anyone with the link can use Gemini quota, create projects,
and trigger Push to GitHub into his account) and confirmed again
"Access key remove kar ke push karo". Risk accepted by owner.
Removed completely: sign-in screen, key storage (stale localStorage
key forgotten on load), x-access-key header, API auth gate, failed-
auth lockout, BEAST_ACCESS_KEY production requirement, Settings/
logout key UI, authed healthz diagnostics (healthz is now liveness
only — no config/metrics leak). App opens directly to the studio;
first screen says "Write your task — specialist agents complete it."
with starter chips (stranger-test fixes: no "Welcome back", no
confusing trust line).
Kept: per-IP rate limits + concurrency caps, autonomy caps,
approval gates (autoApprove/autoVerify still refused over HTTP),
secret redaction, security headers/CSP, WhatsApp webhook HMAC
signature + sender allowlist (not access-key auth), GitHub/Gemini
tokens server-env only, never exposed. Boilerplate client-app
template keeps its own APP_ACCESS_KEY (separate generated apps).
Re-enable auth later if wanted: restore a gate in src/server.js
before the /api routes (check a server-env key / session), restore
login UI in public/index.html + app.js, set the env key on Vercel,
and flip test/open-access.test.js + auth assertions back. Until
then treat the URL as public: do not share it widely; quota caps
and rate limits are the only spend protection.

## Stranger-fix round (2026-12-28, Awais: "Haa fix karo")
From the stranger UX test (sharp outsider, no prior knowledge).
Access key stays removed (owner decision, link private) — not re-added.
Fixed: (1) hero heading/subtitle/chips follow the open section
(SECTION_CONTEXT/applySectionContext); specialist click and hash
navigation always open that specialist's Studio panel (goFactory +
hashchange setActiveTab("work")). (2) Counts single source:
boardMissions/boardCounts feed both board column headings and the
status line, so "N waiting for verify" equals the Verify column
(same specialist + search filter); Done consistent. (3) One composer
draft (localStorage beastDraft, migrates per-chat beastDraft:<slug>)
saved before every navigation and restored on return; restore never
wipes a stored draft. (4) Starter chips are complete briefs
(audience/goal/sections, compare+sources+recommendation,
severity+exact fix), still fill-not-send. (5) Help -> "Ask
specialist" (nav, heading, palette). (6) UI English consistently
(public pages, toasts, WhatsApp setup steps in Settings; WhatsApp
owner-command replies and spoken Urdu test sentence unchanged);
plain lane labels Deep/Fast/Bulk/Builder (internal lane ids
unchanged), internal service ids/tags hidden from stranger surfaces.
(7) Badge "Ready"/"Setup needed"/"Demo mode", never "Key
configured". (8) Model picker rows drop repeated "free quota
unconfirmed"; one honest note under the picker; Helium/Hydrogen
names kept. (9) Stepper labels Intake/Spec/Approve spec/Build/
QA check/Approve deploy/Handover/Maintenance (no spec/spec ✓).
Tests: test/stranger-fixes.test.js (10) + updated markers in
smooth-ui/ui-batch2/models-voice/whatsapp/research-round/
antigravity tests. Suite 262/262. Local only — push needs Awais
permission; look verdict is his phone check.

## Hydrogen planner + top-3 skills + per-agent keys (2026-12-28, local only)
Backend piece, LOCAL ONLY — no push without Awais permission.
- Planner (`modules/planner/`): EVERY user task (POST /api/missions with
  no projectId and plan !== false) is planned BEFORE its mission is
  created. Hydrogen is requested first with a long comprehensive prompt
  (6–12 steps, owners only from the 10 factory slugs, detailed detail +
  observable check per step, acceptance checks, risks, selected skills).
  On error/unparseable/invalid (<3 usable steps) the ladder falls back to
  Helium, then 3.5 Flash Lite, then a deterministic structured plan built
  in code. Every attempt is recorded honestly in
  plan.planner {requested:"hydrogen", used, fallbacks:[{model,error}]} —
  a fallback is never dressed up as Hydrogen. Invalid step owners are
  rerouted to main-office; all plan lengths are capped before storage.
  Plan shape: {goal, summary, steps:[{n,title,owner,detail,check}],
  checks, risks, skills:[names], planner, createdAt}, stored on
  mission.plan, summary appended to mission context, returned in the
  POST response. Mission factory = lead owner (first non-main-office
  step owner, else main-office). Deduplicated resubmission (same
  requested factory + title + objective while active, or same
  idempotencyKey) returns the existing mission + its plan with NO new
  planner call; dedupe key is anchored to the requested factory because
  the mission factory becomes the lead owner. plan:false and project
  missions keep the direct path, unplanned. Mock mode (BEAST_MOCK=1,
  non-prod): deterministic plan, planner.used="mock", no call. No key:
  deterministic plan, planner.used="structured-fallback", each ladder
  model recorded as key-not-configured, no call.
- Quota honesty: each REAL planner call (failed attempts included) is
  one row in the ONE quota ledger (kind:"planner", missionId:null,
  plannerMissionId set, lane/model/units/status spent). It counts toward
  lane budgets, per-model RPD and /api/state modelUse, and planner calls
  preflight the same lane + per-model caps BEFORE calling (a capped
  model is a recorded fallback, never a silent overspend). missionId is
  null on purpose: reserveQuota counts rows by missionId, so a planner
  row tied to the mission would eat its 1-request + 1-repair allowance
  and break request caps. Planner outcome also lands in missionEvents
  ("planned") + runLog. Planner ladder is time-budgeted inside the
  request window (55s ceiling, per-attempt timeout). Note: planner spend
  happens at task creation, before run-next's rate limit; lane/model
  caps are the spend protection (open-access risk already accepted).
- Skills top-3: selectSkills(store, factory, objective) is now
  relevance-ranked (token overlap name×6/what×3/why×1 + adopted boost 50
  + starter boost 15, rejected excluded, catalogue order breaks ties; the factory's own name is stripped from objective tokens so generic objectives keep starter order) and
  ALWAYS returns the top 3 eligible skills when the catalogue has any
  (fewer only if fewer eligible, e.g. almost all rejected). Return shape
  unchanged; source is per skill (adopted/starter-pack/relevance-ranked).
  This supersedes "adopted-only, cap 6" and "all starters rejected =>
  no skills": now the next-best eligible skills fill the top 3.
  buildContextPack passes mission.objective, injects mission.plan into
  the pack, and buildPrompt carries a PLAN block (summary, steps with
  owners, acceptance checks, risks) when a plan is present — including
  fresh-context QA/Security, since the plan is Main Office dispatch
  truth, not writer reasoning.
- Per-agent API keys: POST /api/settings/agent-key {factory, apiKey}
  stores settings.agentKeys[factory]={cipher,hint} encrypted via
  encryptSecret + BEAST_VAULT_SECRET (400 and NOT stored when the vault
  secret is unset); POST /api/settings/agent-key/clear {factory} removes
  it. /api/state settings.agentKeys = {slug:{configured,hint}} for all
  10 factories — cipher/full key never leave the server — plus
  settings.agentKeysNote. Keys are ORGANIZATION-ONLY: resolveApiKey is
  unchanged, one global/env key runs everything (planner included), one
  quota ledger, one set of caps, perFactoryKeysActive stays false. Do
  NOT wire separate keys/projects to multiply free quota — that boundary
  stands however the keys are labelled.
- Audit fixes (2026-12-28, Awais uploaded audit): (1) Evidence artifacts
  — the 500-char cap rejected full HTML deliverables. Now artifacts may
  be long strings (the body) or structured {name, content, summary?}
  up to the 200k registry cap; registerEvidenceArtifacts stores the
  EXACT body in the artifacts registry (downloadable, sha256, versioned)
  and evidence keeps name + summary + sha string plus
  evidence.artifactRefs [{id,name,summary,sha256,bytes,version}].
  Summary fields stay capped (evidence summary 8000, artifact summary
  500); max 20 artifacts. Output contract now demands the real body in
  content. finishEvidence needed no change: it registers artifacts
  before storing evidence, and registration normalizes in place.
  (2) Build requests: isBuildRequest + BUILD RULE in the planner prompt,
  validatePlan repair (insert/move code build-artifact step to lead,
  flagged buildArtifactEnforced), and deterministic fallback all enforce
  a code-owned build-artifact step with lead owner code (design polish
  may follow); PRD-only plan for a build request is a failure. Explicit
  doc-only asks ("PRD only", "no code") are exempt. (3) Clear reason
  strings: run-on-running 409 {reason:"already_running", detail, no
  quota spent}, mission_not_queued, queue_empty detail, sandbox poll
  409 reason sandbox_not_started / mission_not_running, sandbox files
  400 reason sandbox_files_unavailable — each with a plain detail.
  Auth NOT re-added (owner removed it, link private).
- Suite after this round: 229/262 pass. 33 failures = 29 UI-marker/
  layout assertions against the parallel clean-front UI rewrite
  (public/*, not this backend piece) + 4 assertions encoding the OLD
  behavior this round intentionally supersedes (adopted-only skills,
  adopted cap 6, all-starters-rejected => no skills, 500-char artifact
  cap). Planner module tests: 5/5 (node --test modules/planner/test.js;
  not in package.json glob). Requested-specialist routing: a task
  submitted from a named specialist with no clearer keyword/model owner
  leads with that specialist (prompt hint + deterministic lead +
  all-main-office plan repair), so generic objectives are not stranded
  in Main Office.

## Clean-front redesign + Hydrogen planner + Skill Loader (2026-12-28, Awais)
Front = clean WAIS only: greeting + one composer + result stream +
Studio/Projects/Settings. Specialists/skills/ask-specialist/lanes/
model-picker/log/quota/WhatsApp-settings clutter removed from UI;
agents run backend. Result card evidence line: plan summary +
specialists on plan steps + skills used. Settings = one API keys
page: per-agent keys (10), encrypted server-side, masked hints only,
organization-only — separate keys/projects must NOT multiply free
quota; one global key + one quota ledger/caps run everything.
Every user task (no small tasks): Hydrogen makes long structured
plan first (goal/steps/owner per step/checks/risks), ladder
hydrogen -> helium -> flash-lite-3-5 -> deterministic, attempts
recorded; build requests must include code-owned build-artifact
step, lead owner code (PRD-only = failure). Planner calls count in
the one quota ledger (kind planner). Skills: 118 catalogue backend,
top-3 relevance per task always injected + evidence. Skill Loader:
curated 21 orchestration SKILL.md cached in skills/ from Awais's
115+ list (2 manual-review repo-roots, 2 fetch 404 skipped+flagged),
data/skills_registry.json, routeSkillsForTask max 1-2 per task
progressive disclosure into worker prompt, loadedSkills logged.
SAFETY: skills are prompt templates only — downloaded shell/scripts
are NEVER auto-executed; sanitize strips shell fences and
curl/wget/rm/install/run lines. Audit fixes: >500-char HTML
artifacts accepted, body stored in artifact registry separate from
evidence summary, sandboxed in-app preview + download (no public
preview URL), board overlap gone (result stream), run-on-running /
sandbox-disabled reasons in plain text. Auth stays removed (owner
decision, link private) — audit login demand not re-added.
Tests 282/282. Local only; push needs Awais permission, look
verdict is his phone check.

## Sprint: Preview / Export / Deploy / Reliability (2026-12-28)
Owner decision: security/login Awais handles later; access key NOT
re-added. P1 real preview: artifact content and summary are separate
fields; summary-only artifacts have empty content + summaryOnly flag
and preview/download refuse with a clear reason instead of serving
the summary stub (896-byte bug root cause). Preview modal: sandboxed
iframe srcDoc, Desktop/Mobile sizes, version selector with diff
summary (+lines/-lines/bytes), Refresh, Open full. Shareable preview
route GET /preview/:artifactId (CSP sandbox) renders the stored body.
P2 export: download = full body, exact filename (index.html), size
shown on artifact rows, summary-only warning; ZIP bundle
(GET /api/artifacts/:id/bundle) = latest body artifacts + README
manifest, summary-only listed as warnings, never stub files.
P3 deploy: Deploy button -> approval step -> GitHub Pages via
existing GitHub module (public preview repo, upsert index.html,
Pages API enable); live URL only after Pages confirms, status/logs/
rollback (previous version redeploy) recorded in deployments.
Without GITHUB_TOKEN: honest deploy-ready bundle + note, NO fake URL.
P4 reliability: classifyIntent (build->Code, research->Research,
planning->PRD/architect), clarifyBrief max 3 questions then stated
assumptions (proceeds, never blocks), intent+clarify on every plan,
5 STANDARD_BRIEFS tested end-to-end at plan level; retry/repair caps
unchanged (provider ladder + worker repair, clear reasons).
P5 evals: modules/evals — run timeline (missionEvents), cost per
run/agent (quota ledger estimate), eval checklist (instruction,
completeness, visual, code validity, safety) with score, final
report MD export (GET /api/missions/:id/report?format=md, trace at
/trace). P6 portfolio drafts in docs/portfolio/ (landing, demo
script <2min, case study, architecture; screenshots not faked).
Acceptance: test artifact GTA 6 landing HTML renders at /preview
(not summary), download byte-identical. Local only — push needs
Awais permission.

## Core-flow fix: silent failure + artifact stub (2026-12-28, Noor Coffee test)
Root causes: (1) POST /api/missions planned (up to 55s) BEFORE creating
the mission, so a client timeout/killed function left no card at all;
client errors were a 6s toast only. (2) Evidence validation allowed
status done with name/summary-only artifacts, so a claimed 26,775-byte
page could land in verify as an 896-byte prose stub; legacy stubs had
prose in content with summaryOnly unset, so preview rendered prose.
Fix: mission is created + flushed BEFORE planning (submission.state
planning -> planned, lead factory updated while queued, planner crash
-> deterministic plan, run during planning = visible 409, unlocks at
90s). Client: optimistic pending card instantly, persistent error card
(reason + Retry + Dismiss, localStorage) on any failure, same
idempotency key on retry (timeout-after-save finds the same mission,
blocked missions requeue), board filter cleared on submit, error toast
12s. Artifact: build gate in validateEvidence (done build needs a real
artifact body, else blocked with exact repair reason), complete HTML
salvaged from summary/evidence/raw reply into content, prose-as-html
never stored as body, legacy stub classifier (isSummaryStub) makes
preview/download/deploy refuse old stubs, summary-only rows get
Regenerate (POST /api/artifacts/:id/regenerate -> code mission).
Tests 296/296 (6 new core-flow regressions). Local only; push needs
Awais permission.

## Audit P0/P1 fix round (2026-12-28, local only, NO push)
Auth NOT re-added (owner decision) — risk stands: open app, anyone with
the link can spend quota/push/deploy within rate limits + approval
gates. Re-enable = auth gate before /api + login UI.
P0-1 Send lock: real #sendBtn locked (old selector hit hidden voice
confirm), submitInFlight joins double-tap to same submission/idempotency
key. P0-2 GitHub project push: real artifact bodies (latest per name
from done project missions) pushed as files; README/WAIS-ARTIFACTS.md
labelled summary index; summary-only real push blocked 409
(summary_only_artifacts), dry-run labelled SUMMARY-ONLY; gate adds spec
approval + code done WITH real body (server pushGateMissing + UI mirror).
P0-3 Preview deploy: repo unique per artifact id, ownership marker
(description) checked before reuse (mismatch = refuse, nothing
overwritten), Pages htmlUrl null = pages-pending + liveUrl null, never
invented github.io / never "live" unconfirmed. P0-4 Resume: stale
planning (>90s) replans on same-key retry and plan-first on Run
(generic run too), claimNext/claimMission/runMission never run
unplanned, lease-expired running reclaimable via Run/Reclaim button +
pipeline reclaim (valid lease still holds). P0-5 Skill loader on
Vercel: vercel.json includeFiles += data/skills_registry.json +
skills/*.md; registry loaded/cached count in /api/state
server.skillRegistry + /healthz skillRegistryLoaded.
P1: planner POST /api/missions rate-limited (planner bucket 30/min/IP,
env-tunable, per-instance on serverless); quota ledger row inserted
BEFORE each planner call (dispatched) and updated after (spent+outcome)
so killed calls keep spend; breaker records planner/fallback/worker
fallback outcomes; planner ladder stops on 400/401/403. Settings merge
per sub-key (agentKeys/factoryModels/factoryVoice/circuitBreakers/
voice/whatsappAgentState, deletions honoured); deployments is a real
collection (merge unions by id, cap 1000). WhatsApp ack-fast: json()
no longer awaits pending work on webhook (ackFast ctx). Cost:
estimateCostUsd non-zero planning rate (default $0.0001/1k tokens,
WAIS_EST_COST_PER_1K_TOKENS_USD override; estimate, not billing) in
mission+planner ledger, cap checks projected cost; maxModelCalls=6
enforced in reserve/record/planner ladder, deadlineMs enforced in
worker run + planner budget. UI: poll no longer freezes on composer
focus (only defers inside re-rendered containers, with stale/waiting
note), load sequencing (latest wins) + stale indicator, preview dead
buttons disabled with visible reason + sticky head/Close, demo badge
visible on mobile. Artifact oversize: HTTP 400 (no silent truncate),
registry truncate flag/warning surfaced; ZIP bundle filename collisions
disambiguated + latest-with-body wins. Deploy/push/regenerate UI
idempotency keys (pending key reused, cleared on success) + server
replay/dedupe. Partial build with zero artifacts blocked by evidence
gate. Tests 309/309 (13 new audit regressions; healthz/push-gate/UI
expectations updated to new honest behaviour). Local only — push needs
Awais permission + Allow; look verdict is his phone check.

## Internal orchestration (2026-12-30, Awais order, LOCAL ONLY — not pushed)
Supervisor pattern: Hydrogen plan steps are now DISPATCHED as child
missions to owner agents (modules/orchestration), not just injected as
text into one lead mission. DAG from plan (explicit dependsOn from
planner, else sequential; consecutive independent research/design/
study/architect steps run as parallel waves, studio cap 3 incl. root
lease). Handoff context carries dependency evidence + artifact names.
QA cross-check step appended when plan lacks one; Security gate for
sensitive objectives. Failed step: repair rounds cap 2 with exact
defect, then visible block (reason on card, Resume keeps done steps).
Resumable across serverless windows: state on root mission, deadline
pause + killed-window heal, done steps never rerun. Caps: 12 steps,
25 model calls/orchestration, one global key + one quota ledger (each
child reserves its own). Skill Loader per step (max 2, sanitized,
logged in missionEvents + evidence line): supervisor/parallel/handoff/
circuit-breaker patterns from Awais's 100+ list (21 cached skills).
Child missions hidden from stream (evidence line shows team progress).
Tests 316/316 incl. 7 orchestration (DAG, parallel, handoff, repair
cap+resume, deadline pause, mock E2E big build). Live model E2E not
run (no quota spend without Awais word); push needs his permission.

## Orchestration gaps implemented (2026-12-30, local, not pushed)
Research: wais-studio-orchestration-gaps + orchestration-exhaustive-study.
Already existed (verified): checkpoint/resume on root mission, idempotency
keys, autonomy caps, quota/cost ledger, missionEvents trace, preview/
rollback deploy, QA/Security cross-check steps, skill loader.
Added in modules/orchestration/gaps.js wired into backend.js: typed
dispatch/return contracts (fail-loud), executable QA gate (artifact body,
secret scan, HTML/JS/JSON checks), budgets (model calls/wall/repairs) +
no-progress/loop detector, deterministic per-agent permissions + pre-step
hooks, approval interrupts (deploy/delete/payment/schema) with
approveOrchestrationStep, file locks + leases + hash OCC, single-writer
writes/parallel reads, integration owner, per-step checkpoints +
rollbackOrchestration, trace spans, effort scaling, context diet/memory
tiers + Write/Select/Compress/Isolate, adversarial verifier brief, MAST
failure labels, deterministic DAG routing (group-chat routing killed),
golden evals + scoreGolden.
Remaining honest: no Neon branch-per-run / preview-per-run URL, no browser
app-testing gate, no per-table Postgres (whole-document store), approval
UI button not wired in frontend, live-model E2E not run (quota).

## Better round (2026-12-30, Awais "or bhi better banao", local unpushed)
Approval frontend wired (button + POST /api/missions/:id/orchestration/approve,
approve/reject, reason shown). Evidence timeline UI (steps, status icons,
approval-needed, summary/error, mobile-first, reduced-motion). Preview
assert gate (deterministic app-testing assertions: title/viewport/lang/h1/
visible text/unique ids/button labels/img alt/link targets/form submit/
placeholder; blocker=blank page) wired into executable QA — NOT a real
browser run, labelled. Preview-per-run records hash-bound per checkpoint,
path only with registry artifact, no fake URL. Golden evals expanded 4->20,
scoreGoldenV2. Per-table Postgres strangler: shadow dual-write behind
BEAST_PER_TABLE=shadow into beast_records, parity report, whole-document
stays source of truth, shadow failure never breaks main write, NO cutover.
Remaining honest: no real browser app-testing, no Neon branch-per-run,
per-table cutover not done (needs shadow parity on production), live-model
E2E not run (quota), look verdict = Awais phone check.

## Live test failures fixed (2026-12-30 Noor Coffee, local unpushed)
Root causes from live state: planner Hydrogen+Helium timed out at
30s/23s, Flash-Lite never attempted (budget exhausted); key/quota fine
(Flash-Lite + Antigravity ran, brain quota 2 used). Fix: per-attempt
timeout reserve (18/15/18s), breaker-open skip, concise 5-8 step prompt,
maxOutputTokens cap. Supervisor root lease claimed once, never refreshed
-> expired/"runner died" + reclaim risk; fix heartbeat+flush and lease
refresh/reclaim on resume. Orchestration deadline 50s + 40s sandbox poll
overran 60s function (504), step stuck running 2/5 while child verify;
fix 45s deadline, poll window capped to remaining, UI auto-resumes root
when lease expired or step child finished. False Done: deadline_pause/
steps_in_flight returned ok:true and UI toasted Done; fix state/done/total
in API + finished-only Done toast. Duplicate submitting card stayed beside
real card for whole run; removed once real card loads, reload drops
confirmed pending. Voice Confirm leftover: cleared on new listen/dictate/
submit/error + 30s expiry. Status line orchestration-aware (Team x/y,
current step) instead of contradictory runner-died. Tests 353/353.

## Helium/Hydrogen timeout root cause (2026-12-30, local unpushed)
Not quota/key/model-ID: live Noor plan errors were client timeouts only
(no HTTP 429/404/403), brain used 2, Helium 1/20, Hydrogen 1/20 at that
point; later Zaitoon plan succeeded on Hydrogen in ~16s (used 2/20),
proving ID/key/project work and latency is intermittent. Cause: both
models default to HIGH thinking when thinkingConfig is omitted, and a
comprehensive plan regularly outlives the 15-18s planner window.
Fix: planner sends thinkingLevel=low for gemini-helium/gemini-4-hydrogen,
worker brain calls medium, other models omit the field. Planner timeout
error now names model+window and states it is not quota/key. Tests 356/356.

## HIGH thinking + live thought stream (2026-12-30, owner order)
Owner rejected low/medium: Helium/Hydrogen stay thinkingLevel=high.
Planner+worker brain calls stream :streamGenerateContent?alt=sse with
includeThoughts; thought-summary parts (thought:true, summaries not raw
CoT) persist throttled to mission.liveThinking and render live on the
card (3s poll while thinking, 8s running, 60s idle). Idle timeout resets
per chunk — visibly thinking is never cut off; overall deadline remains.
Planner windows: Hydrogen 30s cap (29s at 55s budget), Helium 12s,
Flash-Lite 10s reserve. Push route: browser GitHub UI upload to avoid
connector Allow cards — see docs/BROWSER-PUSH.md (limits documented).
Tests 357/357.

- 2026-12-30 orchestrated artifacts fix: aggregate evidence now registerEvidenceArtifacts under root (was {name,content} objects -> "[object Object]", no preview/download); UI heals legacy object entries + child registry; Full result details keyed not index; auto-resume on first load + poll with 60s guard. Tests 361/361.

## Cycle 2026-12-30 speed/evidence/thinking
- normalizeEvidence coerces shape slips (recorded), salvaged HTML wrapper, no responseSchema (catalogue 400 risk)
- child thinking mirrors to root + UI aggregate, progress bar/elapsed, poll 4s running
- inline JS syntax blocker in executable QA, compact artifact instruction, upstream body budget halved, sandbox poll 2.5s
- Tests 366/366. Code step 15min is Antigravity sandbox inherent; prompt/retry waste cut, not sandbox time.
## Critical artifact/QA fix 2026-12-30: primary deliverable pinned (no latest-name-wins shrink), gate reports renamed, QA failure verdict repairs, preview pins refs/version, queued planned roots auto-run, elapsed preserved, thinking 400ms/1s poll, download toast+bytes.

- 2026-12-30 resume budget fix: wall budget = active supervisor time (idle gaps free); resume after block extends budget (+30min active, model-call/repair top-up, progress guard caps no-progress extensions); sandbox poll-resume no longer burns model-call budget; UI resumes poll-due Code child in ~10s (was root-lease expiry ~2min idle per 30s poll, 25min Code step); step progress polls shown. Tests 371/371.

## Speed/execution/preview cycle 2026-12-30 (60min too long)
- Main Office intake/report steps deterministic supervisor work, zero model
  calls (Hydrogen plan + evidence already carry it): -2 calls/windows/task.
- QA+Security gates rewired parallel over same build (were sequential);
  final report depends on all specialists. Supervisor window 45s->52s,
  UI poll running 4s->2.5s, auto-resume guard 60s->15s (sandbox 5s).
- Execution gate: inline JS runs in node:vm DOM stub, DOMContentLoaded/
  load + click handlers simulated, runtime throw = QA blocker. Honest:
  JS execution, NOT real browser (no layout/network/CSS cascade).
- Preview-per-run fixed: registry passed, real /preview/:id links in
  evidence + view + UI chips per checkpoint; missing = null, no fake URL.
- UI: timeline open while running + now-agent, primary artifact
  highlighted "★ Result", preview chips. Tests 376/376.
- Still behind big platforms: real browser layout/network testing,
  sandbox repo-wide editing/PR review (Devin/Cursor), preview-per-run
  public deploy URL per version (Replit/v0; ours is shareable /preview
  on own domain), Code sandbox step itself still minutes (Antigravity).

## Postgres 402 quota fallback 2026-12-30 (urgent, live outage)
- Live: Neon free quota exceeded, every request 503 (healthz/api/state).
  Burn cause: whole-document store — refresh() SELECTed the full doc on
  EVERY request (incl. 1s UI polls), save() UPDATEed the full doc per
  insert/update/log/thinking tick, ready() ran CREATE+INSERT+SELECT per
  cold start.
- Fix: degraded fallback on 402 — serve cache + /tmp JSON snapshot
  (BEAST_FALLBACK_DATA override), writes keep landing there, Neon probed
  with backoff 60s->10m cap (no hammering), recovery MERGES fallback
  edits onto remote (snapshot is merge base; never clobbers). Health/
  state/UI banner disclose postgres-degraded-fallback; non-quota DB
  errors stay honest 503. Limit: fallback is per-instance; cold start
  in outage may start empty/snapshot, peers don't see writes till merge.
- Burn cuts: refresh = version-only SELECT, throttled 1.5s (write since
  refresh forces real check for claim/quota arbitration), no flush on
  poll; save bursts coalesce 300ms into one UPDATE (flush forces);
  ready = 1 SELECT happy path, create/seed only if absent.
- Real cure still owner's: Neon plan/quota reset or new DATABASE_URL;
  fallback keeps app alive, it does not restore durable storage.
- Tests 383/383.

## Per-table quota audit 2026-12-30
- Audit found shadow dual-write multiplying Neon burn: CREATE TABLE +
  one INSERT per changed record on every persist; failed shadow lost
  its diff forever (base advanced anyway); pruned records never left
  the shadow so parity could never pass.
- Fix: DDL once per instance, one batched unnest upsert per 100
  records, one batched delete for pruned, zero queries when unchanged;
  shadowBase advances only on confirmed sync (failure retries diff);
  parityReport counts extra stale rows.
- Quota/speed: refresh version-check throttle 1.5s->4s, save coalesce
  300ms->800ms (flush still forces on mutation response), UI thinking
  poll 1s->2s (mobile data). Cutover still NOT done: shadow must prove
  parity on production first; whole-document remains source of truth.
- Tests 386/386.

## 2026-12-30 fallback/history/poll-lease fix (390 tests)
- Fallback snapshot is MERGED, never replaced/overwritten by a stale cache: missions created before degradation and missions/history only in the snapshot file both survive (no "mission not found" after fallback).
- Merge never propagates cap-trimming as deletion for append-only history (runLog, missionEvents, checkpoints, artifacts, deployments).
- /api/state keeps every active mission even outside newest 200.
- Code sandbox poll lease bounded by poll window + grace (was fixed 120s freeze if function killed mid-poll); UI board keeps loading while sandbox poll runs.

## Cycle sandbox speed/UI/audit 2026-12-30 (394 tests)
- Live thinking writer: 400ms + forced flush (whole-document Neon UPDATE
  ~2.5/s, quota burn) -> 1200ms, NO flush, coalesced save carries it.
  UI polls 2s, so no visible loss.
- Code sandbox poll: adaptive interval (1.5s early, 2.5s, 5s after 2min),
  progress persist only on step/status change or 15s (was whole-doc write
  every poll), lease heartbeat write only near expiry (lease already
  covers window+grace). Poll count stays accurate, written at deadline.
- UI: sandbox progress plain words "checked N× · last check HH:MM:SS"
  (was jargon "polls N").
- QA preview-assert: broken in-page anchor targets + missing meta
  description caught (comparison gap: real-user tap does nothing).
- Honest remaining: sandbox build time itself is Antigravity's; real
  browser layout/network testing still not ours; repo-wide edit/PR review
  (Devin/Cursor) and per-version public deploy URL (Replit/v0) still ahead.

## Cycle static speed 2026-12-30 (396 tests)
- Audit: static assets readFileSync + no-cache full body every load
  (app.js 104KB, styles 32KB) — heavy on limited mobile data; big
  /api/state JSON polls uncompressed.
- Fix: in-memory static cache + ETag/304 revalidate (0 body when
  unchanged) + gzip (app.js 104KB -> ~31KB); JSON >4KB gzips when
  client accepts. Deploy = new instance, cache never stale in prod.
- Comparison: Devin/Cursor repo-wide edit+PR review, Replit/v0 public
  per-version deploy URL + real browser layout test still ahead;
  ours: 10-agent team, QA/Security gates, approval, evidence,
  live thinking, quota control, Roman Urdu, own free system.

- 2026-12-30 cycle: /api/state poll ETag/304 (unchanged board = no body, mobile data), client skips render on 304. Tests 398/398.

## Cycle UI/speed gaps 2026-12-30 (401 tests)
- Audit: light poll still shipped UI-unused bulk (runLog/serviceRequests/
  changeRequests/team-bus/skillStates/lanes/quota/models/effectiveModels)
  rebuilt every 2-60s; clean front reads none of it. Light now ships only
  missions/artifacts/projects/clients/approvals/settings/whatsapp/server/
  factories; full /api/state unchanged for compat.
- JSON gzip cached by content ETag (bounded 8): identical payloads skip
  re-compressing on serverless CPU.
- UI: visibilitychange-visible + online = immediate poll (was stale up
  to 60s idle on return); single poll timer (wake polls cannot stack);
  render signature = server ETag + local inputs (was JSON.stringify of
  whole state per changed poll — low-end phone CPU/battery).
- Honest remaining: Code sandbox minutes (Antigravity), real browser
  layout/network test, repo-wide edit/PR review (Devin/Cursor),
  per-version public deploy URL (Replit/v0), Neon quota cure is owner's.

## Cycle UI/speed gaps 2 2026-12-30 (404 tests)
- Audit: render() rebuilt ALL panels (board + projects + agent keys +
  WhatsApp settings) and rewired board buttons on every 2s thinking
  poll, even hidden ones. Now only the active panel builds;
  setActiveTab paints the newly shown panel.
- load() coalescing: poll/wake/action/auto-resume loads ran in
  parallel (seq dropped losers after data/server work was spent).
  One in flight + at most one queued rerun; post-mutation callers
  still get a post-mutation fetch.
- Board search debounced 150ms (was full 80-card rebuild per keystroke).
- .mission content-visibility:auto + contain-intrinsic-size (CSS
  comment promised it, rule was missing): off-screen cards skip
  layout/paint.
- Light poll drops per-mission effectiveModel (UI never reads it;
  ~15-field descriptor x up to 200 missions every poll). Full state
  keeps it for compat.
- Honest remaining: Code sandbox minutes (Antigravity), real browser
  layout/network test, repo-wide edit/PR review (Devin/Cursor),
  per-version public deploy URL (Replit/v0), Neon quota cure owner's.

## Supabase pg driver 2026-12-30 (409 tests)
- Root cause: storage spoke only Neon HTTP (`https://<host>/sql` +
  Neon-Connection-String header). A Supabase DATABASE_URL
  (*.pooler.supabase.com:6543 / db.*.supabase.co:5432) has no such
  endpoint, so it could never connect — quota fallback was masking it.
- Fix: driver by host. *.neon.tech keeps Neon HTTP; every other
  Postgres uses the real `pg` driver (static import so Vercel bundler
  traces it; package.json + package-lock.json; vercel.json
  installCommand installs prod deps). Pool max 2/instance, TLS on
  (rejectUnauthorized:false per Supabase node-postgres guidance;
  sslmode=verify-full/disable honoured), Prisma params stripped.
- Same whole-document beast_store, merge/conflict/fallback logic
  unchanged; /api/state now reports server.storageDriver (pg|neon-http)
  so live driver is verifiable. Tests 409/409 (5 new fake-pool tests:
  driver pick, TLS config, fresh-project 42P01 seed, conflict merge,
  redacted/unreachable errors; fetch asserted unused for Supabase).
- Honest remaining: live proof needs Supabase DATABASE_URL in Vercel +
  redeploy, then healthz ok (not degraded) + storageDriver:"pg".
  Old Neon history does not migrate by itself.

## Repo-wide edit + PR review (2026-12-30, local)
- Cursor/Devin gap ka pehla hissa: project ke recorded GitHub repo/branch par multi-file find/replace edit (occurrence proof, stale/ambiguous refuse, secret scan, blocked paths), preview pehle, approved apply = atomic commit + PR ensure. Caller arbitrary owner/repo/branch nahi chun sakta.
- PR review deterministic: PR files/patch par secret/workflow/.env blocker, eval/exec blocker, XSS/TLS/large/no-test warnings, inline line comments; blocker ho to REQUEST_CHANGES, warna APPROVE. Preview pehle, post sirf approved.
- UI: project card "Repo & PR review" button + static modal (poll re-render typed edit nahi urata).
- Baqi sach: model-driven semantic review/refactor planning aur asal repo clone/test-run abhi nahi; ye deterministic edit+review layer hai.

## 2026-12-30 live 500 fix (login push)
Root cause: login push shipped src/server.js importing modules/repo-edit/backend.js (never pushed, absent in repo) and stablePath/versionPath/resolveLineage from modules/preview-deploy/backend.js (live copy stale, exports missing). Vercel crashed on import: FUNCTION_INVOCATION_FAILED on every route incl /healthz. Fix push must include modules/repo-edit/backend.js, modules/preview-deploy/backend.js, modules/github/backend.js, modules/orchestration/better.js + test/live-import-graph.test.js. Rule: any push touching server.js stages every changed file in its import graph.


## Phase 0 stability (2026-12-30 Step 2)
- QA execution stub: dialog.showModal/removeAttribute + callable unknown-member stub; real throws still block.
- Root supervisor lease 10 min + heartbeat; QA-gate block transitions queued root to blocked (no stuck QUEUED); all-done blocked team auto-resumes to rerun gate.
- Planner wording: fallback plan labelled deterministic fallback, never Hydrogen.
- Deploy rollback test updated for .nojekyll. Suite 435/435.

## Step 3 + cost cap (2026-12-30, plan order)
- Playwright real browser gate: modules/orchestration/browser-gate.js — Chromium mobile 390 + desktop 1280, console/page/network errors, h-overflow, tap targets, blank, CTA click, screenshot evidence. Wired in orchestration after deterministic QA: available+blocker = mission blocked; unavailable (Vercel, no Chromium) recorded available:false, NO browser pass claimed. CLI scripts/browser-gate.mjs (exit 0/1/2), playwright devDependency only (Vercel --omit=dev), CI workflow .github/workflows/browser-gate.yml (must be pushed to REPO ROOT .github/workflows/ to run; app is in beast-factory/ subdir).
- Cost cap check: daily cap existed only if WAIS_DAILY_COST_CAP_USD set. Now per-task hard cap always on: default $0.05 planning estimate root+children, WAIS_TASK_COST_CAP_USD override, typo/zero cannot disable; enforced in reserveQuota before model call + budgetCheck task_cost_cap. Estimate card UI still later (client step).
- Tests 440/440 local. Real Chromium run NOT done in this VM (download timed out); CI/local first run is the proof, dialog page included in workflow.

## CI browser-gate fix + next-steps prep (2026-12-30, 441 tests)
- GitHub Actions WAIS Browser Gate run 52779078069 failed at npm test
  (root CI green same sha b9113d7): workflow installed Playwright first,
  so orchestration tests launched real Chromium and went non-deterministic.
- Fix: BEAST_BROWSER_GATE=off -> gate honest available:false, no launch;
  workflow runs unit tests first (gate off), then installs Playwright,
  then good-page (dialog) pass proof + bad-page (script throw) must-block
  proof; concurrency cancel-in-progress. Workflow must be pushed to REPO
  ROOT .github/workflows/browser-gate.yml. CI green run is the proof.
- Prep doc: 5 pre-chosen fresh tasks (bakery WhatsApp order, clinic
  dialog booking, tailor catalogue, CRUD dashboard, Roman Urdu toggle)
  with no-Resume count-reset rule + phone-click check; Cloudflare Pages
  client delivery prep (Git integration chosen, Direct Upload cannot
  switch later; account + client consent are Awais decisions).

## Browser-gate workflow npm ci fix (2026-12-30, 443 tests)
- Root cause: workflow had NO install step before npm test (fresh CI
  checkout, no node_modules, suite statically imports pg), and npm ci
  would have refused anyway: playwright devDependency in package.json
  was missing from package-lock.json (EUSAGE, reproduced locally).
- Fix: lockfile regenerated (playwright 1.66.1 + playwright-core added,
  pg entries untouched); workflow now setup-node cache (dependency path
  beast-factory/package-lock.json) -> npm ci -> npm test gate off ->
  playwright install chromium. Unpinned npm install --no-save removed;
  playwright comes from lockfile. Verified clean-copy npm ci dry-run
  sync OK and real npm ci --omit=dev installs pg only (Vercel safe).
- Regression: test/browser-gate-workflow.test.js (lock sync + workflow
  order/no --no-save). Suite 443/443 gate-off (one earlier run 442/443,
  rerun clean). Workflow file must be pushed to REPO ROOT
  .github/workflows/browser-gate.yml; package-lock.json + test go under
  beast-factory/. CI green run is the proof, not claimed yet.

## Phase 0 failure fix (2026-12-30 night, local, 451/451)
- Live: preliminary chai 5/5 steps root running DONE 0, steps reset after reload; Task 1 2/6 Design child unclaimable 13m, menu blank.
- Fixes: supervisor-exit lease expires immediately + nextResumeAt, unique supervisor owner; all-done/orch-done/claim-wait auto-resume; finalize claim bypasses cap, finalize error recorded -> verify (owner closes DONE); child claim ignores own root, claim-wait pending/attempt unspent; monotonic orchestration merge + lease heartbeat merge; objective-aware blank-menu QA gate + bounded gate-repair (cap 2); queued roots block on budget/no-progress; planner fallback wording honest.
- Push list + rerun plan: docs/PHASE0-RERUN.md. Not pushed/deployed by this fix round; live rerun count from 0.

## Phase 0 rerun round-2 fix (2026-12-30 night, local, 457/457)
- Planning died >90s manual Replan, old roots starved fresh task, Playwright executable toast, Gemini 503.
- Fixes: stale-planning auto-replan priority freshest-first, bounded 3 windows then deterministic fallback, no manual Replan; parallel cap counts worker missions only (coordination roots excluded); browser-gate executable-missing = available:false no throw/toast; planner 503 bounded backoff+jitter + one fast retry; provider-blocked auto-recovery via run-next when due.
- Push list + rerun: docs/PHASE0-RERUN.md round-2 section. Not pushed/deployed by this fix round.

## Railway Phase 0 supervisor fix (2026-12-31)
- Long-lived Railway/Render process now runs a server-side supervisor tick every 5s (`BEAST_SUPERVISOR_TICK_MS`, disable `BEAST_SUPERVISOR=off`); open browser tab is no longer required for planning, orchestration windows, sandbox polling, or provider recovery. Serverless/Vercel does not start the interval.
- Railway/production async submit returns 202 after the card is durably saved; supervisor plans+runs in background. UI timeout reconciles by mission/idempotency/objective and removes false submission-failed Retry cards.
- Stale sandbox children are reused by interaction identity instead of orphaned; stale sandbox polls and archived-root children do not consume claim cap; coordination root is not a worker slot.
- Older roots inactive 25 minutes are archived/superseded without deleting data; newest active root is always protected; fresh/stale-planning work has supervisor priority.

## Railway Postgres circuit breaker (2026-12-31, local)
- Live failure: fresh task accepted/planned, child claim waited, then
  Postgres query/connect timeouts made state/reload 503 and lease expire.
  Root causes: Railway had no fallback snapshot (serverless-only), only
  quota errors degraded, concurrent refresh/persist raced a 2-client pool,
  supervisor stale-sandbox selection bypassed nextResumeAt, heartbeat
  flush forced whole-document writes.
- Fix: fallback snapshot on every Postgres deployment (identity-checked
  sidecar, BEAST_FALLBACK_DATA=off disables); transient timeout/pool/
  connection errors open circuit breaker when cache/verified snapshot
  exists (quota cold fallback retained; bad cold URL still honest 503;
  auth errors never degrade). Probe 15s transient/60s quota, exponential
  backoff, concurrent failures do not extend probe or hammer DB.
- Refresh/load/persist single-flight; version-check cache cannot be
  bypassed by writes; pool max 2 with connect/query/statement/lock
  timeouts + keepalive. Supervisor adaptive tick pauses on storage_wait;
  candidate selection respects nextResumeAt/nextRetryAt.
- Claim/quota/planner gates: degraded storage pauses before child claim,
  planner/model quota spend; run-next/submit return 202 storage_wait,
  health/state serve disclosed degraded 200, UI auto-resume/sandbox poll
  pause while server supervisor probes. Recovery merges fallback edits.
- Honest remaining: whole-document store remains; fallback is per-instance
  /tmp and restart before recovery can lose recent changes; live Railway
  Phase-0 rerun still required after push/deploy.

## Railway healthz liveness / readyz readiness (2026-12-31, local)
- Live deploy deadlock: 477-test build failed Railway healthcheck —
  cold process, Postgres unreachable, no verified fallback snapshot on
  the new instance, `/healthz` awaited `store.ready()` and returned
  503 for 5 minutes; previous build stayed active, fix never promoted.
- Fix: `/healthz` is liveness only — always 200 once the process
  answers, short grace wait (250ms default, `BEAST_HEALTH_PROBE_WAIT_MS`)
  so healthy/quota-degraded states still report accurately, body
  discloses `ready/degraded/storage/nextProbeAt/error` when not clean.
  Healthy liveness payload unchanged/minimal.
- `/readyz` is readiness: 200 only when state is servable (loaded or
  degraded fallback), else 503 `ready:false`; bounded probe wait
  (2.5s default, `BEAST_READINESS_PROBE_WAIT_MS`). Vercel rewrite added.
- Startup never blocks on storage: background single-flight probe at
  createApp, failure backoff 15s→60s; health/readiness/state polls and
  supervisor ticks respect backoff instead of hammering Postgres.
- State honest: `/api/state` + data API stay 503
  `code:"storage_unavailable", ready:false, degraded:true` while
  cold-unreachable (never fake empty state); served state carries
  `server.storageReady/storageDegraded`. Shell/login still work.
  Recovery clears degraded once a load/refresh lands after the failure.

## Phase0 rendered-content + quota rotation (2026-12-31)
- Live: Task1 chai 5/5 in 32m but menu/hours rendered empty in preview;
  Task2 dental Design timed out, Helium quota 20/20, sat ~60m lease-expired.
- Rendered DOM gate (`renderedDomGate` in orchestration/better.js): real
  element registry (absent id/class = null/[]), inline scripts +
  DOMContentLoaded + timers executed, objective sections (menu/prices,
  hours, location, services, fees/courses, teachers/doctors, gallery)
  inspected AFTER render. JS data that never reaches the DOM blocks and
  dispatches the bounded gate-repair step. Primary artifact only.
- Quota-aware model rotation before reserve: exhausted model/lane walks
  `rotationCandidates` to first model with ledger room (same global key,
  same caps, recorded `quota_rotation`); provider fallback also skips
  exhausted models. No manual Reclaim/switch needed when a limit ends.
- Supervisor: far-future `nextResumeAt` capped — lease-expired/provider
  child roots auto-recover after 3m effective wait; provider backoff
  shortened to 15s/45s/120s (ladder cap 6 unchanged), provider_wait cap 180s.
- Speed: long-lived (Railway) orchestration window 240s (serverless 52s),
  mission deadline 150s / model timeout up to 120s off-serverless;
  HIGH thinking unchanged, idle-timeout still cuts silent calls.

## Phase0 claim/sandbox stale fix (2026-12-31)
- Live: fresh chai stuck 2/5, step-3 child "could not be claimed yet
  (parallel cap or lease held)", sandbox checked 45x, old runs running.
- Root causes: `nextResumeAt` (future wait) counted as activity so
  lease-dead old roots never archived; supervisor class-first ordering
  let old stale-sandbox roots starve the fresh root every tick; sandbox
  poll leases counted as model work toward the parallel cap; a sandbox
  interaction with no step progress polled forever with no timeout.
- Fixes: activity ignores future stamps; lease-dead roots archive after
  90s idle once a newer root exists (live child lease still protects);
  supervisor selects newest due root first; sandbox polls excluded from
  `runningWorkCount`; sandbox no-progress 8m / max-age 20m abandons the
  interaction as provider timeout so the bounded ladder rotates to a
  text fallback automatically. No manual Resume/Reclaim.

## Phase0 interaction QA fix (2026-12-31)
- Live: all 5 artifacts rendered static content, JS controls dead
  (+Add total Rs0, Book modal never opened, calculator options empty/
  total Rs0, search did not filter); gate-fix children unclaimed;
  Gemini 503 froze Security; none finished inside 20m.
- Interaction QA gate (`interactionGate`, wired into `fullQaGate`):
  click/type/submit simulation on a real element tree (inline handlers,
  addEventListener + delegation, dialog showModal, forms, dataset,
  class/style visibility). Targeted blockers: add-to-cart must move
  total/count, book must open modal, search must filter, calculator
  options populated + inputs move live total, filled form must
  validate/succeed. Blockers dispatch the bounded gate-repair step
  (cap 2) with the exact defect — repair loop, no manual action.
- Gate-fix claim priority: supervisor selects gate-repair roots first
  (bypasses backoff), gate-repair child claim ignores parallel cap.
- Provider 503/timeout rotates in-run through the bounded ladder
  (cap 6) at any request count; backoff 5s/15s/45s, orchestration
  provider wait 5s/15s/45s/90s; orchestration wall budget 20m.
