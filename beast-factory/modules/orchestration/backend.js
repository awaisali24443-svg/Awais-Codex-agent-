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
import { appendMissionEvent, AUTONOMY_CAPS, taskCostCapUsd, costLedgerForTask } from "../reliability/backend.js";
import { routeSkillsForTask, skillGuidanceBlock } from "../skill-loader/backend.js";
import { redactSecrets } from "../security/backend.js";
import { registerEvidenceArtifacts } from "../evidence/backend.js";
import { classifyEffort, dispatchPacket, validateDispatch, validateReturnPacket,
  preStepHook, requiresApproval, fileGlobsFor, selectWave, integrationOwner,
  executableChecks, budgetCheck, extendBudgetOnResume, orchElapsedMs, recordProgress, makeCheckpoint,
  rollbackToCheckpoint, recordSpan, traceSummary, memoryTiers,
  adversarialVerifierBrief, scoreGolden, selectWaveSingleWriter, acquireLease, releaseLeases, loopDetector, contextWSCI, mastLabel, routeStep } from "./gaps.js";
import { fullQaGate, previewPerRun, scoreGoldenV2, approvalView } from "./better.js";
import { playwrightGate } from "./browser-gate.js";
import { isLeaseLive, recoveryEligible, PROVIDER_RETRY_CAP } from "../missions/backend.js";
export { fullQaGate, previewPerRun, scoreGoldenV2, approvalView, previewAssert, executionGate, renderedDomGate, interactionGate, GOLDEN_EVALS_V2 } from "./better.js";
export { playwrightGate, BROWSER_VIEWPORTS } from "./browser-gate.js";
export { classifyEffort, dispatchPacket, validateDispatch, validateReturnPacket,
  preStepHook, requiresApproval, selectWave, executableChecks, budgetCheck, extendBudgetOnResume, orchElapsedMs,
  rollbackToCheckpoint, traceSummary, memoryTiers, scoreGolden } from "./gaps.js";

export const ORCH_CAPS = Object.freeze({
  maxParallel: Math.min(3, AUTONOMY_CAPS.maxParallel), // waves, incl. root lease
  maxSteps: 12,
  repairCap: 2,          // repair rounds per step, then visible block
  maxModelCalls: 25,     // whole orchestration, children+repairs combined
  handoffChars: 12000,
});
const PARALLEL_OWNERS = new Set(["research", "design", "study", "architect"]);
const cap = (v, n) => String(v ?? "").trim().slice(0, n);
const now = () => new Date().toISOString();

// ---- plan -> DAG -----------------------------------------------------------
// Dependencies: explicit step.dependsOn (1-based step numbers from the
// planner) wins. Otherwise sequential, EXCEPT consecutive independent
// research/design/study/architect steps with different owners, which form
// a parallel wave (they consume the brief, not each other's output).
// A QA cross-check step is appended when the plan has none (another agent
// must check the lead's work), Security too for sensitive objectives.
export function buildDag(plan, objective = "") {
  const raw = (Array.isArray(plan?.steps) ? plan.steps : []).slice(0, ORCH_CAPS.maxSteps);
  const steps = raw.map((s, i) => ({
    n: i + 1, title: cap(s.title, 160) || `Step ${i + 1}`, owner: s.owner || "main-office",
    detail: cap(s.detail, 1200), check: cap(s.check, 500),
    dependsOn: Array.isArray(s.dependsOn)
      ? [...new Set(s.dependsOn.map(Number).filter((d) => d >= 1 && d < i + 1))]
      : null,
    status: "pending", attempts: 0, childMissionId: null, summary: null,
    error: null, loadedSkills: [], startedAt: null, finishedAt: null,
  }));
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].dependsOn) continue;
    if (i === 0) { steps[i].dependsOn = []; continue; }
    const prev = steps[i - 1], cur = steps[i];
    const parallel = PARALLEL_OWNERS.has(cur.owner) && PARALLEL_OWNERS.has(prev.owner)
      && cur.owner !== prev.owner
      && !/\b(build|implement|code|verify|check|report|deploy|fix)\b/i.test(`${cur.title} ${prev.title}`);
    cur.dependsOn = parallel ? [...prev.dependsOn] : [prev.n];
  }
  // Speed: QA and Security are read-only gates over the SAME build —
  // they must not queue behind each other (planner lists them
  // sequentially, which added a whole model call of wall time).
  // Rewire each gate to depend on the last build/writer step before it,
  // and a final Main Office report to depend on every specialist step.
  const isGate = (x) => ["qa", "security"].includes(x.owner);
  steps.forEach((st, i) => {
    if (isGate(st)) {
      const build = [...steps.slice(0, i)].reverse().find((x) => !isGate(x) && x.owner !== "main-office");
      if (build) st.dependsOn = [build.n];
    }
    if (st.owner === "main-office" && i > 0)
      st.dependsOn = steps.slice(0, i).filter((x) => x.owner !== "main-office").map((x) => x.n);
  });
  for (const st of steps) { st.fileGlobs = fileGlobsFor(st); st.requiresApproval = requiresApproval(st); st.approved = false; }
  const sensitive = /\b(password|payment|bank|login|auth|secret|personal data|cnic|nic)\b/i.test(String(objective));
  const hasQa = steps.some((s) => s.owner === "qa");
  const hasSecurity = steps.some((s) => s.owner === "security");
  const lead = steps.find((s) => s.owner !== "main-office")?.owner;
  if (!hasQa && lead && lead !== "qa" && steps.length < ORCH_CAPS.maxSteps) {
    steps.push({ n: steps.length + 1, title: "Independent QA cross-check", owner: "qa",
      detail: "QA checks the other agents' deliverables against the plan checks: run/observe what was built, name every defect exactly. Pass only with observable evidence.",
      check: "Every plan check passes with evidence, or defects are named for repair.",
      dependsOn: steps.filter((s) => s.owner !== "main-office").map((s) => s.n),
      status: "pending", attempts: 0, childMissionId: null, summary: null, error: null,
      loadedSkills: [], startedAt: null, finishedAt: null, gate: "qa",
      fileGlobs: [], requiresApproval: false, approved: false });
  }
  if (sensitive && !hasSecurity && steps.length < ORCH_CAPS.maxSteps) {
    steps.push({ n: steps.length + 1, title: "Security cross-check", owner: "security",
      detail: "Security reviews the deliverables for exposed secrets, unsafe inputs and personal-data leaks. Name every finding exactly.",
      check: "No secret or personal value exposed; findings named or explicitly none.",
      dependsOn: steps.filter((s) => s.owner !== "main-office" && s.owner !== "qa").map((s) => s.n),
      status: "pending", attempts: 0, childMissionId: null, summary: null, error: null,
      loadedSkills: [], startedAt: null, finishedAt: null, gate: "security",
      fileGlobs: [], requiresApproval: false, approved: false });
  }
  return steps;
}
export const readySteps = (steps) => steps.filter((s) =>
  s.status === "pending" && s.dependsOn.every((d) => steps[d - 1]?.status === "done"));

// ---- handoff context --------------------------------------------------------
// What the next agent receives: goal, its step, and the evidence summaries
// + artifact names of every completed dependency (handoff pattern). Capped.
export function handoffContext(root, step, steps) {
  const done = steps.filter((s) => s.status === "done" && step.dependsOn.includes(s.n));
  const lines = [
    `ORCHESTRATED TASK (Main Office supervisor): ${cap(root.objective, 1000)}`,
    `YOUR STEP ${step.n}/${steps.length} (${step.owner}): ${step.title}`,
    `DETAIL: ${step.detail}`,
    `CHECK THAT PROVES IT DONE: ${step.check}`,
    "Do ONLY your step, completely. Other agents do the other steps; Main Office joins the results.",
  ];
  if (done.length) {
    lines.push("", "HANDOFF FROM PREVIOUS AGENTS (their evidence — build on it, do not redo it):");
    let bodyBudget = 8000;
    for (const d of done) {
      lines.push(`- Step ${d.n} ${d.owner} "${d.title}": ${cap(d.summary, 1500)}${d.artifacts?.length ? ` [artifacts: ${d.artifacts.join(", ")}]` : ""}`);
      for (const b of d.artifactBodies || []) {
        if (bodyBudget <= 0) break;
        const body = String(b.content || "").slice(0, bodyBudget); bodyBudget -= body.length;
        lines.push(`--- artifact ${b.name} from step ${d.n}${body.length < String(b.content || "").length ? " (truncated)" : ""} ---\n${body}`);
      }
    }
  }
  if (step.gate) lines.push("", adversarialVerifierBrief(step, steps), `CROSS-CHECK GATE (${step.gate}): you are checking OTHER agents' work, not your own. Be strict: pass only with observable evidence, name every defect exactly.`);
  return lines.join("\n").slice(0, ORCH_CAPS.handoffChars);
}

export function selectPrimaryArtifact(bodies = []) {
  const html = bodies.filter((a) => a?.content && (/\.html?$/i.test(a.name || "") || /<html[\s>]/i.test(String(a.content).slice(0,2000))));
  const pool = html.length ? html : bodies.filter((a) => a?.content);
  if (!pool.length) return null;
  const score = (a) => (["code","design"].includes(a.owner) ? 3 : a.gate || ["qa","security"].includes(a.owner) ? 0 : 1);
  return [...pool].sort((x,y) => score(y)-score(x) || (y.step||0)-(x.step||0) || String(y.content).length-String(x.content).length)[0]; // latest writer (Design/repair) beats larger older Code draft
}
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
  }, 20000);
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
async function runOrchestrationInner(engine, rootId, { runMission, env = process.env, fetchImpl, deadlineMs = 52000, nowMs = Date.now, supervisorOwner = "main-office:orchestrator" } = {}) {
  const store = engine.store;
  let root = store.get("missions", rootId);
  if (!root) { const e = new Error("mission not found"); e.statusCode = 404; throw e; }
  if (!root.plan?.steps?.length)
    return { ok: false, reason: "no_plan", detail: "Mission has no Hydrogen plan to orchestrate — plan first, nothing was run." };
  const deadline = nowMs() + Math.max(5000, deadlineMs);
  let orch = root.orchestration;
  if (!orch || orch.state === "blocked") { // fresh or owner retry after block
    const effort = classifyEffort(root.objective, root.plan);
    orch = { state: "running", startedAt: root.orchestration?.startedAt || now(), startedAtMs: root.orchestration?.startedAtMs || nowMs(), steps: buildDag(root.plan, root.objective),
      modelCalls: 0, repairs: 0, skillsLoaded: [], history: [], effort,
      budget: { maxModelCalls: Math.min(ORCH_CAPS.maxModelCalls, effort.maxModelCalls), maxWallMs: 20*60*1000, maxRepairs: 12, maxCostUsd: taskCostCapUsd(env) },
      spans: [], checkpoints: [], progressLog: [], integrationOwner: null };
    orch.integrationOwner = integrationOwner(orch.steps);
    if (root.orchestration?.state === "blocked") { // keep done steps on retry
      for (const old of root.orchestration.steps || [])
        if (old.status === "done" && orch.steps[old.n - 1]) Object.assign(orch.steps[old.n - 1], old);
      // Resume EXTENDS the exhausted budget (was: startedAtMs preserved,
      // 30min wall from original start -> instant re-block loop at 2/5).
      orch.modelCalls = root.orchestration.modelCalls || 0;
      orch.repairs = root.orchestration.repairs || 0;
      orch.budget = { ...(root.orchestration.budget || orch.budget) };
      orch.activeMs = root.orchestration.activeMs;
      orch.budgetExt = root.orchestration.budgetExt;
      orch.resumeCount = root.orchestration.resumeCount || 0;
      orch.startedAtMs = root.orchestration.startedAtMs || orch.startedAtMs;
      const ext = extendBudgetOnResume(orch, { nowMs, reason: "blocked_resume" });
      orch.budgetExtension = ext.ok ? ext : null;
      if (!ext.ok) orch.noProgressBlock = ext.detail;
    }
    root = store.update("missions", rootId, { orchestration: orch });
    appendMissionEvent(store, rootId, "orchestration_started", { steps: orch.steps.length,
      owners: [...new Set(orch.steps.map((s) => s.owner))].join(",") });
  }
  if (root.status === "blocked" && orch.state === "running") {
    try { engine.transition(root, "queued", { blockedReason: null }); root = store.get("missions", rootId); } catch {}
  }
  if (root.status === "queued") { const c = engine.claimMission(rootId, supervisorOwner, { leaseMs: 600000, ignoreParallelCap: true }); if (c) root = c; } // supervisor coordination spends no model call; stale roots must not starve it
  else if (root.status === "running") {
    if (root.lease?.owner === supervisorOwner) {
      try { root = engine.heartbeat(rootId, supervisorOwner, 600000, root.lease?.token) || root; } catch {}
    } else if (!root.lease || !(root.lease.expiresAt >= nowMs())) {
      const c = engine.claimMission(rootId, supervisorOwner, { leaseMs: 600000 }); if (c) root = c;
    } else if (String(root.lease?.owner || "").startsWith("main-office:orchestrator")) {
      // Another supervisor window holds a live lease: do not dispatch a
      // second wave / overwrite step state (fixed owner string let two
      // instances heartbeat each other). Shortened pause leases expire
      // in ~5s, so the next auto-resume window takes over cleanly.
      return { ok: true, state: "running", reason: "already_running",
        detail: "Another supervisor window holds the root lease — this window dispatched nothing and spent no quota.",
        done: orch.steps.filter((x) => x.status === "done").length, total: orch.steps.length, mission: root };
    }
    try { await store.flush?.(); } catch {}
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
        root = store.update("missions", rootId, { lease: { ...m.lease, heartbeatAt: t, expiresAt: t - 1 }, // already expired: next window claims immediately
          orchestration: { ...orch, nextResumeAt: new Date(t + Math.max(0, delayMs)).toISOString(), nextResumeReason: reason } });
        orch.nextResumeAt = root.orchestration.nextResumeAt; orch.nextResumeReason = reason;
      }
    } catch {}
  };
    if (store.degraded) {
      const delayMs = Math.max(5000, Math.min(300000, (store.nextProbeAt || Date.now() + 15000) - Date.now()));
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
  if (orch.noProgressBlock) {
    orch.state = "blocked"; save(); blockRoot(orch.noProgressBlock);
    return { ok: false, state: "blocked", reason: "no_progress_budget", detail: orch.noProgressBlock,
      done: orch.steps.filter((s) => s.status === "done").length, total: orch.steps.length, mission: store.get("missions", rootId) };
  }
  // Running team resumed in a new window with budget already spent
  // (long Code sandbox / idle gap): extend once, recorded, never loop.
  if (orch.state === "running" && !budgetCheck(orch, { nowMs }).ok) {
    const ext = extendBudgetOnResume(orch, { nowMs, reason: "window_resume" });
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
    const ready = readySteps(steps);
    if (!ready.length) { // deps stuck on a running child from a killed window
      const running = steps.filter((s) => s.status === "running");
      if (running.length) {
        orch.state = "running"; save(); pauseLease("steps_in_flight");
        return { ok: true, state: "running", reason: "steps_in_flight",
          detail: `Step(s) ${running.map((s) => s.n).join(", ")} still running from an earlier window — Run again to resume; nothing was restarted.`,
          done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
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
    if (!budget.ok) {
      // Budget exhausted is a visible block, not an endless "running"
      // pause (effort model-call cap was previously ignored entirely).
      orch.state = "blocked"; save(); blockRoot(budget.detail);
      event("orchestration_blocked", { error: budget.detail });
      return { ok: false, state: "blocked", reason: budget.reason, detail: budget.detail,
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    const needApproval = ready.find((s) => s.requiresApproval && !s.approved);
    if (needApproval && ready.every((s) => s.requiresApproval && !s.approved)) {
      orch.state = "awaiting_approval"; save(); pauseLease("awaiting_approval");
      event("orchestration_awaiting_approval", { step: needApproval.n, owner: needApproval.owner });
      return { ok: false, state: "awaiting_approval", reason: "approval_required",
        detail: `Step ${needApproval.n} (${needApproval.owner}) "${needApproval.title}" needs owner approval before it runs — approve it, then Run again. Nothing was executed.`,
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    if (orch.modelCalls >= (orch.budget?.maxModelCalls || ORCH_CAPS.maxModelCalls)) {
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
      const delayMs = waiting.delayMs ?? (waitReason === "provider_wait" ? 60000 : waitReason === "storage_wait" ? Math.max(5000, Math.min(300000, (store.nextProbeAt || Date.now() + 15000) - Date.now())) : 15000);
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
      orch.steps.push({ n, title: `Fix ${kind} gate defects`, owner: "code",
        detail: `The final ${kind} QA gate blocked the deliverable. Fix exactly these defects in the primary page and return the complete corrected index.html: ${detail}`,
        check: "Corrected page passes the final QA gate: content sections visibly populated AND controls work when clicked/typed/submitted (add-to-total, modal, search filter, calculator total, form success).",
        dependsOn: lastWriter ? [lastWriter.n] : [], status: "pending", attempts: 0,
        childMissionId: null, summary: null, error: null, loadedSkills: [],
        startedAt: null, finishedAt: null, gateRepair: kind, fileGlobs: ["index.html", "app/**", "src/**"],
        requiresApproval: false, approved: false });
      orch.state = "running"; save(); pauseLease("gate_repair");
      event("orchestration_gate_repair_dispatched", { step: n, kind, round: orch.gateRepairRounds, error: cap(detail, 300) });
      return { ok: true, state: "running", reason: "gate_repair",
        detail: `${kind} QA gate found defects — repair step ${n} dispatched automatically (round ${orch.gateRepairRounds}/2), no manual Resume needed.`,
        done: orch.steps.filter((x) => x.status === "done").length, total: orch.steps.length, mission: store.get("missions", rootId) };
    }
    orch.state = "blocked"; save(); blockRoot(detail);
    event(`orchestration_${kind}_qa_blocked`, { error: cap(detail, 300) });
    return { ok: false, state: "blocked", reason: `${kind}_qa`, detail,
      done: orch.steps.filter((x) => x.status === "done").length, total: orch.steps.length, mission: store.get("missions", rootId) };
  };
  const execQa = fullQaGate(orch.steps.flatMap((s) => s.artifactBodies || []), root.objective);
  orch.executableQa = execQa;
  if (!execQa.ok) {
    const detail = `Executable QA gate blocked: ${execQa.findings.filter(f=>f.severity==="blocker").map(f=>f.detail).join("; ")}`;
    return gateRepairOrBlock("executable", detail);
  }
  // Step 3: real Chromium gate where available (CI/local/sandbox). On
  // Vercel it reports available:false and is recorded as NOT run — the
  // deterministic gates above still apply, no browser pass is claimed.
  const browserQa = await playwrightGate(orch.steps.flatMap((s) => s.artifactBodies || []))
    .catch((e) => ({ available: false, browserRun: false, ok: null, findings: [], screenshots: [],
      note: `browser gate unavailable (${cap(e?.message || e, 180)}) — real browser test NOT run, no pass claimed` }));
  orch.browserQa = { ...browserQa, screenshots: (browserQa.screenshots || []).map(({ dataUrl, ...r }) => ({ ...r, hasScreenshot: Boolean(dataUrl) })) };
  orch.browserScreenshots = browserQa.screenshots || [];
  if (browserQa.available && browserQa.browserRun && !browserQa.ok) {
    const detail = `Real browser (Playwright) gate blocked: ${browserQa.findings.filter(f=>f.severity==="blocker").map(f=>f.detail).join("; ")}`;
    return gateRepairOrBlock("browser", detail);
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
    const key = `${a.name}:${a.content?.length}:${String(a.content).slice(0,64)}`;
    if (seenBody.has(key)) continue; seenBody.add(key);
    // Same-name non-primary bodies keep their own versioned name.
    artifacts.push(a !== primary && primary && a.name === primary.name
      ? { ...a, name: a.name.replace(/(\.[^.]+)$/, `-step${a.step || "x"}$1`) } : a);
  }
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
      golden: scoreGoldenV2(orch, { artifacts }), browserQa: orch.browserQa, costUsd: orch.costUsd ?? costLedgerForTask(store, root).estCostUsd, maxCostUsd: orch.budget?.maxCostUsd ?? taskCostCapUsd(env), previewPerRun: previewPerRun(orch), memory: memoryTiers(root, orch.steps) },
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
  event("orchestration_done", { steps: orch.steps.length, modelCalls: orch.modelCalls, repairs: orch.repairs });
  return { ok: true, state: "done", done: orch.steps.length, total: orch.steps.length,
    evidence, mission: store.get("missions", rootId) };
}

async function runStep(engine, root, orch, step, { runMission, env, fetchImpl, event, save, deadline = Date.now() + 52000, nowMs = Date.now }) {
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
    if (!lease.ok) { step.status = "pending"; step.error = lease.reason; save(); return; }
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
    if (child && ["blocked", "failed"].includes(child.status) && recoveryEligible(child, { now: nowMs() })) {
      try { child = engine.requeueMission(child.id, { now: nowMs() }); } catch {}
    }
    if (!child) {
      const created = engine.createMission({
        factory: step.owner, kind: "team-service",
        title: `Step ${step.n}: ${step.title}`.slice(0, 200),
        objective: `${step.title}. ${step.detail}`.slice(0, 4000),
        context: (handoffContext(root, step, orch.steps) + repairNote + (guidance ? `\n\n${guidance}` : "")).slice(0, 20000),
        parentMissionId: root.id, rootMissionId: root.id, teamDepth: 1,
        teamService: `orchestration.step-${step.n}`,
        idempotencyKey: `orch:${root.id}:step${step.n}:attempt${step.attempts}:provider${step.providerAttempts || 0}`,
      });
      child = created.mission;
    }
    step.childMissionId = child.id; step.resumeChildId = null; save();
    event(reusingChild ? "orchestration_step_resumed_child" : "orchestration_step_dispatched",
      { step: step.n, owner: step.owner, childMissionId: child.id,
        attempt: step.attempts, skills: step.loadedSkills.join(",") });
    // Already-finished child (crash-window heal): adopt its evidence.
    let after = store.get("missions", child.id);
    if (!["verify", "done"].includes(after.status)) {
      if (store.degraded) {
        step.status = "pending"; step.resumeChildId = child.id;
        if (!reusingChild) step.attempts = Math.max(0, step.attempts - 1);
        step.error = "Postgres temporarily unavailable — child not claimed and no quota spent; server supervisor retries after storage probe";
        event("orchestration_step_waiting", { step: step.n, owner: step.owner, error: step.error });
        save(); return { waiting: true, reason: "storage_wait", detail: step.error };
      }
      const claimed = engine.claimMission(child.id, `main-office:orch-${step.n}`, step.gateRepair ? { ignoreParallelCap: true } : {}); // gate-fix child is the fresh root's only remaining work: old leases/cap must not starve it (dental/kiryana 20m freeze)
      if (!claimed) {
        step.status = "pending"; step.resumeChildId = child.id;
        if (!reusingChild) step.attempts = Math.max(0, step.attempts - 1); // attempt not spent
        step.error = "child mission could not be claimed yet (parallel cap or lease held) — server supervisor retries shortly";
        event("orchestration_step_waiting", { step: step.n, owner: step.owner, error: step.error });
        save(); return { waiting: true, reason: "claim_wait" };
      }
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
        name: (step.gate || ["qa","security"].includes(step.owner)) && /^index\.html?$/i.test(a.name)
          ? `${step.owner}-report.html` : a.name }));
      step.artifacts = step.artifactBodies.length ? step.artifactBodies.map((a) => a.name) : step.artifacts;
      // QA false-verify guard: a gate that reports failure/defects is NOT
      // done just because its evidence status says done.
      const verdictText = `${after.evidence.summary || ""} ${(after.evidence.evidence || []).join(" ")}`;
      const gateFailed = (step.gate || ["qa","security"].includes(step.owner))
        && /\b(fail(ed|ure)?|blocked|blocker|defects? found|does not (pass|meet)|not (ready|verified))\b/i.test(verdictText)
        && !/\b(no|zero|0)\s+(defects?|blockers?|failures?)\b/i.test(verdictText);
      if (gateFailed) {
        step.status = "pending"; step.error = cap(`QA gate reported failure: ${after.evidence.summary}`, 800);
        if (step.attempts > ORCH_CAPS.repairCap) { step.status = "failed"; step.finishedAt = now(); }
        else orch.repairs++;
        releaseLeases(orch, step); save();
        if (step.status === "failed") return;
        continue;
      }
      const ret = validateReturnPacket(after.evidence);
      if (!ret.ok) step.summary += ` [return-contract warnings: ${ret.errors.join(", ")}]`;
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
      const delayMs = Number.isFinite(retryAt) ? Math.min(90000, Math.max(5000, retryAt - nowMs()))
        : [5000, 15000, 45000, 90000][Math.min(step.providerAttempts - 1, 3)]; // 503 rotation must land inside the 20m task window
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
  }
}

export function approveOrchestrationStep(engine, rootId, stepN, decision = "approve") {
  const store = engine.store; const root = store.get("missions", rootId);
  const orch = root?.orchestration; const step = orch?.steps?.find((s) => s.n === Number(stepN));
  if (!step) return { ok: false, detail: "orchestration step not found" };
  if (step.status === "done" || step.status === "failed")
    return { ok: false, detail: `step ${step.n} is already ${step.status} — approval cannot change a finished step` };
  if (decision === "approve" && !step.requiresApproval)
    return { ok: false, detail: `step ${step.n} does not require approval` };
  if (decision === "reject") { step.status = "failed"; step.error = "rejected by owner at approval interrupt"; orch.state = "blocked"; }
  else { step.approved = true; orch.state = "running"; }
  store.update("missions", rootId, { orchestration: orch });
  appendMissionEvent(store, rootId, "orchestration_approval", { step: step.n, decision });
  return { ok: true, state: orch.state, step: step.n, decision };
}
export function rollbackOrchestration(engine, rootId, afterStep) {
  const store = engine.store; const root = store.get("missions", rootId);
  if (!root?.orchestration) return { ok: false, detail: "no orchestration to roll back" };
  const r = rollbackToCheckpoint(root.orchestration, Number(afterStep));
  store.update("missions", rootId, { orchestration: root.orchestration });
  appendMissionEvent(store, rootId, "orchestration_rollback", { afterStep: Number(afterStep) });
  return r;
}
// Evidence timeline for UI/report: steps + events, no lease/secrets.
export function orchestrationView(root, store = null) {
  const o = root?.orchestration;
  if (!o) return null;
  return { state: o.state, modelCalls: o.modelCalls, repairs: o.repairs, effort: o.effort || null,
    budget: o.budget || null, resumeCount: o.resumeCount || 0, activeMs: o.activeMs || 0, budgetExt: o.budgetExt || null, trace: traceSummary(o), checkpoints: o.checkpoints || [],
    executableQa: o.executableQa || null, integrationOwner: o.integrationOwner || null,
    skillsLoaded: o.skillsLoaded || [], approvalsNeeded: approvalView(o), previewPerRun: previewPerRun(o, store ? store.all("artifacts", (a) => a.missionId === root.id || (o.steps||[]).some((x) => x.childMissionId === a.missionId)) : []),
    steps: (o.steps || []).map(({ artifactBodies, ...s }) => s),
    history: o.history || [] };
}
