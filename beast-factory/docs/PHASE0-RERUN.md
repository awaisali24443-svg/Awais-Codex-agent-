# Phase 0 failure fix + rerun plan (2026-12-30 night)

> **Historical (marked 2026-12-31).** File lists below name
> `public/app.js` (now `public/app-js/*` modules, entry `main.js`) and
> Vercel verification (live host is now Railway); test counts are as of
> 2026-12-30 (baseline 488 on 2026-12-31 before that day's fix batches).

## Frozen evidence
- Login works.
- Preliminary chai: 5/5 steps, root stayed running, DONE 0 after reload, steps reset.
- Exact Task 1: 13m2s, 2/6, Design child could not be claimed (parallel cap/lease), DONE 0, preview menu blank.

## Root causes fixed locally (451/451 tests, gate off)
1. Supervisor exit kept 600s root lease; UI auto-resume waited for expiry.
   Fix: pause/claim-wait/gate-repair exit expires lease immediately +
   `nextResumeAt`; unique supervisor owner per window; other live
   supervisor returns `already_running` without dispatching.
2. All-done/orch-done root excluded from auto-resume; finalize claim could
   fail parallel cap; completeToVerify error swallowed leaving root running.
   Fix: UI resumes all-done/orch-done/claim-wait; finalize claim bypasses
   cap (no model call); finalize error recorded, root moves to verify
   (owner Verify & close still required for DONE — never fake DONE).
3. Child claim counted its own supervisor root; claim-wait step stayed
   running with attempt spent. Fix: root excluded from child's cap count;
   claim-wait = pending, attempt unspent, `claim_wait` pause, no busy loop.
   Supervisor root claim also bypasses cap (coordination, no model call).
4. Whole-document merge: orchestration wholesale updatedAt-wins regressed
   done steps; stale heartbeat resurrected 600s lease. Fix: monotonic
   orchestration merge (done steps/counters/rev/history/bodies), lease
   merge by later heartbeatAt.
5. QA: hero text passed while JS menu container blank; final-gate block
   was a dead end. Fix: objective-aware menu/price blank gate on
   latest-writer primary; bounded gate-repair step (cap 2) then re-gate;
   querySelectorAll/localStorage stub fidelity; dialog still passes,
   real throw still blocks. Primary = latest code/design writer, not
   largest older draft.
6. Budget/model-cap/no-progress/deadlock blocks now transition queued
   roots too; planner wording names Helium/Flash fallback honestly.

## Exact browser-push file list (repo paths, app under beast-factory/)
- beast-factory/modules/orchestration/backend.js
- beast-factory/modules/orchestration/better.js
- beast-factory/modules/missions/backend.js
- beast-factory/modules/storage/backend.js
- beast-factory/public/app.js
- beast-factory/test/phase0-failure-fix.test.js
- beast-factory/test/phase0-stability.test.js
- beast-factory/test/live-test-failures-2026-12-30.test.js
- beast-factory/test/orchestrated-artifacts-resume.test.js
- beast-factory/docs/PHASE0-RERUN.md
- beast-factory/STRATEGY-A-TO-Z.md
No other files. Do not delete live tasks. After push: verify Vercel Ready,
/healthz ok, login screen, then rerun.

## Rerun plan (count resets to 0)
1. Keep tab visible; record tab state. Do not press Resume/Reclaim/Run.
   Auto-resume only. Approval gate = record text, do not approve external.
2. Same 5 pre-chosen fresh tasks in order (chai, dental modal, tailor
   calculator, kiryana CRUD, institute RTL), fresh submissions.
3. Per task record: start, verify time, elapsed, interventions,
   planner.used, modelCalls/cost, preview link, download bytes,
   reload-persist, button clicks, exact error text if any.
4. Finished = root verify with preview/download/reload ok; owner
   Verify & close moves DONE column. One blocked/manual resume/blank
   preview = FAIL, count 0, freeze evidence before next fix.
5. Phone checks by Awais per QA matrix; look verdict is his.

## Round-2 rerun failure fix (local, 457/457 tests gate-off)
Evidence: fresh Task 1 planning died >90s, QUEUED, manual Replan & run,
0 steps; old tasks interfered via parallel cap/lease; auto-resume toast
Playwright executable missing; Gemini 503.
Fixes:
1. Stale planning auto-replans from UI poll (priority 0, freshest first),
   bounded 3 planning windows, then deterministic fallback honestly
   labelled. No manual Replan button; submit wait no longer calls Run
   into a planning 409 toast.
2. Parallel cap counts real worker missions only; coordination/supervisor
   roots (orchestration steps or orchestrator lease) excluded in
   claimMission + claimNext. Fresh queued/planned roots auto-resume before
   old stuck roots.
3. Playwright package present but Chromium executable missing returns
   available:false (no throw); orchestration records browser NOT run;
   UI suppresses auto-resume failure toast for gate-unavailable.
4. Planner Gemini 503/timeout: bounded exponential backoff + jitter
   between ladder models + one fast-model retry, then deterministic
   fallback. Provider-blocked missions auto-recover via run-next when
   backoff due (existing bounded ladder cap 6, model rotation).
Browser-push list (repo paths):
- beast-factory/src/server.js
- beast-factory/modules/planner/backend.js
- beast-factory/modules/missions/backend.js
- beast-factory/modules/orchestration/backend.js
- beast-factory/modules/orchestration/browser-gate.js
- beast-factory/public/app.js
- beast-factory/test/phase0-rerun-round2.test.js
- beast-factory/test/phase0-stability.test.js
- beast-factory/docs/PHASE0-RERUN.md
- beast-factory/STRATEGY-A-TO-Z.md
No other files. Do not delete live tasks. Rerun count from 0, tab visible,
zero Resume/Reclaim/Run/Replan taps.
