// Pipeline mission planning + worker-blocker classification (split from backend.js; backend.js re-exports).
import { createHash } from "node:crypto";
import { isWorkerBlocked, workerRepairEligible, WORKER_REPAIR_CAP } from "../missions/backend.js";
import { buildGateState, formatGateState } from "../evidence/backend.js";
import { STAGES, isPipelineMission, setStage } from "./projects.js";
// Deterministic mission list from intake features (one feature = one mission).
// Objectives reference the verified upstream artifacts that buildContextPack
// injects at run time (artifact chaining) — QA/Security/Video/Deploy never
// get only a feature-name list again.
export const PIPELINE_SINGLETONS = ["architect", "qa", "security", "deploy", "video"];
const byCreatedAtThenId = (a, b) =>
  String(a.createdAt || "").localeCompare(String(b.createdAt || ""))
  || String(a.id).localeCompare(String(b.id));
export function planMissions(engine, project) {
  const features = project.intake?.features?.length ? project.intake.features : ["Core dashboard"];
  const created = [];
  // Stable pipeline identity (2026-12-27 live duplicate): reuse the
  // existing project mission for each stage regardless of objective
  // wording — objective text is NOT identity. Singleton factories match
  // by factory; code matches by feature title. New missions carry a
  // stable pipeline idempotency key. Repair requeues the same mission;
  // planning never creates a duplicate active pipeline task.
  const existing = () => engine.store.all("missions", (m) => m.projectId === project.id && m.status !== "superseded" && isPipelineMission(m));
  const add = (factory, title, objective, context = "", keyPart = factory) => {
    // Deterministic survivor when legacy duplicates exist: the verified
    // (done) mission wins, else the earliest created — never store order.
    const matches = existing().filter((m) => m.factory === factory
      && (PIPELINE_SINGLETONS.includes(factory) || m.title === title))
      .sort(byCreatedAtThenId);
    const prior = matches.find((m) => m.status === "done") || matches[0];
    if (prior) { if (!created.some((m) => m.id === prior.id)) created.push(prior); return; }
    created.push(engine.createMission({ projectId: project.id, factory, title, objective, context,
      idempotencyKey: `pipeline:${project.id}:${keyPart}` }).mission);
  };
  add("architect", `Spec: ${project.name}`, `Complete architecture for ${project.name}: data model, tenancy, auth, screens, build order, risks.`, JSON.stringify(project.intake));
  // Hash the FULL feature: truncating to 80 chars made distinct long
  // features sharing a prefix collide on one idempotency key, so planning
  // returned the wrong feature's mission. No list index either — identity
  // is the feature itself, so reordering features creates no duplicates.
  features.forEach((f) => add("code", `Build: ${f}`, `Build feature "${f}" for ${project.name} from the golden boilerplate, following the verified Architect spec in the upstream artifacts. Observable outcome + tests.`, `Feature of ${project.name}. Features: ${features.join(", ")}`,
    `code:${createHash("sha256").update(String(f).trim()).digest("hex")}`));
  add("qa", `QA: ${project.name}`, `Walk every claimed feature as a first-time user, second tenant, phone layout, negative cases. Check against the verified upstream artifacts (spec + build evidence), not feature names.`, `Features to walk: ${features.join(", ")}`);
  add("security", `Security: ${project.name}`, `Audit auth, tenant isolation, secrets, RLS defaults and public claims for ${project.name} against the verified upstream artifacts.`, `Features in scope: ${features.join(", ")}`);
  add("deploy", `Deploy check: ${project.name}`, `Prepare deploy checklist and smoke-test plan for ${project.name} from the verified upstream artifacts (spec, build, QA, security, video). Complete when checklist + smoke plan + rollback note are ready; execution is the Push to GitHub button after verification. Do not block awaiting approval or env details when recorded gate state shows them settled.`, `Features shipping: ${features.join(", ")}`);
  add("video", `Handover video: ${project.name}`, `Training video script + captions plan for ${project.name} client handover, based on the verified build artifacts.`, `Features to show: ${features.join(", ")}`);
  return created;
}

// Existing-data cleanup, honest + recorded: when a verified (done)
// same-stage mission exists, extra duplicates of that stage in any
// non-running, non-done state (queued/blocked/failed/verify) are marked
// superseded (reason + supersededBy), never deleted. Verify-state
// duplicates are included: live retest 2026-12-27 left the duplicate
// Deploy awaiting verify beside the verified one (project stuck 6/7,
// Deploy "2 active") because only queued/blocked/failed were handled.
// Awaiting-verify output is preserved on the record; it simply no
// longer counts or blocks. Running duplicates are left alone (work in
// flight), and the verified mission itself is never superseded.
//
// BOTH candidate sets are pipeline missions only (bugs-3 HIGH): a done
// regression/change-request/team-service mission shares a factory with a
// pipeline stage but must never supersede the real stage mission, and a
// verified stage mission must never supersede maintenance work.
// Code missions reconcile per feature title (their planning identity),
// singletons per factory. Idempotent: superseded records are excluded,
// so a second run supersedes nothing and returns [].
export const SUPERSEDABLE_DUPLICATE_STATES = ["queued", "blocked", "failed", "verify"];
export function reconcileProjectDuplicates(engine, projectId) {
  const store = engine.store;
  const ms = store.all("missions", (m) => m.projectId === projectId
    && m.status !== "superseded" && isPipelineMission(m));
  const groups = new Map();
  for (const m of ms) {
    const key = PIPELINE_SINGLETONS.includes(m.factory) ? m.factory
      : m.factory === "code" ? `code:${m.title}` : null;
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  const superseded = [];
  for (const group of groups.values()) {
    // Deterministic verified survivor: earliest done, then id.
    const verified = group.filter((m) => m.status === "done").sort(byCreatedAtThenId)[0];
    if (!verified) continue;
    for (const dup of [...group].sort(byCreatedAtThenId)) {
      if (dup.id === verified.id || !SUPERSEDABLE_DUPLICATE_STATES.includes(dup.status)) continue;
      engine.supersedeMission(dup.id, { byMissionId: verified.id,
        reason: `stale duplicate ${dup.factory} task superseded by verified mission "${verified.title}"` });
      superseded.push(dup.id);
    }
  }
  return superseded;
}

// Stage only ever moves forward (Helium defect: re-running the pipeline
// reset an advanced project back to "spec").
export function advanceStage(store, project, stage) {
  if (!STAGES.includes(stage)) throw new Error(`unknown stage ${stage}`);
  if (STAGES.indexOf(stage) <= STAGES.indexOf(project.stage)) return project;
  return setStage(store, project, stage);
}

// Auto-verify is OFF by default: a mission's evidence is checked by a
// human (Main Office) in the Verify column. Explicit autoVerify:true
// (demo/tests) still refuses partial status or empty artifacts/evidence —
// the pipeline never self-certifies thin output.
export function shouldAutoVerify(mission, opts = {}) {
  if (!opts.autoVerify) return false;
  const ev = mission?.evidence;
  return Boolean(ev && ev.status === "done"
    && Array.isArray(ev.artifacts) && ev.artifacts.some((a) => String(a).trim())
    && Array.isArray(ev.evidence) && ev.evidence.some((a) => String(a).trim()));
}

// Snapshot verified upstream output onto the project (spec + artifacts),
// so handover/report/UI read real results, not mission titles.
export function syncProjectArtifacts(store, projectId) {
  const done = store.all("missions", (m) => m.projectId === projectId && m.status === "done" && m.evidence);
  const arch = done.find((m) => m.factory === "architect" && isPipelineMission(m));
  const artifacts = done.map((m) => ({ factory: m.factory, title: m.title,
    summary: m.evidence.summary || "", artifacts: m.evidence.artifacts || [] }));
  return store.update("projects", projectId, {
    artifacts, spec: arch ? { summary: arch.evidence.summary || "", artifacts: arch.evidence.artifacts || [] } : store.get("projects", projectId)?.spec || null,
  });
}

// Classify a worker-BLOCKED mission: bounded repair (false/stale blocker,
// e.g. claiming approval that recorded gate state shows approved) vs a
// real human decision (named input truly absent). UI + pipeline share
// this so the exact decision/control is surfaced instead of a loop toast.
export function classifyWorkerBlocker(store, mission, env = process.env) {
  if (!isWorkerBlocked(mission)) return null;
  const text = `${mission.workerBlocked?.summary || ""} ${mission.workerBlocked?.next || ""} ${mission.blockedReason || ""}`;
  const gs = buildGateState(store, mission, env);
  const asksApproval = /awaiting|waiting for|needs?|require[sd]?|final|production/i.test(text)
    && /approval|approve|sign[- ]?off|env|environment|credential|secret|decision|confirm/i.test(text);
  if (mission.factory === "deploy" && asksApproval && gs?.deployApproved && gs?.githubConfigured)
    return { kind: "repair", reason: "blocker claims approval/env awaited, but recorded gate state shows deploy APPROVED and GitHub configured" };
  if (/deploy approval|approval to deploy/i.test(text) && gs && !gs.deployApproved)
    return { kind: "human-decision", decision: "Approve the deploy gate", control: "✓ Approve deploy button in the project panel, then ▶ Run pipeline button" };
  if (/spec approval|approve (the )?spec/i.test(text) && gs && !gs.specApproved)
    return { kind: "human-decision", decision: "Approve the spec gate", control: "✓ Approve spec button in the project panel, then ▶ Run pipeline button" };
  if (/github.*(token|not configured|configure)/i.test(text) && gs && !gs.githubConfigured)
    return { kind: "human-decision", decision: "Configure GitHub (server env GITHUB_TOKEN)", control: "Settings → GitHub section (Test connection button), then ▶ Run pipeline button" };
  if (asksApproval && gs?.specApproved && gs?.deployApproved)
    return { kind: "repair", reason: "blocker asks approval, but recorded gate state shows spec and deploy gates APPROVED" };
  if (!workerRepairEligible(mission))
    return { kind: "human-decision", decision: `Worker-blocked repair cap (${WORKER_REPAIR_CAP} rounds) spent — decide: ${String(mission.workerBlocked?.next || mission.blockedReason || "review blocker").slice(0, 300)}`,
      control: "mission card in the specialist board (blocker text), then create a new task in the composer if still needed" };
  return { kind: "repair", reason: "worker-reported blocker gets one bounded repair round with corrected context" };
}
export function workerRepairContext(store, mission, env = process.env) {
  const gs = buildGateState(store, mission, env);
  return [formatGateState(gs, mission.factory),
    "Repair instruction: complete the mission objective with the facts above. Do not repeat the previous blocker unless a named input is truly absent; if blocked again, name that exact missing input in summary and next."].filter(Boolean).join("\n");
}
