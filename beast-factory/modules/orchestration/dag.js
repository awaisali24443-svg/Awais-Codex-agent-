// Split mechanically from backend.js/gaps.js (modularization M6, zero behavior change).
// Effort scaling and plan -> DAG construction.

import { cap, ORCH_CAPS } from "./shared.js";
import { requiresApproval } from "./contracts.js";
import { fileGlobsFor } from "./leases.js";
import { isSimpleOnePageBuild } from "../planner/fast-path.js";

// ---- P1 effort scaling ------------------------------------------------------
export function classifyEffort(objective = "", plan = null) {
  const text = `${objective} ${(plan?.steps || []).map((s) => s.title).join(" ")}`;
  const steps = plan?.steps?.length || 0;
  const complex = /\b(saas|payment|auth|login|database|multi|dashboard|ecommerce|billing|security)\b/i.test(text) || steps >= 7;
  const trivial = steps <= 2 && !/\b(build|app|website|system)\b/i.test(text);
  // Fast path: one-page build = build + QA, but the legit path also
  // includes up to 2 final-gate repair rounds (repair + QA rerun each)
  // and step/provider retries. The old flat 8 was exhausted mid-repair
  // on fresh chai/bakery tasks (8/8 blocked, manual Resume required),
  // so size for the whole bounded path: 2 + 2*2 + retries/provider
  // fallback headroom = 12, still below the standard tier.
  if (!complex && isSimpleOnePageBuild(objective))
    return { tier: "simple-one-page", maxParallel: 2, maxModelCalls: 12, qa: true };
  return trivial ? { tier: "trivial", maxParallel: 1, maxModelCalls: 6, qa: false }
    : complex ? { tier: "complex", maxParallel: 3, maxModelCalls: 25, qa: true, security: true }
    : { tier: "standard", maxParallel: 2, maxModelCalls: 15, qa: true };
}

const PARALLEL_OWNERS = new Set(["research", "design", "study", "architect"]);

// ---- cycle detection -------------------------------------------------------
// A dependency cycle deadlocks the supervisor: every step in the cycle
// waits on another, readySteps yields none of them, and nothing runs.
// buildDag rewires dependencies (brief wave, gates, report), so it must
// prove the result acyclic instead of trusting each rewiring rule.
// Returns the cycle as step numbers with the entry repeated ([1, 2, 1]
// means step 1 depends on 2 and 2 depends back on 1), or null.
export function findDagCycle(steps) {
  const byN = new Map();
  for (const s of Array.isArray(steps) ? steps : [])
    if (s && Number.isInteger(s.n) && !byN.has(s.n)) byN.set(s.n, s);
  const state = new Map(); // n -> "visiting" | "done"
  const stack = [];
  const visit = (n) => {
    state.set(n, "visiting"); stack.push(n);
    for (const d of byN.get(n).dependsOn || []) {
      if (!byN.has(d)) continue; // dangling dep: not a cycle
      if (state.get(d) === "visiting")
        return [...stack.slice(stack.indexOf(d)), d];
      if (!state.has(d)) { const hit = visit(d); if (hit) return hit; }
    }
    stack.pop(); state.set(n, "done");
    return null;
  };
  for (const n of byN.keys()) if (!state.has(n)) {
    const hit = visit(n); if (hit) return hit;
  }
  return null;
}

// Throws a clear, named error instead of handing the supervisor a DAG
// that can only deadlock. err.code === "dag_cycle", err.cycle = [n, …, n].
export function assertAcyclicDag(steps) {
  const cycle = findDagCycle(steps);
  if (!cycle) return steps;
  const byN = new Map((steps || []).map((s) => [s.n, s]));
  const label = (n) => { const s = byN.get(n);
    return s ? `step ${n} (${s.owner} "${cap(s.title, 60)}")` : `step ${n}`; };
  const err = new Error(
    `orchestration DAG cycle detected: ${cycle.map(label).join(" depends on ")}`
    + " — a dependency cycle can never become ready and would deadlock the run; "
    + "fix the plan step order/dependsOn so dependencies only point to earlier steps");
  err.code = "dag_cycle"; err.cycle = cycle;
  throw err;
}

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
      // Earlier steps only, integers only: a forward/self dep can cycle,
      // and a fractional dep (1.5) names no step, so readySteps would
      // wait on it forever.
      ? [...new Set(s.dependsOn.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d < i + 1))]
      : null,
    status: "pending", attempts: 0, childMissionId: null, summary: null,
    error: null, loadedSkills: [], startedAt: null, finishedAt: null,
  }));
  const explicitDeps = new Set(steps.filter((x) => x.dependsOn).map((x) => x.n));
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
  // Speed: independent brief-only steps (research/design/architect/
  // study) BEFORE the first writer consume the brief, not each other —
  // rewire them to the scope step so they form one parallel wave
  // instead of queueing behind main-office/code predecessors. Design
  // polish AFTER a writer keeps its dependency (it edits the artifact).
  const firstWriter = steps.findIndex((x) => ["code", "deploy", "video"].includes(x.owner));
  const scope = steps.find((x) => x.owner === "main-office");
  steps.forEach((st, i) => {
    if (firstWriter >= 0 && i >= firstWriter) return;
    if (!PARALLEL_OWNERS.has(st.owner) || explicitDeps.has(st.n)) return;
    if (/\b(verify|check|fix|polish|report)\b/i.test(st.title)) return;
    // Only rewire onto an EARLIER scope step. The scope/report step is
    // itself rewired below to depend on every prior specialist, so a
    // brief step before it pointing forward at it closes a cycle
    // (research -> scope -> research) and neither ever becomes ready.
    // With no earlier scope the step keeps its sequential deps, which
    // already point backwards only.
    if (scope && scope.n < st.n) st.dependsOn = [scope.n];
    else if (!scope) st.dependsOn = [];
  });
  const isGate = (x) => ["qa", "security"].includes(x.owner);
  steps.forEach((st, i) => {
    // Explicit planner dependsOn wins over every rewiring below;
    // overwriting it silently dropped dependencies the planner asked for.
    if (explicitDeps.has(st.n)) return;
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
  // Progress guarantee: never hand the supervisor a cyclic DAG. The
  // rewiring rules above only point dependencies backwards, so this
  // throws only if a future rule (or a malformed plan shape) breaks
  // that invariant — with the cycle named, not a silent deadlock.
  return assertAcyclicDag(steps);
}
// Model-call budget for a fresh orchestration, sized from the actual
// DAG instead of a flat tier number: every model-owned step once, plus
// the two bounded final-gate repair rounds (code repair + QA rerun
// each = 4), plus 2 step-repair/provider-fallback retries. A flat cap
// below that sum blocks a fresh task mid-repair and forces a manual
// Resume to extend it — the budget must cover the legit bounded path
// up front, and only runaway work past it blocks.
export function modelCallBudgetFor(effort, steps = []) {
  const modelSteps = (steps || []).filter((s) => s.owner !== "main-office").length;
  const legitPath = modelSteps + 4 + 2;
  return Math.min(ORCH_CAPS.maxModelCalls,
    Math.max(effort?.maxModelCalls || 0, legitPath));
}

// Readiness by step NUMBER, never by array index: merged/resumed step
// lists can be non-contiguous or reordered (gate-repair appends, merge
// union by n), and steps[d - 1] then points at the wrong step — a done
// dependency reads as pending forever and the run deadlocks with no
// step ready and none running.
export const readySteps = (steps) => {
  const byN = new Map((steps || []).map((s) => [s.n, s]));
  return (steps || []).filter((s) =>
    s.status === "pending" && (s.dependsOn || []).every((d) => byN.get(d)?.status === "done"));
};
