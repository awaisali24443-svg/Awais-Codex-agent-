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
import { appendMissionEvent, AUTONOMY_CAPS } from "../reliability/backend.js";
import { routeSkillsForTask, skillGuidanceBlock } from "../skill-loader/backend.js";
import { redactSecrets } from "../security/backend.js";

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
      loadedSkills: [], startedAt: null, finishedAt: null, gate: "qa" });
  }
  if (sensitive && !hasSecurity && steps.length < ORCH_CAPS.maxSteps) {
    steps.push({ n: steps.length + 1, title: "Security cross-check", owner: "security",
      detail: "Security reviews the deliverables for exposed secrets, unsafe inputs and personal-data leaks. Name every finding exactly.",
      check: "No secret or personal value exposed; findings named or explicitly none.",
      dependsOn: steps.filter((s) => s.owner !== "main-office" && s.owner !== "qa").map((s) => s.n),
      status: "pending", attempts: 0, childMissionId: null, summary: null, error: null,
      loadedSkills: [], startedAt: null, finishedAt: null, gate: "security" });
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
    for (const d of done)
      lines.push(`- Step ${d.n} ${d.owner} "${d.title}": ${cap(d.summary, 1500)}${d.artifacts?.length ? ` [artifacts: ${d.artifacts.join(", ")}]` : ""}`);
  }
  if (step.gate) lines.push("", `CROSS-CHECK GATE (${step.gate}): you are checking OTHER agents' work, not your own. Be strict: pass only with observable evidence, name every defect exactly.`);
  return lines.join("\n").slice(0, ORCH_CAPS.handoffChars);
}

// ---- supervisor run ---------------------------------------------------------
// runMission injected (workers). Resumable: call again after a kill/deadline
// and it continues from stored step state; done steps never rerun.
// Returns {ok, state, done, total, blockedStep?, reason?, detail?}.
export async function runOrchestration(engine, rootId, { runMission, env = process.env, fetchImpl, deadlineMs = 50000, nowMs = Date.now } = {}) {
  const store = engine.store;
  let root = store.get("missions", rootId);
  if (!root) { const e = new Error("mission not found"); e.statusCode = 404; throw e; }
  if (!root.plan?.steps?.length)
    return { ok: false, reason: "no_plan", detail: "Mission has no Hydrogen plan to orchestrate — plan first, nothing was run." };
  const deadline = nowMs() + Math.max(5000, deadlineMs);
  let orch = root.orchestration;
  if (!orch || orch.state === "blocked") { // fresh or owner retry after block
    orch = { state: "running", startedAt: now(), steps: buildDag(root.plan, root.objective),
      modelCalls: 0, repairs: 0, skillsLoaded: [], history: [] };
    if (root.orchestration?.state === "blocked") { // keep done steps on retry
      for (const old of root.orchestration.steps || [])
        if (old.status === "done" && orch.steps[old.n - 1]) Object.assign(orch.steps[old.n - 1], old);
      orch.modelCalls = root.orchestration.modelCalls || 0;
    }
    root = store.update("missions", rootId, { orchestration: orch });
    appendMissionEvent(store, rootId, "orchestration_started", { steps: orch.steps.length,
      owners: [...new Set(orch.steps.map((s) => s.owner))].join(",") });
  }
  if (root.status === "blocked" && orch.state === "running") {
    try { engine.transition(root, "queued", { blockedReason: null }); root = store.get("missions", rootId); } catch {}
  }
  if (root.status === "queued") { const c = engine.claimMission(rootId, "main-office:orchestrator"); if (c) root = c; }
  const save = () => { root = store.update("missions", rootId, { orchestration: orch }); };
  const event = (type, detail) => { orch.history.push({ at: now(), type, ...detail }); appendMissionEvent(store, rootId, type, detail); save(); };

  while (true) {
    const steps = orch.steps;
    if (steps.every((s) => s.status === "done")) break;
    const failed = steps.find((s) => s.status === "failed");
    if (failed) {
      orch.state = "blocked"; save();
      const reason = `Step ${failed.n} (${failed.owner}) "${failed.title}" failed after ${failed.attempts} attempt(s): ${failed.error || "unknown error"}. Fix the cause, then Run again — completed steps will not rerun.`;
      if (root.status === "running") { try { engine.blockMission(rootId, reason); } catch {} }
      else if (root.status === "queued") { try { engine.transition(store.get("missions", rootId), "blocked", { blockedReason: reason }); } catch {} }
      event("orchestration_blocked", { step: failed.n, owner: failed.owner, error: cap(failed.error, 300) });
      return { ok: false, state: "blocked", reason: "step_failed", detail: reason,
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    // Heal steps left "running" by a killed window / claim-cap wait:
    // child not actually running -> back to pending (attempt not spent).
    for (const s of steps.filter((x) => x.status === "running")) {
      const child = s.childMissionId ? store.get("missions", s.childMissionId) : null;
      const childRunning = child?.status === "running" && child.lease?.expiresAt >= nowMs();
      if (!childRunning && !engine.inFlight?.has(child?.id)) {
        s.status = "pending"; if (s.attempts > 0 && child?.status !== "blocked" && child?.status !== "failed") s.attempts--;
      }
    }
    const ready = readySteps(steps);
    if (!ready.length) { // deps stuck on a running child from a killed window
      const running = steps.filter((s) => s.status === "running");
      if (running.length) {
        orch.state = "running"; save();
        return { ok: true, state: "running", reason: "steps_in_flight",
          detail: `Step(s) ${running.map((s) => s.n).join(", ")} still running from an earlier window — Run again to resume; nothing was restarted.`,
          done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
      }
      orch.state = "blocked"; save();
      return { ok: false, state: "blocked", reason: "deadlock",
        detail: "Orchestration deadlock: no step is ready and none is running — dependency state is inconsistent, recorded for inspection.",
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    if (nowMs() > deadline - 3000) {
      orch.state = "running"; save();
      return { ok: true, state: "running", reason: "deadline_pause",
        detail: `Paused at the time budget with ${steps.filter((s) => s.status === "done").length}/${steps.length} steps done — Run again to continue from here.`,
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    if (orch.modelCalls >= ORCH_CAPS.maxModelCalls) {
      orch.state = "blocked"; save();
      const reason = `Orchestration model-call cap reached (${orch.modelCalls}/${ORCH_CAPS.maxModelCalls}) — stopped before spending more quota. Completed steps are kept.`;
      if (root.status === "running") { try { engine.blockMission(rootId, reason); } catch {} }
      event("orchestration_blocked", { error: reason });
      return { ok: false, state: "blocked", reason: "model_call_cap", detail: reason,
        done: steps.filter((s) => s.status === "done").length, total: steps.length, mission: store.get("missions", rootId) };
    }
    // One wave: ready steps in parallel, capped. Root lease counts toward
    // the studio cap, so children get maxParallel-1 slots when root runs.
    const wave = ready.slice(0, Math.max(1, ORCH_CAPS.maxParallel - 1)); // root lease is 1 slot
    if (wave.length > 1) event("orchestration_wave", { steps: wave.map((s) => s.n).join(","), owners: wave.map((s) => s.owner).join(",") });
    await Promise.all(wave.map((step) => runStep(engine, root, orch, step, { runMission, env, fetchImpl, event, save })));
    save();
    try { await store.flush?.(); } catch {}
  }

  // All steps done: aggregate evidence onto the root, root -> verify.
  orch.state = "done"; orch.finishedAt = now(); save();
  const artifacts = [...new Map(orch.steps.flatMap((s) => s.artifactBodies || [])
    .map((a) => [a.name, a])).values()]; // same filename: latest step wins
  const evidence = {
    status: "done", mock: orch.steps.some((s) => s.mock),
    summary: `Orchestrated ${orch.steps.length} steps across ${[...new Set(orch.steps.map((s) => s.owner))].join(", ")}: ` +
      orch.steps.map((s) => `Step ${s.n} ${s.owner}: ${cap(s.summary, 220)}`).join(" | ").slice(0, 4000),
    artifacts: artifacts.length ? artifacts : orch.steps.flatMap((s) => s.artifacts || []),
    evidence: orch.steps.map((s) => `step ${s.n} ${s.owner} done (attempts ${s.attempts}, skills: ${s.loadedSkills.join(", ") || "none"})`),
    risks: [], next: "none",
    skills_applied: [...new Set(orch.skillsLoaded)].map((id) => ({ skill: id, how: "loaded by Skill Loader for an orchestrated step" })),
    orchestration: { steps: orch.steps.length, modelCalls: orch.modelCalls, repairs: orch.repairs },
  };
  root = store.get("missions", rootId);
  if (root.status === "queued") root = engine.claimMission(rootId, "main-office:orchestrator") || root;
  if (root.status === "running") {
    try { engine.completeToVerify(rootId, root.lease?.owner || "main-office:orchestrator", evidence, root.lease?.token); }
    catch { store.update("missions", rootId, { evidence }); }
  } else store.update("missions", rootId, { evidence });
  event("orchestration_done", { steps: orch.steps.length, modelCalls: orch.modelCalls, repairs: orch.repairs });
  return { ok: true, state: "done", done: orch.steps.length, total: orch.steps.length,
    evidence, mission: store.get("missions", rootId) };
}

async function runStep(engine, root, orch, step, { runMission, env, fetchImpl, event, save }) {
  const store = engine.store;
  while (step.status !== "done") {
    step.attempts++; step.status = "running"; step.startedAt = now(); save();
    // Skill Loader per step: max 2 orchestration skills, logged, sanitized.
    let loaded = [];
    try { loaded = routeSkillsForTask(`${step.owner} ${step.title} ${step.detail} orchestration handoff parallel supervisor`, 2); } catch {}
    step.loadedSkills = loaded.map((s) => s.id);
    for (const id of step.loadedSkills) if (!orch.skillsLoaded.includes(id)) orch.skillsLoaded.push(id);
    const guidance = skillGuidanceBlock(loaded);
    const repairNote = step.attempts > 1
      ? `\n\nREPAIR ROUND ${step.attempts - 1}/${ORCH_CAPS.repairCap} — previous attempt failed: ${cap(step.error, 800)}\nFix exactly that; do not repeat the same failure.` : "";
    const created = engine.createMission({
      factory: step.owner, kind: "team-service",
      title: `Step ${step.n}: ${step.title}`.slice(0, 200),
      objective: `${step.title}. ${step.detail}`.slice(0, 4000),
      context: (handoffContext(root, step, orch.steps) + repairNote + (guidance ? `\n\n${guidance}` : "")).slice(0, 20000),
      parentMissionId: root.id, rootMissionId: root.id, teamDepth: 1,
      teamService: `orchestration.step-${step.n}`,
      idempotencyKey: `orch:${root.id}:step${step.n}:attempt${step.attempts}`,
    });
    const child = created.mission;
    step.childMissionId = child.id; save();
    event("orchestration_step_dispatched", { step: step.n, owner: step.owner, childMissionId: child.id,
      attempt: step.attempts, skills: step.loadedSkills.join(",") });
    // Already-finished child (crash-window heal): adopt its evidence.
    let after = store.get("missions", child.id);
    if (!["verify", "done"].includes(after.status)) {
      const claimed = engine.claimMission(child.id, `main-office:orch-${step.n}`);
      if (!claimed) {
        step.status = "running"; step.error = "child mission could not be claimed (parallel cap or lease held) — resume with Run";
        event("orchestration_step_waiting", { step: step.n, owner: step.owner, error: step.error });
        save(); return;
      }
      orch.modelCalls++; save();
      let r;
      try { r = await runMission(engine, claimed, { workerId: `main-office:orch-${step.n}`, env, fetchImpl }); }
      catch (e) { r = { ok: false, reason: "runner_crashed", detail: redactSecrets(e?.message || e) }; }
      after = store.get("missions", child.id);
      if (after.status === "running") { // sandbox still working: resume later
        step.status = "running"; step.error = null;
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
      event("orchestration_step_done", { step: step.n, owner: step.owner, attempts: step.attempts });
      save(); return;
    }
    // Failed/blocked: capped repair with the exact defect, else visible fail.
    step.error = cap(step.error || after.blockedReason || `child mission ${after.status}`, 800);
    if (step.attempts > ORCH_CAPS.repairCap) {
      step.status = "failed"; step.finishedAt = now();
      event("orchestration_step_failed", { step: step.n, owner: step.owner, attempts: step.attempts, error: cap(step.error, 300) });
      save(); return;
    }
    orch.repairs++;
    event("orchestration_step_repair", { step: step.n, owner: step.owner, attempt: step.attempts, error: cap(step.error, 300) });
    save();
  }
}

// Evidence timeline for UI/report: steps + events, no lease/secrets.
export function orchestrationView(root) {
  const o = root?.orchestration;
  if (!o) return null;
  return { state: o.state, modelCalls: o.modelCalls, repairs: o.repairs,
    skillsLoaded: o.skillsLoaded || [],
    steps: (o.steps || []).map(({ artifactBodies, ...s }) => s),
    history: o.history || [] };
}
