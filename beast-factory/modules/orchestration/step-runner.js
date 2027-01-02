// Split mechanically from backend.js (modularization M6, zero behavior change).
// Single-step execution: dispatch, child claim/poll, evidence, repair/wait handling.

import { routeSkillsForTask, skillGuidanceBlock } from "../skill-loader/backend.js";
import { redactSecrets } from "../security/backend.js";
import { recoveryEligible, PROVIDER_RETRY_CAP } from "../missions/backend.js";
import { cap, now, ORCH_CAPS } from "./shared.js";
import { dispatchPacket, validateDispatch, validateReturnPacket, preStepHook, routeStep } from "./contracts.js";
import { acquireLease, releaseLeases } from "./leases.js";
import { recordProgress, loopDetector, mastLabel } from "./retry.js";
import { makeCheckpoint, recordSpan } from "./checkpoints.js";
import { contextWSCI } from "./context.js";
import { handoffContext } from "./handoff.js";
import { buildQaReportContent, reportBodyIsPageCopy } from "../evidence/backend.js";

// Progress guarantee for claim waits: a queued child that cannot be
// claimed (parallel cap / lease held elsewhere) waits visibly with the
// supervisor's ~15s resume backoff, but not forever. Child leases run
// 120s and only live leases count toward the cap, so a claimable child
// clears in a few windows; 40 waits (~10 min) without a claim means
// starvation or a stuck holder, and the step fails visibly (same child
// preserved for a manual Run) instead of claim_wait looping forever.
export const CLAIM_WAIT_MAX = 40;
export const CLAIM_WAIT_DELAY_MS = 15000;

export async function runStep(engine, root, orch, step, { runMission, env, fetchImpl, event, save, deadline = Date.now() + 52000, nowMs = Date.now }) {
  const store = engine.store;
  // Speed: Main Office intake/report steps are deterministic supervisor
  // work (the Hydrogen plan already scoped it; the evidence already
  // reports it). Spending a model call + serverless window on each
  // added minutes and quota for zero new information.
  if (step.owner === "main-office" && step.status !== "done") {
    step.attempts = Math.max(1, step.attempts || 0); step.status = "done";
    step.startedAt = step.startedAt || now(); step.finishedAt = now(); step.error = null;
    step.loadedSkills = step.loadedSkills || []; step.artifacts = step.artifacts || []; step.artifactBodies = step.artifactBodies || [];
    const done = orch.steps.filter((x) => x.status === "done" && x.n !== step.n);
    step.summary = done.length
      ? `Main Office report: ${done.map((x) => `step ${x.n} ${x.owner} done`).join(", ")}. Deliverable and gate evidence are on this card for owner verify.`
      : `Main Office intake: ${/hydrogen/i.test(root.plan?.planner?.used || "") ? "Hydrogen plan" : /helium|flash|gemma|antigravity/i.test(root.plan?.planner?.used || "") ? `${root.plan.planner.used} plan (Hydrogen fallback)` : `deterministic fallback plan (${root.plan?.planner?.used || "planner models unavailable"} — no model wrote this plan)`} accepted (${orch.steps.length} steps: ${orch.steps.map((x) => x.owner).join(" → ")}). Dispatching specialists now.`;
    step.deterministic = true;
    recordSpan(orch, { step: step.n, owner: step.owner, attempt: step.attempts, ms: 0, status: "done", detail: "deterministic supervisor step, no model call" });
    makeCheckpoint(orch, step);
    event("orchestration_step_done", { step: step.n, owner: step.owner, attempts: step.attempts, deterministic: true });
    save(); return;
  }
  while (step.status !== "done") {
    const routed = routeStep(step);
    if (!routed.ok) { step.status = "failed"; step.error = routed.reason; step.mast = mastLabel(routed.reason); save(); return; }
    const lease = acquireLease(orch, step);
    if (!lease.ok) {
      // Structured waiting, not undefined: the supervisor pauses with
      // backoff/nextResumeAt instead of recomputing this wave in a
      // busy loop. Attempt/quota unspent.
      step.status = "pending"; step.error = lease.detail;
      event("orchestration_step_waiting", { step: step.n, owner: step.owner, error: cap(lease.detail, 300) });
      save();
      return { waiting: true, reason: lease.reason || "file_lease_wait",
        delayMs: lease.delayMs ?? lease.retryAfterMs ?? 15000, detail: lease.detail };
    }
    // Leases are released in finally on EVERY exit/waiting/throw path
    // below (hook/contract denial, storage/claim/provider wait, sandbox
    // in-flight, repair continue, done, failed) — never held stale.
    try {
    step.contextWSCI = contextWSCI(root, step, orch.steps);
    const hook = preStepHook(step);
    if (!hook.ok) { step.status = "failed"; step.error = hook.reason; event("orchestration_hook_denied", { step: step.n, owner: step.owner, error: cap(hook.reason,300) }); save(); return; }
    const packet = dispatchPacket(root, step, orch.steps);
    const contract = validateDispatch(packet);
    if (!contract.ok) { step.status = "failed"; step.error = `dispatch contract invalid: ${contract.errors.join(", ")}`; save(); return; }
    step.dispatch = packet;
    const resumeChild = step.resumeChildId ? store.get("missions", step.resumeChildId) : null;
    const reusingChild = Boolean(resumeChild && ["queued", "running", "blocked", "failed"].includes(resumeChild.status));
    if (!reusingChild) step.attempts++;
    step.status = "running"; step.startedAt = step.startedAt || now(); save();
    const spanStart = Date.now();
    // Skill Loader per step: max 2 orchestration skills, logged, sanitized.
    let loaded = [];
    try { loaded = routeSkillsForTask(`${step.owner} ${step.title} ${step.detail} orchestration handoff parallel supervisor`, 2); } catch {}
    step.loadedSkills = loaded.map((s) => s.id);
    for (const id of step.loadedSkills) if (!orch.skillsLoaded.includes(id)) orch.skillsLoaded.push(id);
    const guidance = skillGuidanceBlock(loaded);
    const repairNote = step.attempts > 1
      ? `\n\nREPAIR ROUND ${step.attempts - 1}/${ORCH_CAPS.repairCap} — previous attempt failed: ${cap(step.error, 800)}\nFix exactly that; do not repeat the same failure.` : "";
    let child = reusingChild ? resumeChild : null;
    let requeueError = null;
    if (child && ["blocked", "failed"].includes(child.status) && recoveryEligible(child, { now: nowMs() })) {
      try { child = engine.requeueMission(child.id, { now: nowMs() }); }
      catch (e) {
        // Never swallow: a failed requeue leaves the child blocked/failed
        // and non-claimable, which the routing below must see (with the
        // reason) instead of looping on claim_wait.
        requeueError = cap(redactSecrets(e?.message || e), 300);
        child = store.get("missions", child.id) || child;
      }
    }
    if (!child) {
      const created = engine.createMission({
        factory: step.owner, kind: "team-service",
        title: `Step ${step.n}: ${step.title}`.slice(0, 200),
        objective: `${step.title}. ${step.detail}`.slice(0, 4000),
        context: (handoffContext(root, step, orch.steps) + repairNote + (guidance ? `\n\n${guidance}` : "")).slice(0, 20000),
        parentMissionId: root.id, rootMissionId: root.id, teamDepth: 1,
        teamService: `orchestration.step-${step.n}`,
        // Stable key: root+step+attempt only. providerAttempts is a
        // mutable/refunded counter — including it let parallel windows
        // mint different keys for the same step child and bypass dedupe
        // (live: 3 identical Step 2 children in 33ms, 3x quota burn).
        idempotencyKey: `orch:${root.id}:step${step.n}:attempt${step.attempts}`,
      });
      child = created.mission;
      // Cross-instance dedupe gate: createMission only dedupes against
      // the local store, so parallel windows can each insert the same
      // child. Flush+refresh and adopt the deterministic survivor
      // before claiming/spending quota; losers are superseded, never run.
      const confirmed = await engine.confirmMissionDedupe(child.id);
      if (!confirmed) {
        step.status = "pending"; step.resumeChildId = child.id;
        step.attempts = Math.max(0, step.attempts - 1);
        step.error = "Storage not durable — step child not confirmed, no quota spent; supervisor retries after storage probe";
        event("orchestration_step_waiting", { step: step.n, owner: step.owner, error: step.error });
        save(); return { waiting: true, reason: "storage_wait", detail: step.error };
      }
      if (confirmed.mission.id !== child.id)
        event("orchestration_step_deduplicated", { step: step.n, owner: step.owner,
          childMissionId: confirmed.mission.id, supersededChildId: child.id });
      child = confirmed.mission;
      // Stable key can adopt the previous provider-wait child (blocked).
      // Requeue it like the resume path so it can actually run again.
      if (["blocked", "failed"].includes(child.status) && recoveryEligible(child, { now: nowMs() })) {
        try { child = engine.requeueMission(child.id, { now: nowMs() }); }
        catch (e) { requeueError = cap(redactSecrets(e?.message || e), 300); child = store.get("missions", child.id) || child; }
      }
    }
    step.childMissionId = child.id; step.resumeChildId = null; save();
    event(reusingChild ? "orchestration_step_resumed_child" : "orchestration_step_dispatched",
      { step: step.n, owner: step.owner, childMissionId: child.id,
        attempt: step.attempts, skills: step.loadedSkills.join(",") });
    // Already-finished child (crash-window heal): adopt its evidence.
    let after = store.get("missions", child.id);
    if (["blocked", "failed"].includes(after.status)) {
      // Deadlock fix: a resumed blocked/failed child that was not
      // requeued above (not recovery-eligible, or the requeue threw)
      // can NEVER be claimed — claimMission only takes queued or
      // lease-expired running missions. Sending it to claimMission
      // returned null every window and the step claim_wait-looped
      // forever, never reaching the provider/failure handling below.
      // Route it there instead: provider failures queue with bounded
      // backoff, other failures take the capped repair path, and both
      // terminate visibly. The resumed attempt was already counted
      // when the child first ran; floor at 1 so the caps still bind
      // for a child whose attempt was refunded by an earlier wait.
      step.attempts = Math.max(1, step.attempts || 0);
      step.error = cap([after.blockedReason,
        requeueError ? `requeue failed: ${requeueError}` : null,
        !after.blockedReason && !requeueError
          ? `child mission ${after.status} and not recovery-eligible` : null,
      ].filter(Boolean).join(" | "), 800);
      event("orchestration_step_resume_terminal",
        { step: step.n, owner: step.owner, childMissionId: child.id,
          childStatus: after.status, error: cap(step.error, 300) });
    }
    if (!["verify", "done", "blocked", "failed"].includes(after.status)) {
      if (store.degraded) {
        step.status = "pending"; step.resumeChildId = child.id;
        if (!reusingChild) step.attempts = Math.max(0, step.attempts - 1);
        step.error = "Postgres temporarily unavailable — child not claimed and no quota spent; server supervisor retries after storage probe";
        event("orchestration_step_waiting", { step: step.n, owner: step.owner, error: step.error });
        save(); return { waiting: true, reason: "storage_wait", detail: step.error };
      }
      const claimed = engine.claimMission(child.id, `main-office:orch-${step.n}`, (step.gateRepair || step.gate || ["qa", "security"].includes(step.owner)) ? { ignoreParallelCap: true } : {}); // gate-fix/QA verification child: old leases/cap must not starve it (dental/kiryana 20m freeze; T2 QA pending >10min)
      if (!claimed) {
        step.claimWaits = (step.claimWaits || 0) + 1;
        step.claimWaitSince = step.claimWaitSince || now();
        step.resumeChildId = child.id;
        if (step.claimWaits > CLAIM_WAIT_MAX) {
          // Bounded wait exhausted: fail visibly instead of waiting
          // forever. Counter resets so a manual Run (which resets the
          // failed step to pending) gets a fresh wait budget against
          // the same preserved child; no quota was spent on the waits.
          const waits = step.claimWaits;
          step.claimWaits = 0; step.claimWaitSince = null;
          step.status = "failed"; step.finishedAt = now();
          step.attempts = Math.max(1, step.attempts || 0);
          step.error = `child mission could not be claimed after ${waits} waits (parallel cap or lease held by other work for ~${Math.round(waits * CLAIM_WAIT_DELAY_MS / 60000)} min) — step failed visibly instead of waiting forever; Run again to retry the same child`;
          event("orchestration_step_failed", { step: step.n, owner: step.owner, attempts: step.attempts, error: cap(step.error, 300) });
          save(); return;
        }
        step.status = "pending";
        if (!reusingChild) step.attempts = Math.max(0, step.attempts - 1); // attempt not spent
        step.error = `child mission could not be claimed yet (parallel cap or lease held; wait ${step.claimWaits}/${CLAIM_WAIT_MAX}) — server supervisor retries shortly`;
        event("orchestration_step_waiting", { step: step.n, owner: step.owner, error: step.error });
        save(); return { waiting: true, reason: "claim_wait", delayMs: CLAIM_WAIT_DELAY_MS, detail: step.error };
      }
      step.claimWaits = 0; step.claimWaitSince = null; // progress: wait budget resets
      const callsBefore = claimed.requestCount || 0;
      // Sandbox poll-resume spends NO model call — counting it burned
      // the budget during a long Code step and blocked the team.
      if (!claimed.antigravity?.interactionId) orch.modelCalls++;
      save();
      let r;
      // Cap the sandbox poll window to this supervisor window: a 40s poll
      // inside a 45s deadline (plus create/flush) overran the 60s function
      // limit live (504, step stuck "running" at 2/5).
      const pollWindowMs = Math.max(3000, Math.min(30000, deadline - nowMs() - 5000));
      try { r = await runMission(engine, claimed, { workerId: `main-office:orch-${step.n}`, env, fetchImpl, pollWindowMs }); }
      catch (e) { r = { ok: false, reason: "runner_crashed", detail: redactSecrets(e?.message || e) }; }
      after = store.get("missions", child.id);
      if (r?.reason === "storage_wait") {
        step.status = "pending"; step.resumeChildId = child.id;
        if (!reusingChild) step.attempts = Math.max(0, step.attempts - 1);
        step.error = r.detail || "Postgres temporarily unavailable — no quota spent";
        event("orchestration_step_waiting", { step: step.n, owner: step.owner, error: step.error });
        save(); return { waiting: true, reason: "storage_wait", detail: step.error };
      }
      const actualCalls = Math.max(0, (after.requestCount || 0) - callsBefore);
      if (actualCalls > 1) { orch.modelCalls += actualCalls - 1; save(); }
      if (after.status === "running") { // sandbox still working: resume later
        step.status = "running"; step.error = null;
        step.progress = { polls: after.antigravity?.polls || 0,
          sandboxStatus: after.antigravity?.status || "running",
          lastPolledAt: after.antigravity?.lastPolledAt || now(),
          note: "Code sandbox still building — polling resumes automatically, no extra model call" };
        event("orchestration_step_in_flight", { step: step.n, owner: step.owner });
        save(); return;
      }
      if (!r.ok && !["verify", "done"].includes(after.status)) step.error = cap(r.detail || after.blockedReason || r.reason || "step run failed", 800);
    }
    if (["verify", "done"].includes(after.status) && after.evidence) {
      step.status = "done"; step.finishedAt = now(); step.error = null;
      step.summary = cap(after.evidence.summary, 2000); step.mock = Boolean(after.evidence.mock);
      const arts = Array.isArray(after.evidence.artifacts) ? after.evidence.artifacts : [];
      step.artifacts = arts.map((a) => typeof a === "string" ? a : a.name).filter(Boolean).slice(0, 20);
      step.artifactBodies = arts.filter((a) => a && typeof a === "object" && a.content).slice(0, 10);
      if (!step.artifactBodies.length) // bodies live in the artifact registry
        step.artifactBodies = store.all("artifacts", (a) => a.missionId === after.id && a.content)
          .map((a) => ({ name: a.name, summary: a.summary || "", content: a.content })).slice(0, 10);
      // Gate/report steps must never overwrite the deliverable by reusing
      // its filename (45KB landing page -> 6KB QA report as index.html).
      step.artifactBodies = step.artifactBodies.map((a) => ({ ...a, owner: step.owner, step: step.n, gate: step.gate || null,
        templateFallback: Boolean(a.templateFallback || after.evidence.templateFallback),
        name: (step.gate || ["qa","security"].includes(step.owner)) && /\.html?$/i.test(a.name)
          && !/(qa|security|test|verification)[-_ ]?report/i.test(a.name)
          ? `${step.owner}-report.html` : a.name }));
      // F5: renaming a page copy to qa-report.html does not make it a
      // report. If a gate step's report body duplicates an upstream
      // body (or is a verdict-free page), replace it with the recorded
      // verdict from its own evidence.
      if (step.gate || ["qa", "security"].includes(step.owner)) {
        const upstream = orch.steps.filter((x) => x.n !== step.n)
          .flatMap((x) => x.artifactBodies || []);
        step.artifactBodies = step.artifactBodies.map((a) =>
          /report\.html?$/i.test(a.name) && reportBodyIsPageCopy(a, upstream)
            ? { ...a, content: buildQaReportContent({ name: a.name,
                evidence: after.evidence, checkedArtifacts: upstream }),
                summary: a.summary || `QA report: ${after.evidence.status}` }
            : a);
      }
      step.artifacts = step.artifactBodies.length ? step.artifactBodies.map((a) => a.name) : step.artifacts;
      // QA false-verify guard: a gate that reports failure/defects is NOT
      // done just because its evidence status says done.
      const verdictText = `${after.evidence.summary || ""} ${(after.evidence.evidence || []).join(" ")}`;
      const gateFailed = (step.gate || ["qa","security"].includes(step.owner))
        && /\b(fail(ed|ure)?|blocked|blocker|defects? found|does not (pass|meet)|not (ready|verified))\b/i.test(verdictText)
        && !/\b(no|zero|0)\s+(defects?|blockers?|failures?)\b/i.test(verdictText);
      if (gateFailed) {
        // QA is read-only: retrying QA on the same bytes cannot fix
        // the defect it named — it only burned model calls until the
        // budget blocked the task (chai/bakery 8/8 on menu prices).
        // Record the verdict as a defect for the supervisor's bounded
        // gate-repair flow instead: code repairs, QA is invalidated
        // and reruns on the repaired bytes, rounds capped at 2. The
        // step is done-with-defects, never a pass: final approval is
        // withheld until a fresh QA verdict on repaired code passes.
        step.status = "done"; step.finishedAt = now();
        step.error = cap(`QA gate reported failure: ${after.evidence.summary}`, 800);
        step.summary = cap(`QA defects found (repair dispatched, not a pass): ${after.evidence.summary}`, 2000);
        orch.qaGateDefect = { step: step.n, owner: step.owner,
          detail: step.error, at: now(), round: orch.gateRepairRounds || 0 };
        orch.repairs++;
        if (after.status === "verify") {
          try { engine.verifyMission(after.id, { pass: true,
            notes: `supervisor-recorded QA verdict for step ${step.n}: defects found, repair dispatched — this verifies the QA step ran, NOT that the page passed; root remains owner-verify` });
            step.childVerified = true;
          } catch (e) { step.childVerifyError = cap(e?.message || e, 200); }
        }
        recordSpan(orch, { step: step.n, owner: step.owner, attempt: step.attempts, ms: Date.now()-spanStart, status: "qa_defects" });
        makeCheckpoint(orch, step); releaseLeases(orch, step);
        event("orchestration_qa_defects", { step: step.n, owner: step.owner, error: cap(step.error, 300) });
        save(); return;
      }
      if ((step.gate || ["qa", "security"].includes(step.owner))
          && orch.qaGateDefect?.step === step.n) orch.qaGateDefect = null;
      const ret = validateReturnPacket(after.evidence);
      if (!ret.ok) step.summary += ` [return-contract warnings: ${ret.errors.join(", ")}]`;
      // F6 VERIFY->DONE: an accepted step's child used to sit in VERIFY
      // forever (6 stuck: 5 children + root) because nobody verified
      // children — only the root is the owner's verify. The supervisor
      // deterministically accepted this step (evidence + gate-failure
      // guard above), so it verifies the child with that recorded.
      if (after.status === "verify") {
        try { engine.verifyMission(after.id, { pass: true,
          notes: `supervisor-accepted step ${step.n} (${step.owner}): evidence recorded, gate-failure guard passed; root mission remains owner-verify` });
          step.childVerified = true;
        } catch (e) { step.childVerifyError = cap(e?.message || e, 200); }
      }
      recordSpan(orch, { step: step.n, owner: step.owner, attempt: step.attempts, ms: Date.now()-spanStart, status: "done" });
      makeCheckpoint(orch, step); releaseLeases(orch, step);
      event("orchestration_step_done", { step: step.n, owner: step.owner, attempts: step.attempts });
      save(); return;
    }
    // Provider quota/input failure is NOT a quality repair round. Queue
    // visibly with backoff and rotate on the next window; bounded by
    // providerAttempts + model-call/cost caps, never manual Reclaim.
    const providerKind = after.providerFailure?.kind || null;
    if (["blocked", "failed"].includes(after.status)
        && (providerKind || recoveryEligible(after, { now: nowMs() }))) {
      step.providerAttempts = (step.providerAttempts || 0) + 1;
      step.attempts = Math.max(0, step.attempts - 1); // repair cap unspent
      step.error = cap(step.error || after.blockedReason || `provider ${providerKind || "failure"}`, 800);
      releaseLeases(orch, step);
      if (step.providerAttempts > PROVIDER_RETRY_CAP) {
        step.status = "failed"; step.finishedAt = now(); save(); return;
      }
      step.status = "pending";
      const retryAt = after.nextRetryAt ? Date.parse(after.nextRetryAt) : NaN;
      // Honour the provider's own retryDelaySec even when blockMission
      // stamped no nextRetryAt (early requestCount): retrying a 429 /
      // input-limit before its window just re-hits quota and burns the
      // bounded providerAttempts cap. The faster schedule is ONLY for
      // transient 503/timeout rotation; quota kinds keep the Phase0
      // 5s/15s/45s/90s visible backoff inside the 20m window.
      const hintSec = Number(after.providerFailure?.retryDelaySec);
      const hintMs = Number.isFinite(hintSec) && hintSec > 0
        ? Math.min(90000, Math.max(5000, hintSec * 1000)) : NaN;
      const schedule = ["503", "timeout"].includes(providerKind)
        ? [3000, 8000, 20000, 45000] : [5000, 15000, 45000, 90000];
      const delayMs = Number.isFinite(retryAt) ? Math.min(90000, Math.max(5000, retryAt - nowMs()))
        : Number.isFinite(hintMs) ? hintMs
        : schedule[Math.min(step.providerAttempts - 1, 3)];
      recordSpan(orch, { step: step.n, owner: step.owner, attempt: step.attempts, ms: Date.now()-spanStart, status: "provider_wait", detail: step.error });
      event("orchestration_step_provider_wait", { step: step.n, owner: step.owner, providerAttempts: step.providerAttempts, delayMs, error: cap(step.error, 300) });
      save();
      return { waiting: true, reason: "provider_wait", delayMs,
        detail: `Step ${step.n} (${step.owner}) provider ${providerKind || "failure"} — queued automatically with backoff, fallback model rotates next window; no manual Reclaim needed.` };
    }
    // Failed/blocked: capped repair with the exact defect, else visible fail.
    step.error = cap(step.error || after.blockedReason || `child mission ${after.status}`, 800);
    if (step.attempts > ORCH_CAPS.repairCap) {
      step.status = "failed"; step.finishedAt = now();
      event("orchestration_step_failed", { step: step.n, owner: step.owner, attempts: step.attempts, error: cap(step.error, 300) });
      save(); return;
    }
    orch.repairs++; recordProgress(orch, step, step.error);
    step.mast = mastLabel(step.error);
    const loop = loopDetector(orch, `${step.n}:${step.error}`);
    if (loop.loop) step.error = `${step.error} | ${loop.detail} [${step.mast}]`;
    releaseLeases(orch, step);
    recordSpan(orch, { step: step.n, owner: step.owner, attempt: step.attempts, ms: Date.now()-spanStart, status: "repair", detail: step.error });
    event("orchestration_step_repair", { step: step.n, owner: step.owner, attempt: step.attempts, error: cap(step.error, 300) });
    save();
    } finally {
      const held = (orch.leases || []).length;
      releaseLeases(orch, step);
      if ((orch.leases || []).length !== held) { try { save(); } catch {} }
    }
  }
}
