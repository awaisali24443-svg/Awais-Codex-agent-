// Internal orchestration (2026-12-30, Awais order: resume where stopped,
// using his 100+ GitHub orchestration skills list via the Skill Loader).
//
// Before this module the Hydrogen plan was only injected as text into ONE
// lead mission — the lead agent did everything alone. Now Main Office is
// the supervisor: plan steps become child missions dispatched to their
// owner agents, independent steps run in parallel waves (cap 3), every
// handoff carries the previous steps' evidence, QA/Security steps check
// other agents' work, a failed step gets capped repair rounds, and the
// whole run is resumable: state lives on the root mission, so a killed
// serverless window resumes on the next Run instead of restarting (and
// never silently — every transition is a missionEvent + visible state).
//
// Patterns used (from the cached skills, loaded per step by the loader):
// supervisor (Main Office dispatches, agents never talk directly),
// plan-and-delegate (Hydrogen plan -> step missions), parallel dispatch
// (independent steps in one wave), handoff (evidence context pack),
// circuit breaker / caps (reliability module: maxParallel, repair cap,
// quota ledger per child mission — one global key, one ledger).

import { appendMissionEvent, taskCostCapUsd, costLedgerForTask } from "../reliability/backend.js";
import { registerEvidenceArtifacts, artifactSha256, isReportArtifactName } from "../evidence/backend.js";
import { ensureStudioProject } from "../pipeline/projects.js";
import { isLeaseLive, recoveryEligible } from "../missions/backend.js";
import { cap, now, ORCH_CAPS } from "./shared.js";
import { classifyEffort, buildDag, readySteps, modelCallBudgetFor, findDagCycle } from "./dag.js";
import { selectPrimaryArtifact } from "./handoff.js";
import { integrationOwner, selectWaveSingleWriter } from "./leases.js";
import { budgetCheck, extendBudgetOnResume, orchElapsedMs, planSignature, blockedPlanMatches } from "./retry.js";
import { traceSummary } from "./checkpoints.js";
import { memoryTiers } from "./context.js";
import { fullQaGate, previewPerRun } from "./qa-gate.js";
import { repairStepArtifacts } from "./artifact-repair.js";
import { artifactDigest, restoreUnchangedGateSteps } from "./gate-cache.js";
import { scoreGoldenV2 } from "./golden.js";
import { playwrightGate } from "./browser-gate.js";
import { runStep } from "./step-runner.js";

// ---- supervisor run ---------------------------------------------------------
// runMission injected (workers). Resumable: call again after a kill/deadline
// and it continues from stored step state; done steps never rerun.
// Returns {ok, state, done, total, blockedStep?, reason?, detail?}.
const orchInFlight = new Set();
export async function runOrchestration(engine, rootId, opts = {}) {
  const supervisorOwner = opts.supervisorOwner || `main-office:orchestrator:${globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)}`;
  if (orchInFlight.has(rootId))
    return { ok: true, state: "running", reason: "already_running",
      detail: "Orchestration is already running in this process — a second supervisor was not started and no quota was spent.",
      mission: engine.store.get("missions", rootId) };
  orchInFlight.add(rootId);
  // Root lease heartbeat (live 2026-12-30): the supervisor lease was
  // claimed once (120s) and never refreshed, so a multi-window run showed
  // "runner died / lease expired" while work was healthy, and another
  // instance could reclaim mid-run. Beat + flush so other instances see it.
  const beat = setInterval(() => {
    try {
      const m = engine.store.get("missions", rootId);
      if (m?.status === "running" && m.lease?.owner === supervisorOwner
          && !(m.orchestration?.nextResumeAt && Date.parse(m.orchestration.nextResumeAt) <= Date.now())) {
        engine.heartbeat(rootId, supervisorOwner, 600000, m.lease?.token);
        // No flush per beat: coalesced save persists the heartbeat
        // without forcing a whole-document UPDATE every 20s.
      }
    } catch {}
  }, 60000);
  beat.unref?.();
  const windowStart = Date.now();
  try { return await runOrchestrationInner(engine, rootId, { ...opts, supervisorOwner }); }
  finally {
    clearInterval(beat); orchInFlight.delete(rootId);
    try { // accumulate ACTIVE time only; idle gaps between windows free
      const m = engine.store.get("missions", rootId);
      if (m?.orchestration) {
        m.orchestration.activeMs = (m.orchestration.activeMs || 0) + Math.min(Date.now() - windowStart, 120000);
        m.orchestration.windowStartedAtMs = null;
        engine.store.update("missions", rootId, { orchestration: m.orchestration });
      }
    } catch {}
  }
}
async function runOrchestrationInner(engine, rootId, { runMission, env = process.env, fetchImpl, deadlineMs = 52000, nowMs = Date.now, supervisorOwner = "main-office:orchestrator", manualResume = false } = {}) {
  const store = engine.store;
  let root = store.get("missions", rootId);
  if (!root) { const e = new Error("mission not found"); e.statusCode = 404; throw e; }
  if (!root.plan?.steps?.length)
    return { ok: false, reason: "no_plan", detail: "Mission has no Hydrogen plan to orchestrate — plan first, nothing was run." };
  const deadline = nowMs() + Math.max(5000, deadlineMs);
  let orch = root.orchestration;
  const orchCounts = () => ({ done: (orch?.steps || []).filter((x) => x.status === "done").length,
    total: orch?.steps?.length || root.plan.steps.length });
  // Root lease ownership is a hard stop, checked BEFORE any orchestration
  // state is created/resumed or any child is dispatched: a supervisor
  // that does not own the root lease must wait, never fall through.
  const rootWait = (reason, detail) => ({ ok: true, state: "running", reason, detail,
    ...orchCounts(), mission: store.get("missions", rootId) || root });
  if (root.status === "blocked") {
    try { engine.transition(root, "queued", { blockedReason: null, lease: null }); root = store.get("missions", rootId); }
    catch { return { ok: false, state: orch?.state || "blocked", reason: "root_not_runnable",
      detail: "Root mission is blocked and could not be requeued — no children were dispatched and no quota was spent.",
      ...orchCounts(), mission: root }; }
  }
  if (root.status === "queued") {
    // Supervisor coordination spends no model call; stale roots must not
    // starve it (ignoreParallelCap), but a failed claim still hard-stops.
    const c = engine.claimMission(rootId, supervisorOwner, { leaseMs: 600000, ignoreParallelCap: true });
    if (!c) return rootWait("root_claim_wait",
      "Root mission could not be claimed by this supervisor (already in flight or held elsewhere) — no children were dispatched and no quota was spent; auto-resume retries.");
    root = c;
  } else if (root.status === "running") {
    if (root.lease?.owner === supervisorOwner) {
      try { root = engine.heartbeat(rootId, supervisorOwner, 600000, root.lease?.token) || root; }
      catch { return rootWait("root_lease_held",
        "Root lease heartbeat failed (lease taken over) — this supervisor dispatched no children and spent no quota."); }
    } else if (isLeaseLive(root, nowMs())) {
      // Another window/worker holds a live lease: do not dispatch a
      // second wave or overwrite step state. Shortened pause leases
      // expire immediately, so the next auto-resume window takes over.
      const otherSupervisor = String(root.lease?.owner || "").startsWith("main-office:orchestrator");
      return rootWait(otherSupervisor ? "already_running" : "root_lease_held",
        otherSupervisor
          ? "Another supervisor window holds the root lease — this window dispatched nothing and spent no quota."
          : "Root mission is running under a live non-orchestrator lease — this supervisor dispatched no children and spent no quota; it retries after that lease ends or expires.");
    } else {
      const c = engine.claimMission(rootId, supervisorOwner, { leaseMs: 600000 });
      if (!c) return rootWait("root_claim_wait",
        "Expired root lease could not be reclaimed by this supervisor (parallel cap or held elsewhere) — no children were dispatched and no quota was spent; auto-resume retries.");
      root = c;
    }
  } else {
    // All-done orch on a verify/done root is idempotent; on a
    // queued/blocked/running root it still claims + finalizes below
    // (finalize heal), it just never dispatches another child.
    if (orch?.state === "done" && orch.steps?.length
        && orch.steps.every((s) => s.status === "done")
        && ["verify", "done"].includes(root.status)) {
      try { ensureStudioProject(store, root); } catch {} // F6 heal: pre-fix roots get their project record
      return { ok: true, state: "done", reason: "already_done",
        detail: "Orchestration already finished — nothing was dispatched again and no quota was spent.",
        ...orchCounts(), mission: store.get("missions", rootId) || root }; }
    return { ok: false, state: orch?.state || root.status, reason: "root_not_runnable",
      detail: `Root mission is ${root.status}, not queued/running/blocked — orchestration dispatched no children and spent no quota.`,
      ...orchCounts(), mission: root };
  }
  root = store.get("missions", rootId) || root;
  if (root.status !== "running" || root.lease?.owner !== supervisorOwner)
    return rootWait("root_lease_held",
      "Supervisor does not own the root lease — no children were dispatched and no quota was spent.");
  try { await store.flush?.(); } catch {}
  orch = root.orchestration;
  if (!orch || orch.state === "blocked") { // fresh or owner retry after block
    const prior = orch?.state === "blocked" ? orch : null;
    const effort = classifyEffort(root.objective, root.plan);
    const freshSteps = buildDag(root.plan, root.objective);
    const samePlan = prior?.steps?.length ? blockedPlanMatches(root, prior, freshSteps) : false;
    // Budget sized from the DAG's legit bounded path (steps + gate
    // repair rounds + retries), not a flat tier cap that a fresh task
    // exhausts mid-repair and then needs a manual Resume to extend.
    const defaultBudget = { maxModelCalls: modelCallBudgetFor(effort, freshSteps),
      maxWallMs: 20*60*1000, maxRepairs: 12, maxCostUsd: taskCostCapUsd(env) };
    if (prior && samePlan) {
      // Resume the EXISTING object: attempts, gateRepairRounds, history,
      // checkpoints, leases, spans, progress and every cap counter stay
      // exactly as they were — a blocked retry must not reset them.
      orch = prior;
      orch.state = "running"; orch.planHash = planSignature(root);
      orch.effort = orch.effort || effort;
      orch.budget = orch.budget || defaultBudget;
      orch.integrationOwner = orch.integrationOwner || integrationOwner(orch.steps || []);
      orch.modelCalls = orch.modelCalls || 0; orch.repairs = orch.repairs || 0;
      orch.gateRepairRounds = orch.gateRepairRounds || 0;
      orch.skillsLoaded = orch.skillsLoaded || []; orch.history = orch.history || [];
      orch.spans = orch.spans || []; orch.checkpoints = orch.checkpoints || [];
      orch.progressLog = orch.progressLog || []; orch.leases = orch.leases || [];
      orch.nextResumeAt = null; orch.nextResumeStartedAt = null; orch.nextResumeReason = null;
      // Failed AND blocked steps retry with attempts/error intact
      // (repair cap is not reset); done steps are kept, never rerun.
      // Blocked steps (gate-exhausted QA) were not reset, so a resumed
      // run had no ready step and none running — a terminal deadlock
      // instead of a QA rerun on the deterministically repaired page.
      for (const s of orch.steps || [])
        if (["failed", "blocked"].includes(s.status)) { s.status = "pending"; s.finishedAt = null; }
    } else {
      orch = { state: "running", planHash: planSignature(root),
        startedAt: prior?.startedAt || now(), startedAtMs: prior?.startedAtMs || nowMs(),
        steps: freshSteps, modelCalls: 0, repairs: 0, gateRepairRounds: 0,
        skillsLoaded: [], history: [], effort, budget: defaultBudget,
        spans: [], checkpoints: [], progressLog: [], leases: [], integrationOwner: null };
      orch.integrationOwner = integrationOwner(orch.steps);
      if (prior) {
        // Plan changed since the block: done steps are NOT copied onto
        // different steps by index. Caps/history still carry over so a
        // plan edit cannot reset spend/repair/gate-repair limits.
        orch.modelCalls = prior.modelCalls || 0;
        orch.repairs = prior.repairs || 0;
        orch.gateRepairRounds = prior.gateRepairRounds || 0;
        orch.history = prior.history || []; orch.checkpoints = prior.checkpoints || [];
        orch.spans = prior.spans || []; orch.progressLog = prior.progressLog || [];
        orch.skillsLoaded = prior.skillsLoaded || []; orch.leases = prior.leases || [];
        orch.budget = { ...(prior.budget || orch.budget) };
        orch.activeMs = prior.activeMs; orch.budgetExt = prior.budgetExt;
        orch.resumeCount = prior.resumeCount || 0;
        orch.providerWaits = prior.providerWaits || 0; orch.costUsd = prior.costUsd;
        orch.rev = prior.rev || 0; // merge rev must never regress
        orch.planChangedOnRetry = true;
      }
    }
    if (prior) {
      // Resume EXTENDS the exhausted budget (was: startedAtMs preserved,
      // 30min wall from original start -> instant re-block loop at 2/5).
      // Counters above are preserved; only the budget ceiling tops up,
      // bounded by the no-progress guard in extendBudgetOnResume.
      const ext = extendBudgetOnResume(orch, { nowMs, reason: "blocked_resume", manual: manualResume });
      orch.budgetExtension = ext.ok ? ext : null;
      orch.noProgressBlock = ext.ok ? null : ext.detail;
    }
    root = store.update("missions", rootId, { orchestration: orch });
    appendMissionEvent(store, rootId, "orchestration_started", { steps: orch.steps.length,
      owners: [...new Set(orch.steps.map((s) => s.owner))].join(","),
      resumed: Boolean(prior), planChanged: Boolean(prior && !samePlan) });
  }
  orch.windowStartedAtMs = nowMs();
  if (orch.activeMs === undefined && orch.state === "running")
    orch.activeMs = Math.min(orchElapsedMs(orch, nowMs), orch.budget?.maxWallMs || 30 * 60 * 1000);
  const save = () => { orch.rev = (orch.rev || 0) + 1; root = store.update("missions", rootId, { orchestration: orch }); };
  // Supervisor is exiting this window: shorten the 600s root lease so UI
  // auto-resume starts the next window in seconds, not after ~10 silent
  // minutes (code-audit P1; live Task 1 sat 13m at 2/6). Heartbeat stops
  // with the window, so shortening cannot expose a running supervisor.
  const pauseLease = (reason, delayMs = 0) => {
    try {
      const m = store.get("missions", rootId);
      if (m?.status === "running" && m.lease?.owner === supervisorOwner) {
        const t = Date.now(); // real clock: lease expiry is compared by UI/other windows in real time
        // nextResumeStartedAt: explicit backoff-cap anchor (integration-4).
        // modules/supervisor backoffDue caps a far-future nextResumeAt
        // from when it was STAMPED; it previously had to infer that from
        // lease.heartbeatAt/updatedAt, which any later unrelated write
        // moves. Stamp it in the same write, from the same clock reading.
        root = store.update("missions", rootId, { lease: { ...m.lease, heartbeatAt: t, expiresAt: t - 1 }, // already expired: next window claims immediately
          orchestration: { ...orch, nextResumeAt: new Date(t + Math.max(0, delayMs)).toISOString(),
            nextResumeStartedAt: new Date(t).toISOString(), nextResumeReason: reason } });
        orch.nextResumeAt = root.orchestration.nextResumeAt;
        orch.nextResumeStartedAt = root.orchestration.nextResumeStartedAt;
        orch.nextResumeReason = reason;
      }
    } catch {}
  };
    if (store.degraded) {
      const delayMs = Math.max(5000, Math.min(60000, (store.nextProbeAt || Date.now() + 15000) - Date.now()));
      pauseLease("storage_wait", delayMs);
      return { ok: true, state: "running", reason: "storage_wait",
        detail: "Postgres is temporarily unavailable — orchestration paused before claiming a child or spending quota; server supervisor retries after the storage probe.",
        done: orch.steps.filter((x) => x.status === "done").length, total: orch.steps.length, mission: store.get("missions", rootId) };
    }
  const blockRoot = (reason) => {
    const m = store.get("missions", rootId); root = m;
    if (m?.status === "running") { try { engine.blockMission(rootId, reason); } catch {} }
    else if (m?.status === "queued") { try { engine.transition(m, "blocked", { blockedReason: reason, lease: null }); } catch {} }
    root = store.get("missions", rootId);
  };
  // Partial-evidence snapshot: a pause (approval, gate repair, block)
  // must not leave root.evidence null while finished steps already
  // produced artifacts — evidence.orchestration readers crash on null
  // and the root card shows no artifact rows. Same shape as the
  // finalize evidence, honestly marked partial with the pause state.
  // Refs point at the CHILD registry rows that already hold the bodies
  // (preview includes child/ref rows); registering a pre-repair body
  // under the root would pollute its version history with a superseded
  // defective version — root registration stays a finalize act, and
  // finalize overwrites this snapshot with the done evidence.
  const snapshotEvidence = (detail) => {
    try {
      const cur = store.get("missions", rootId);
      if (!cur || ["verify", "done"].includes(cur.status)) return;
      const allBodies = orch.steps.flatMap((s) => s.artifactBodies || []);
      const primary = selectPrimaryArtifact(allBodies);
      const artifacts = [];
      const seenBody = new Set();
      for (const a of [primary, ...allBodies].filter(Boolean)) {
        const key = artifactSha256(a.content || "");
        if (a.content && seenBody.has(key) && !isReportArtifactName(a.name)) continue;
        if (a.content) seenBody.add(key);
        artifacts.push(a !== primary && primary && a.name === primary.name
          ? { ...a, name: a.name.replace(/(\.[^.]+)$/, `-step${a.step || "x"}$1`) } : a);
      }
      if (!orch.executableQa && artifacts.length)
        orch.executableQa = fullQaGate(allBodies, cur.objective);
      const doneSteps = orch.steps.filter((s) => s.status === "done");
      const evidence = {
        status: orch.state, partial: true, mock: orch.steps.some((s) => s.mock),
        summary: `Orchestration ${orch.state}: ${doneSteps.length}/${orch.steps.length} steps done. ${cap(detail, 500)}`,
        artifacts: artifacts.length ? artifacts : orch.steps.flatMap((s) => s.artifacts || []),
        evidence: doneSteps.map((s) => `step ${s.n} ${s.owner} done (attempts ${s.attempts}, skills: ${(s.loadedSkills || []).join(", ") || "none"})`),
        risks: [], next: cap(detail, 500),
        skills_applied: [...new Set(orch.skillsLoaded || [])].map((id) => ({ skill: id, how: "loaded by Skill Loader for an orchestrated step" })),
        primaryArtifact: primary ? { name: primary.name, bytes: Buffer.byteLength(primary.content || ""), owner: primary.owner || null, step: primary.step || null } : null,
        orchestration: { steps: orch.steps.length, modelCalls: orch.modelCalls, repairs: orch.repairs,
          effort: orch.effort, trace: traceSummary(orch), executableQa: orch.executableQa || null,
          golden: scoreGoldenV2(orch, { artifacts }), browserQa: orch.browserQa || null,
          costUsd: orch.costUsd ?? costLedgerForTask(store, cur).estCostUsd,
          previewPerRun: previewPerRun(orch) },
      };
      const registry = store.all("artifacts", (a) => a.missionId === rootId
        || orch.steps.some((x) => x.childMissionId === a.missionId));
      const refs = [], names = [];
      for (const a of artifacts) {
        const sha = a.content ? artifactSha256(a.content) : null;
        const rec = sha ? registry.find((r) => r.sha256 === sha && r.content) : null;
        if (rec) {
          refs.push({ id: rec.id, name: a.name, summary: a.summary || "", sha256: rec.sha256, bytes: rec.bytes, version: rec.version });
          names.push(`${a.name} — ${a.summary || evidence.summary}`.slice(0, 400)
            + ` (sha256:${rec.sha256.slice(0, 16)}…, ${rec.bytes} bytes, artifact:${rec.id})`);
        } else names.push(a.name);
      }
      evidence.artifacts = names.length ? names : evidence.artifacts;
      evidence.artifactRefs = refs;
      evidence.orchestration.previewPerRun = previewPerRun(orch, registry);
      root = store.update("missions", rootId, { evidence });
    } catch { /* snapshot is best-effort; the pause itself still reports */ }
  };
  if (orch.noProgressBlock) {
    orch.state = "blocked"; save(); blockRoot(orch.noProgressBlock);
    return { ok: false, state: "blocked", reason: "no_progress_budget", detail: orch.noProgressBlock,
      done: orch.steps.filter((s) => s.status === "done").length, total: orch.steps.length, mission: store.get("missions", rootId) };
  }
  // Running team resumed in a new window with budget already spent
  // (long Code sandbox / idle gap): extend once, recorded, never loop.
  if (orch.state === "running" && !budgetCheck(orch, { nowMs }).ok) {
    const waitResume = ["storage_wait", "claim_wait", "provider_wait", "file_lease_wait"].includes(orch.nextResumeReason);
    const ext = extendBudgetOnResume(orch, { nowMs, reason: "window_resume", countNoProgress: !waitResume, manual: manualResume });
    if (ext.ok) { orch.budgetExtension = ext; save();
      appendMissionEvent(store, rootId, "orchestration_budget_extended",
        { resumeCount: ext.resumeCount, maxWallMs: orch.budget.maxWallMs, maxModelCalls: orch.budget.maxModelCalls }); }
  }
  const event = (type, detail) => { orch.history.push({ at: now(), type, ...detail }); appendMissionEvent(store, rootId, type, detail); save(); };

  while (true) {
    const steps = orch.steps;
    if (steps.every((s) => s.status === "done")) break;
    const failed = steps.find((s) => s.status === "failed");
    if (failed) {
      orch.state = "blocked"; save();
      const reason = `Step ${failed.n} (${failed.owner}) "${failed.title}" failed after ${failed.attempts} attempt(s): ${failed.error || "unknown error"}. Fix the cause, then Run again — completed steps will not rerun.`;
      blockRoot(reason);
      event("orchestration_blocked", { step: failed.n, owner: failed.owner, error: cap(failed.error, 300) });
      return { ok: false, state: "blocked", reason: "step_failed", detail: reason,
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    // Heal steps left "running" by a killed window / claim-cap wait:
    // child not actually running -> back to pending (attempt not spent).
    for (const s of steps.filter((x) => x.status === "running")) {
      const child = s.childMissionId ? store.get("missions", s.childMissionId) : null;
      const childRunning = isLeaseLive(child, nowMs());
      if (!childRunning && !engine.inFlight?.has(child?.id)) {
        // Sandbox/queued/provider child is resumable: keep its identity so
        // runStep polls/requeues THAT child instead of creating an orphan.
        s.resumeChildId = child && ["queued", "running", "blocked", "failed"].includes(child.status)
          && (child.antigravity?.interactionId || child.status === "queued" || recoveryEligible(child, { now: nowMs() }))
          ? child.id : null;
        s.status = "pending";
        if (!s.resumeChildId && s.attempts > 0 && child?.status !== "blocked" && child?.status !== "failed") s.attempts--;
      }
    }
    const restoredGate = restoreUnchangedGateSteps(orch);
    if (restoredGate.length) {
      save();
      event("orchestration_gate_verdict_reused", { steps: restoredGate.join(","),
        detail: "gate repair left artifact bytes unchanged; QA/security verdicts on identical bytes reused instead of rerunning model calls" });
      continue;
    }
    // Deterministic artifact repair BEFORE any QA/security step (or
    // the final gate) sees the page, not only after every step is
    // done: QA is read-only, so an empty menu / wrong exact prices /
    // emoji controls sent QA into futile retry rounds on unchanged
    // bytes, burning the model-call budget to 8/8. Repair is code,
    // zero model calls, objective facts only, and idempotent.
    if (repairStepArtifacts(steps, root.objective)) {
      save();
      event("orchestration_deterministic_repair", {
        detail: "empty menu/exact supplied prices/sections/emoji controls repaired in code before QA; no model call spent" });
    }
    const ready = readySteps(steps);
    if (!ready.length) { // deps stuck on a running child from a killed window
      const running = steps.filter((s) => s.status === "running");
      if (running.length) {
        orch.state = "running"; save(); pauseLease("steps_in_flight");
        return { ok: true, state: "running", reason: "steps_in_flight",
          detail: `Step(s) ${running.map((s) => s.n).join(", ")} still running from an earlier window — Run again to resume; nothing was restarted.`,
          done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
      }
      // Deadlock heal (bounded, recorded): merged/resumed state can
      // strand pending steps behind a blocked step, a dangling/self
      // dependency, or a dependency cycle — none of which a manual
      // Resume can fix, so the run deadlocked terminally (mobile
      // repair). Heal deterministically: blocked steps rerun, deps on
      // missing/self steps are pruned, a cycle loses its closing dep.
      // Each heal is persisted and capped, so a truly stuck team
      // still blocks visibly instead of looping.
      orch.deadlockHeals = orch.deadlockHeals || 0;
      if (orch.deadlockHeals < 3) {
        const byN = new Map(steps.map((s) => [s.n, s]));
        const healed = [];
        for (const s of steps) {
          if (s.status === "blocked") { s.status = "pending"; s.finishedAt = null; healed.push(`step ${s.n} blocked->pending`); }
          const deps = (s.dependsOn || []).filter((d) => d !== s.n && byN.has(d));
          if (deps.length !== (s.dependsOn || []).length) { s.dependsOn = deps; healed.push(`step ${s.n} dangling deps pruned`); }
        }
        const cycle = findDagCycle(steps.filter((s) => s.status === "pending"));
        if (cycle && cycle.length > 1) {
          const closer = byN.get(cycle[cycle.length - 2]);
          const target = cycle[cycle.length - 1];
          if (closer) { closer.dependsOn = (closer.dependsOn || []).filter((d) => d !== target);
            healed.push(`cycle ${cycle.join("->")} broken at step ${closer.n}`); }
        }
        if (healed.length) {
          orch.deadlockHeals++; save();
          event("orchestration_deadlock_healed", { heals: orch.deadlockHeals, detail: healed.join("; ") });
          continue;
        }
      }
      orch.state = "blocked"; save(); blockRoot("Orchestration deadlock: no step is ready and none is running.");
      return { ok: false, state: "blocked", reason: "deadlock",
        detail: "Orchestration deadlock: no step is ready and none is running — dependency state is inconsistent, recorded for inspection.",
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    if (nowMs() > deadline - 3000) {
      orch.state = "running"; save(); pauseLease("deadline_pause");
      return { ok: true, state: "running", reason: "deadline_pause",
        detail: `Paused at the time budget with ${steps.filter((s) => s.status === "done").length}/${steps.length} steps done — Run again to continue from here.`,
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    orch.costUsd = costLedgerForTask(store, root).estCostUsd;
    const budget = budgetCheck(orch, { nowMs });
    // A wave of only deterministic steps (Main Office intake/report)
    // spends no model call: an exhausted budget must not block it —
    // the run then reaches the final gate and completes with zero
    // Resume instead of stranding at e.g. 8/8 with only reporting left.
    const waveNeedsModel = ready.some((s) => s.owner !== "main-office"
      && (!s.requiresApproval || s.approved));
    if (!budget.ok && waveNeedsModel) {
      // Budget exhausted is a visible block, not an endless "running"
      // pause (effort model-call cap was previously ignored entirely).
      orch.state = "blocked"; save(); blockRoot(budget.detail);
      event("orchestration_blocked", { error: budget.detail });
      return { ok: false, state: "blocked", reason: budget.reason, detail: budget.detail,
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    const needApproval = ready.find((s) => s.requiresApproval && !s.approved);
    if (needApproval && ready.every((s) => s.requiresApproval && !s.approved)) {
      orch.state = "awaiting_approval";
      snapshotEvidence(`Step ${needApproval.n} (${needApproval.owner}) needs owner approval before it runs.`);
      save(); pauseLease("awaiting_approval");
      event("orchestration_awaiting_approval", { step: needApproval.n, owner: needApproval.owner });
      return { ok: false, state: "awaiting_approval", reason: "approval_required",
        detail: `Step ${needApproval.n} (${needApproval.owner}) "${needApproval.title}" needs owner approval before it runs — approve it, then Run again. Nothing was executed.`,
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    if (waveNeedsModel && orch.modelCalls >= (orch.budget?.maxModelCalls || ORCH_CAPS.maxModelCalls)) {
      orch.state = "blocked"; save();
      const reason = `Orchestration model-call cap reached (${orch.modelCalls}/${orch.budget?.maxModelCalls || ORCH_CAPS.maxModelCalls}) — stopped before spending more quota. Completed steps are kept; Run again extends the budget.`;
      blockRoot(reason);
      event("orchestration_blocked", { error: reason });
      return { ok: false, state: "blocked", reason: "model_call_cap", detail: reason,
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    // One wave: ready steps in parallel, capped. Root lease counts toward
    // the studio cap, so children get maxParallel-1 slots when root runs.
    const wave = selectWaveSingleWriter(ready.filter((s) => !s.requiresApproval || s.approved), Math.max(1, Math.min(ORCH_CAPS.maxParallel, orch.effort?.maxParallel || 3))); // root is coordination, not a worker slot
    if (wave.length > 1) event("orchestration_wave", { steps: wave.map((s) => s.n).join(","), owners: wave.map((s) => s.owner).join(",") });
    const waveResults = await Promise.all(wave.map((step) => runStep(engine, root, orch, step, { runMission, env, fetchImpl, event, save, deadline, nowMs })));
    save();
    try { await store.flush?.(); } catch {}
    const waiting = waveResults.find((r) => r?.waiting);
    if (waiting) {
      // Claim/provider wait: step is pending with repair attempt unspent.
      // Visible nextResumeAt/backoff prevents busy auto-resume loops and
      // Postgres write-conflict storms; no manual Reclaim is needed.
      const waitReason = waiting.reason || "claim_wait";
      const delayMs = waiting.delayMs ?? (waitReason === "provider_wait" ? 60000 : waitReason === "storage_wait" ? Math.max(5000, Math.min(60000, (store.nextProbeAt || Date.now() + 15000) - Date.now())) : 15000);
      orch.state = "running"; orch.providerWaits = (orch.providerWaits || 0) + (waitReason === "provider_wait" ? 1 : 0);
      save(); pauseLease(waitReason, delayMs);
      return { ok: true, state: "running", reason: waitReason,
        detail: waiting.detail || (waitReason === "storage_wait" ? "Postgres is temporarily unavailable — step paused before claim/quota spend; server supervisor retries after the storage probe." : "A step child could not be claimed yet (parallel cap or lease held) — auto-resume retries shortly; no attempt or quota was spent."),
        done: steps.filter((x) => x.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
  }


  // Final-gate blocker must not be a dead end (architect Risk 4): turn
  // findings into ONE bounded repair step, pause with short lease, next
  // window runs it and re-gates. Cap 2 rounds, then visible block.
  const gateRepairOrBlock = (kind, detail) => {
    orch.gateRepairRounds = orch.gateRepairRounds || 0;
    if (orch.gateRepairRounds < 2) {
      orch.gateRepairRounds++; orch.repairs = (orch.repairs || 0) + 1;
      const lastWriter = [...orch.steps].reverse().find((x) => ["code", "design"].includes(x.owner));
      const n = Math.max(...orch.steps.map((x) => x.n)) + 1;
      orch.lastGateRepairAt = now(); orch.lastGateRepairRound = orch.gateRepairRounds;
      orch.gateRepairBaseDigest = artifactDigest(orch.steps);
      orch.steps.push({ n, title: `Fix ${kind} gate defects`, owner: "code",
        detail: `The final ${kind} QA gate blocked the deliverable. Fix exactly these defects in the primary page and return the complete corrected index.html: ${detail}`,
        check: "Corrected page passes the final QA gate: content sections visibly populated AND controls work when clicked/typed/submitted (add-to-total, modal, search filter, calculator total, form success).",
        dependsOn: lastWriter ? [lastWriter.n] : [], status: "pending", attempts: 0,
        childMissionId: null, summary: null, error: null, loadedSkills: [],
        startedAt: null, finishedAt: null, gateRepair: kind, fileGlobs: ["index.html", "app/**", "src/**"],
        requiresApproval: false, approved: false });
      // F4: QA/security approvals from BEFORE the repair checked the
      // old code — they must not certify the repaired page. Invalidate
      // done QA/security/report steps; they rerun after the repair step
      // (dependsOn n) and produce fresh evidence. Prior verdict kept
      // as staleQaEvidence for audit, never reused as approval.
      const invalidated = [];
      for (const s of orch.steps) {
        if (s.n === n || s.status !== "done") continue;
        if (!(s.gate || s.gateRepair || ["qa", "security"].includes(s.owner)
            || (s.owner === "main-office" && s.n > 1))) continue; // report step, not intake
        if (s.gateRepair) {
          s.staleQaEvidence = { summary: cap(s.summary, 500), finishedAt: s.finishedAt,
            contradictedByGate: kind, at: orch.lastGateRepairAt };
          s.summary = `Not accepted — ${detail}`; s.error = detail; continue;
        }
        s.staleQaEvidence = { summary: cap(s.summary, 500), finishedAt: s.finishedAt,
          invalidatedByGateRepairRound: orch.gateRepairRounds, at: orch.lastGateRepairAt };
        s.status = "pending"; s.summary = null; s.error = null; s.finishedAt = null;
        s.artifacts = []; s.artifactBodies = []; s.childMissionId = null; s.resumeChildId = null;
        s.rerunAfterGateRepair = orch.gateRepairRounds;
        s.dependsOn = [...new Set([...(s.dependsOn || []), n])];
        invalidated.push(s.n);
      }
      orch.qaRerunSteps = invalidated;
      orch.state = "running"; snapshotEvidence(detail); save(); pauseLease("gate_repair");
      event("orchestration_gate_repair_dispatched", { step: n, kind, round: orch.gateRepairRounds, error: cap(detail, 300) });
      return { ok: true, state: "running", reason: "gate_repair",
        detail: `${kind} QA gate found defects — repair step ${n} dispatched automatically (round ${orch.gateRepairRounds}/2), no manual Resume needed.`,
        done: orch.steps.filter((x) => x.status === "done").length, total: orch.steps.length, mission: store.get("missions", rootId) };
    }
    for (const s of orch.steps) {
      if (s.status !== "done") continue;
      if (!(s.gate || s.gateRepair || ["qa", "security"].includes(s.owner)
          || (s.owner === "main-office" && s.n > 1))) continue;
      s.staleQaEvidence = { summary: cap(s.summary, 500), finishedAt: s.finishedAt,
        contradictedByGate: kind, at: now() };
      s.summary = `Not accepted — ${detail}`; s.error = detail;
      if (s.gate || ["qa", "security"].includes(s.owner)) s.status = "blocked";
    }
    orch.state = "blocked"; snapshotEvidence(detail); save(); blockRoot(detail);
    event(`orchestration_${kind}_qa_blocked`, { error: cap(detail, 300) });
    return { ok: false, state: "blocked", reason: `${kind}_qa`, detail,
      done: orch.steps.filter((x) => x.status === "done").length, total: orch.steps.length, mission: store.get("missions", rootId) };
  };
  if (repairStepArtifacts(orch.steps, root.objective)) save();
  const execQa = fullQaGate(orch.steps.flatMap((s) => s.artifactBodies || []), root.objective);
  orch.executableQa = execQa;
  if (!execQa.ok) {
    const detail = `Executable QA gate blocked: ${execQa.findings.filter(f=>f.severity==="blocker").map(f=>f.detail).join("; ")}`;
    return gateRepairOrBlock("executable", detail);
  }
  // Step 3: real Chromium gate where available (CI/local/sandbox). On
  // Vercel it reports available:false and is recorded as NOT run — the
  // deterministic gates above still apply, no browser pass is claimed.
  const gateDigest = artifactDigest(orch.steps);
  const cachedBrowser = gateDigest && orch.browserGateCache?.digest === gateDigest
    ? orch.browserGateCache.result : null;
  const browserQa = cachedBrowser || await playwrightGate(orch.steps.flatMap((s) => s.artifactBodies || []))
    .catch((e) => ({ available: false, browserRun: false, ok: null, findings: [], screenshots: [],
      note: `browser gate unavailable (${cap(e?.message || e, 180)}) — real browser test NOT run, no pass claimed` }));
  orch.browserQa = { ...browserQa, screenshots: (browserQa.screenshots || []).map(({ dataUrl, ...r }) => ({ ...r, hasScreenshot: Boolean(dataUrl) })) };
  if (gateDigest && !cachedBrowser)
    orch.browserGateCache = { digest: gateDigest, result: orch.browserQa };
  orch.browserScreenshots = browserQa.screenshots || [];
  if (browserQa.available && browserQa.browserRun && !browserQa.ok) {
    const detail = `Real browser (Playwright) gate blocked: ${browserQa.findings.filter(f=>f.severity==="blocker").map(f=>f.detail).join("; ")}`;
    return gateRepairOrBlock("browser", detail);
  }
  // QA-model defect verdict: deterministic gates passing does not
  // override a QA step that named defects. Route it through the same
  // bounded gate-repair flow (code repair + QA invalidation/rerun,
  // 2 rounds) instead of retrying read-only QA on unchanged bytes or
  // claiming final approval over its verdict.
  if (orch.qaGateDefect?.detail) {
    const defect = orch.qaGateDefect; orch.qaGateDefect = null;
    return gateRepairOrBlock("qa", defect.detail);
  }
  // F4 freshness guard (legacy/resumed state): a QA/security verdict
  // recorded before the last gate repair checked pre-repair code.
  // Never claim final approval on it — rerun those steps first.
  if ((orch.gateRepairRounds || 0) > 0 && orch.lastGateRepairAt) {
    const stale = orch.steps.filter((s) => (s.gate || ["qa", "security"].includes(s.owner))
      && s.status === "done" && s.rerunAfterGateRepair !== orch.gateRepairRounds
      && (!s.finishedAt || s.finishedAt < orch.lastGateRepairAt));
    if (stale.length) {
      const repairStep = [...orch.steps].reverse().find((s) => s.gateRepair);
      for (const s of stale) {
        s.staleQaEvidence = { summary: cap(s.summary, 500), finishedAt: s.finishedAt,
          invalidatedByGateRepairRound: orch.gateRepairRounds, at: now() };
        s.status = "pending"; s.summary = null; s.error = null; s.finishedAt = null;
        s.artifacts = []; s.artifactBodies = []; s.childMissionId = null; s.resumeChildId = null;
        s.rerunAfterGateRepair = orch.gateRepairRounds;
        if (repairStep) s.dependsOn = [...new Set([...(s.dependsOn || []), repairStep.n])];
      }
      orch.qaRerunSteps = stale.map((s) => s.n);
      orch.state = "running"; save(); pauseLease("qa_rerun_after_repair");
      event("orchestration_qa_rerun_after_repair", { steps: stale.map((s) => s.n).join(","),
        round: orch.gateRepairRounds });
      return { ok: true, state: "running", reason: "qa_rerun_after_repair",
        detail: `QA/security verdict predates gate repair round ${orch.gateRepairRounds} — stale approval discarded, step(s) ${stale.map((s) => s.n).join(", ")} rerun on the repaired code before any final approval is claimed.`,
        done: orch.steps.filter((x) => x.status === "done").length, total: orch.steps.length,
        mission: store.get("missions", rootId) };
    }
  }
  // All steps done: aggregate evidence onto the root, root -> verify.
  orch.state = "done"; orch.finishedAt = now(); save();
  // Primary deliverable first; NEVER latest-name-wins. A later report
  // reusing index.html shrank a 45KB landing page to a 6KB test report.
  const allBodies = orch.steps.flatMap((s) => s.artifactBodies || []);
  const primary = selectPrimaryArtifact(allBodies);
  const artifacts = [];
  const seenBody = new Set();
  for (const a of [primary, ...allBodies].filter(Boolean)) {
    // F5: dedupe by CONTENT HASH across names (was name+length+prefix,
    // so index.html = index-step2.html = qa-report.html all shipped).
    // Report-role duplicates are kept here so registration can replace
    // the page copy with the recorded QA verdict instead of dropping
    // the report entirely.
    const key = artifactSha256(a.content || "");
    if (a.content && seenBody.has(key) && !isReportArtifactName(a.name)) continue;
    if (a.content) seenBody.add(key);
    // Same-name non-primary bodies keep their own versioned name.
    artifacts.push(a !== primary && primary && a.name === primary.name
      ? { ...a, name: a.name.replace(/(\.[^.]+)$/, `-step${a.step || "x"}$1`) } : a);
  }
  // F4: final gate evidence is bound to the exact primary bytes it
  // checked, with QA/security freshness stated — no stale approval.
  const qaSteps = orch.steps.filter((s) => s.gate || ["qa", "security"].includes(s.owner));
  orch.finalGate = { at: now(), gateRepairRounds: orch.gateRepairRounds || 0,
    primaryName: primary?.name || null,
    primarySha256: primary?.content ? artifactSha256(primary.content) : null,
    executableQaOk: Boolean(execQa.ok),
    browserQaOk: orch.browserQa?.browserRun ? Boolean(orch.browserQa.ok) : null,
    qaSteps: qaSteps.map((s) => ({ n: s.n, owner: s.owner, finishedAt: s.finishedAt,
      rerunAfterGateRepair: s.rerunAfterGateRepair || null,
      fresh: !(orch.gateRepairRounds > 0) || s.rerunAfterGateRepair === orch.gateRepairRounds
        || (s.finishedAt && orch.lastGateRepairAt && s.finishedAt >= orch.lastGateRepairAt) })) };
  save();
  const evidence = {
    status: "done", mock: orch.steps.some((s) => s.mock),
    summary: `Orchestrated ${orch.steps.length} steps across ${[...new Set(orch.steps.map((s) => s.owner))].join(", ")}: ` +
      orch.steps.map((s) => `Step ${s.n} ${s.owner}: ${cap(s.summary, 220)}`).join(" | ").slice(0, 4000),
    artifacts: artifacts.length ? artifacts : orch.steps.flatMap((s) => s.artifacts || []),
    evidence: orch.steps.map((s) => `step ${s.n} ${s.owner} done (attempts ${s.attempts}, skills: ${s.loadedSkills.join(", ") || "none"})`),
    risks: [], next: "none",
    skills_applied: [...new Set(orch.skillsLoaded)].map((id) => ({ skill: id, how: "loaded by Skill Loader for an orchestrated step" })),
    primaryArtifact: primary ? { name: primary.name, bytes: Buffer.byteLength(primary.content || ""), owner: primary.owner || null, step: primary.step || null } : null,
    orchestration: { steps: orch.steps.length, modelCalls: orch.modelCalls, repairs: orch.repairs,
      effort: orch.effort, trace: traceSummary(orch), executableQa: orch.executableQa,
      golden: scoreGoldenV2(orch, { artifacts }), browserQa: orch.browserQa, finalGate: orch.finalGate, costUsd: orch.costUsd ?? costLedgerForTask(store, root).estCostUsd, maxCostUsd: orch.budget?.maxCostUsd ?? taskCostCapUsd(env), previewPerRun: previewPerRun(orch), memory: memoryTiers(root, orch.steps) },
  };
  root = store.get("missions", rootId);
  // Register aggregate bodies under the ROOT mission + normalize
  // evidence.artifacts to strings/refs (workers path does this; skipping
  // it left {name,content} objects on the root -> UI "[object Object]",
  // no registry rows for preview/download).
  registerEvidenceArtifacts(store, root, evidence);
  // Preview-per-run with REAL registry ids (was called with no registry,
  // so every previewPath was null — a record, never a link).
  evidence.orchestration.previewPerRun = previewPerRun(orch,
    store.all("artifacts", (a) => a.missionId === rootId || orch.steps.some((x) => x.childMissionId === a.missionId)));
  // Finalize heal (preliminary chai: 5/5 steps, root stayed running,
  // DONE 0): finalization spends no model call, so claim bypasses the
  // parallel cap; a lease-owner mismatch from a merge must not silently
  // leave the root running — gates passed and orch is done, so move to
  // verify with the error recorded, never fake DONE (owner verify closes).
  if (root.status === "queued" || root.status === "blocked") {
    if (root.status === "blocked") { try { engine.transition(root, "queued", { blockedReason: null, lease: null }); } catch {} }
    root = engine.claimMission(rootId, supervisorOwner, { leaseMs: 600000, ignoreParallelCap: true }) || store.get("missions", rootId);
  }
  if (root.status === "running") {
    try { engine.completeToVerify(rootId, root.lease?.owner || supervisorOwner, evidence, root.lease?.token); }
    catch (e) {
      orch.finalizeError = cap(e?.message || e, 300); save();
      try { engine.transition(store.get("missions", rootId), "verify",
        { evidence, lease: null, finalizeError: orch.finalizeError }); }
      catch { store.update("missions", rootId, { evidence }); }
    }
  } else if (root.status !== "verify" && root.status !== "done") store.update("missions", rootId, { evidence });
  // F6: Studio work must be visible in Projects. Link/create the
  // project record for this root (idempotent) — previously only
  // client-pipeline projects existed, so Projects stayed empty.
  try { ensureStudioProject(store, store.get("missions", rootId)); } catch {}
  event("orchestration_done", { steps: orch.steps.length, modelCalls: orch.modelCalls, repairs: orch.repairs });
  return { ok: true, state: "done", done: orch.steps.length, total: orch.steps.length,
    evidence, mission: store.get("missions", rootId) };
}
