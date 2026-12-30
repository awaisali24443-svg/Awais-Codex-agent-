// Phase 5 client pipeline + Phase 6 maintenance loop.
// Stages: intake -> spec -> spec-approval -> build -> qa -> deploy-approval
//         -> handover -> maintenance. Gates need recorded approvals.
import { runNext } from "../workers/backend.js";
import { pushProjectToGitHub } from "../github/backend.js";
import { recoveryEligible, providerRetryWaiting, PROVIDER_RETRY_CAP, isWorkerBlocked, workerRepairEligible, WORKER_REPAIR_CAP } from "../missions/backend.js";
import { buildGateState, formatGateState } from "../evidence/backend.js";
import { hasBody, exportFilename } from "../preview-deploy/backend.js";
import { githubConfigured } from "../github/backend.js";

export const STAGES = ["intake", "spec", "spec-approval", "build", "qa", "deploy-approval", "handover", "maintenance"];

const cleanText = (v, name, max) => {
  if (v == null) return "";
  if (typeof v !== "string") throw new Error(`${name} must be text`);
  if (v.trim().length > max) throw new Error(`${name} too long (max ${max} characters)`);
  return v.trim();
};
export function sanitizeIntake(intake) {
  const raw = intake && typeof intake === "object" && !Array.isArray(intake) ? intake : {};
  let features = raw.features;
  if (typeof features === "string") features = features.split(/[,\n]/); // "Billing, Reports" from a form
  if (!Array.isArray(features)) features = [];
  features = features.filter((x) => typeof x === "string").map((x) => x.trim().slice(0, 120)).filter(Boolean).slice(0, 20);
  const strList = (v) => (Array.isArray(v) ? v : [])
    .filter((x) => typeof x === "string").map((x) => x.trim().slice(0, 120)).filter(Boolean).slice(0, 20);
  const later = strList(raw.later);
  const users = strList(raw.users); // demo/spec context (roles) — kept, capped like other lists
  const notes = typeof raw.notes === "string" ? raw.notes.trim().slice(0, 2000) : "";
  // Whitelist ONLY: previously {...raw} persisted arbitrary client keys of
  // arbitrary size into the project document (state bloat / junk injection
  // into the spec mission's context pack).
  return { features, later, users, notes };
}
export function createClientProject(store, { clientName, business, contact = "", projectName, intake }) {
  clientName = cleanText(clientName, "clientName", 120);
  projectName = cleanText(projectName, "projectName", 160);
  if (!clientName || !projectName) throw new Error("clientName and projectName required");
  const client = store.insert("clients", { name: clientName, business: cleanText(business, "business", 160), contact: cleanText(contact, "contact", 160) });
  const project = store.insert("projects", { clientId: client.id, name: projectName, stage: "intake", intake: sanitizeIntake(intake), spec: null, handover: null });
  store.log("project.created", { projectId: project.id, clientId: client.id });
  return { client, project };
}

// Pipeline stage missions only: change-request/regression/team-service
// missions share factories (architect/qa/code) but must never satisfy a
// pipeline stage or push gate. Legacy records without kind count.
export const isPipelineMission = (m) => !m.kind || m.kind === "task";
export function approveGate(store, projectId, gate, byWhom = "Awais") {
  const p = store.get("projects", projectId);
  if (!p) throw new Error("project not found");
  if (!["spec", "deploy"].includes(gate)) throw new Error(`unknown gate: ${gate} (gates are spec and deploy)`);
  if (hasApproval(store, projectId, gate)) return store.all("approvals",(a)=>a.projectId===projectId&&a.gate===gate)[0]; // idempotent
  const okStages = gate === "spec" ? ["spec","spec-approval"] : ["qa","deploy-approval"];
  if (!okStages.includes(p.stage)) { const e = new Error(`gate ${gate} can only be approved at stage ${okStages.join("/")} (project is at ${p.stage})`); e.statusCode = 409; throw e; }
  // Spec approval approves a SPEC: the architect mission must be verified
  // done first (stage "spec" is set before it even runs). Deploy approval
  // may be recorded early by design; the push gate enforces the rest.
  if (gate === "spec" && !store.all("missions", (m) => m.projectId === projectId
      && m.factory === "architect" && isPipelineMission(m) && m.status === "done").length) {
    const e = new Error("spec gate cannot be approved before the architect spec mission is verified done — verify it first, then approve");
    e.statusCode = 409; e.code = "spec_not_verified"; throw e;
  }
  byWhom = cleanText(byWhom, "byWhom", 80) || "Awais";
  const a = store.insert("approvals", { projectId, gate, decision: "approved", byWhom });
  store.log("gate.approved", { projectId, gate, byWhom });
  return a;
}
export const hasApproval = (store, projectId, gate) =>
  store.all("approvals", (a) => a.projectId === projectId && a.gate === gate && a.decision === "approved").length > 0;

function setStage(store, project, stage) {
  if (!STAGES.includes(stage)) throw new Error(`unknown stage ${stage}`);
  const p = store.update("projects", project.id, { stage });
  store.log("project.stage", { projectId: project.id, stage });
  return p;
}

// Deterministic mission list from intake features (one feature = one mission).
// Objectives reference the verified upstream artifacts that buildContextPack
// injects at run time (artifact chaining) — QA/Security/Video/Deploy never
// get only a feature-name list again.
export const PIPELINE_SINGLETONS = ["architect", "qa", "security", "deploy", "video"];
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
    const prior = existing().find((m) => m.factory === factory
      && (PIPELINE_SINGLETONS.includes(factory) || m.title === title));
    if (prior) { if (!created.some((m) => m.id === prior.id)) created.push(prior); return; }
    created.push(engine.createMission({ projectId: project.id, factory, title, objective, context,
      idempotencyKey: `pipeline:${project.id}:${keyPart}` }).mission);
  };
  add("architect", `Spec: ${project.name}`, `Complete architecture for ${project.name}: data model, tenancy, auth, screens, build order, risks.`, JSON.stringify(project.intake));
  features.forEach((f, i) => add("code", `Build: ${f}`, `Build feature "${f}" for ${project.name} from the golden boilerplate, following the verified Architect spec in the upstream artifacts. Observable outcome + tests.`, `Feature of ${project.name}. Features: ${features.join(", ")}`, `code:${i}:${f.trim().toLowerCase().slice(0, 80)}`));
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
export const SUPERSEDABLE_DUPLICATE_STATES = ["queued", "blocked", "failed", "verify"];
export function reconcileProjectDuplicates(engine, projectId) {
  const store = engine.store;
  const ms = store.all("missions", (m) => m.projectId === projectId);
  const superseded = [];
  for (const factory of PIPELINE_SINGLETONS) {
    const stage = ms.filter((m) => m.factory === factory && m.status !== "superseded");
    const verified = stage.find((m) => m.status === "done");
    if (!verified) continue;
    for (const dup of stage) {
      if (dup.id === verified.id || !SUPERSEDABLE_DUPLICATE_STATES.includes(dup.status)) continue;
      engine.supersedeMission(dup.id, { byMissionId: verified.id,
        reason: `stale duplicate ${factory} task superseded by verified mission "${verified.title}"` });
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

export async function runProjectPipeline(engine, projectId, opts = {}) {
  const store = engine.store;
  let project = store.get("projects", projectId);
  if (!project) throw new Error("project not found");
  const report = { projectId, steps: [], nextAction: null };
  const stale = reconcileProjectDuplicates(engine, projectId);
  if (stale.length) report.steps.push(`superseded ${stale.length} stale duplicate task(s) already covered by a verified same-stage mission (recorded, not deleted)`);
  const missions = planMissions(engine, project);
  report.steps.push(`planned ${missions.length} missions`);
  // Explicit pipeline run = retry: requeue this project's blocked/failed
  // missions (cause may be fixed: key added, quota reset). Provider-failure
  // blocks (503/timeout) requeue onto 3.5 Flash Lite via the recorded
  // provider-recovery path — never a silent dead-end (2026-12-27: Security
  // 503 sat blocked while pipeline said "verify, then run again").
  const nowMs = typeof opts.now === "function" ? opts.now() : (opts.now ?? Date.now());
  for (const m of store.all("missions", (x) => x.projectId === projectId && ["blocked", "failed"].includes(x.status))) {
    if (providerRetryWaiting(m, { now: nowMs })) {
      // Bounded ladder backoff: honest waiting, not a dead-end verify ask.
      report.steps.push(`waiting: provider retry at ${m.nextRetryAt} [${m.factory}] "${m.title}" (backoff after provider failure, retry ${m.providerRetryCount || 0}, cap ${PROVIDER_RETRY_CAP} total requests)`);
      report.nextAction = `waiting: provider retry at ${m.nextRetryAt} [${m.factory}] — Run pipeline again after that time`;
      continue;
    }
    const cls = classifyWorkerBlocker(store, m, opts.env || process.env);
    if (cls?.kind === "human-decision") {
      report.steps.push(`decision needed [${m.factory}] "${m.title}": ${cls.decision}`);
      report.nextAction = `Decision needed: ${cls.decision} — use the ${cls.control}`;
      continue;
    }
    try {
      const recover = recoveryEligible(m, { now: nowMs });
      const repair = cls?.kind === "repair";
      const rq = engine.requeueMission(m.id, { now: nowMs, workerRepair: repair,
        repairContext: repair ? workerRepairContext(store, m, opts.env || process.env) : "" });
      report.steps.push(`requeued ${m.factory}: ${m.title}${recover ? ` (provider recovery → ${rq.modelId})` : ""}${repair ? ` (worker-blocked repair round ${rq.workerRepairCount}/${WORKER_REPAIR_CAP}: ${cls.reason})` : ""}`);
    } catch (e) {
      report.steps.push(`could not requeue ${m.factory}: ${m.title} — ${e.message}`);
    }
  }
  const projectMissions = () => store.all("missions", (m) => m.projectId === projectId);
  const finish = () => {
    syncProjectArtifacts(store, projectId);
    report.missions = projectMissions().map((m) => ({ factory: m.factory, title: m.title, status: m.status }));
    report.stage = store.get("projects", projectId).stage;
    return report;
  };
  let stepBudget = opts.step ? 1 : Infinity; // step:true = one mission per call
  // Run one factory's queued missions in order. Holds (returns "held") on
  // verify/running/blocked — downstream factories never run on unverified
  // or unfinished upstream work.
  const runFactory = async (factory) => {
    let guard = 0;
    while (guard++ < 50) {
      const backoff = projectMissions().find((m) => m.factory === factory && providerRetryWaiting(m, { now: nowMs }));
      if (backoff) {
        report.steps.push(`waiting: provider retry at ${backoff.nextRetryAt} [${factory}] "${backoff.title}" (backoff after provider failure)`);
        report.nextAction = `waiting: provider retry at ${backoff.nextRetryAt} [${factory}] — Run pipeline again after that time`;
        return "held";
      }
      const held = projectMissions().find((m) => m.factory === factory && m.status === "verify");
      if (held) {
        report.steps.push(`waiting: verify ${factory} mission "${held.title}" (evidence in Verify column — pipeline does not self-certify)`);
        report.nextAction = `Click ✓ Verify & close on [${factory}] "${held.title}" mission card, then ▶ Run pipeline button`;
        return "held";
      }
      const planning = projectMissions().find((m) => m.factory === factory && m.status === "queued" && m.submission?.state === "planning" && !m.plan);
      if (planning) {
        const stale = Date.now() - (Date.parse(planning.submission?.at || "") || 0) >= 90000;
        report.steps.push(`waiting: ${factory} mission "${planning.title}" is ${stale ? "stale-planning (planner died) — replan needed, pipeline will not run it unplanned" : "still planning"}`);
        report.nextAction = stale
          ? `Replan [${factory}] "${planning.title}": resubmit the same task or tap Run on its card (plan-first), then Run pipeline again`
          : `Wait for planning [${factory}] "${planning.title}", then Run pipeline again`;
        return "held";
      }
      const running = projectMissions().find((m) => m.factory === factory && m.status === "running");
      if (running && running.lease?.expiresAt >= Date.now()) {
        report.steps.push(`waiting: ${factory} mission "${running.title}" is running`);
        report.nextAction = `Wait for [${factory}] "${running.title}", then Run pipeline again`;
        return "held";
      }
      if (running) report.steps.push(`reclaiming lease-expired ${factory} mission "${running.title}" (killed runner — resume, no silent hold)`);
      if (stepBudget <= 0) { report.nextAction = "Click ▶ Run pipeline button for the next mission (step mode)"; return "step"; }
      const r = running ? await runNext(engine, { ...opts, factory, projectId, missionId: running.id }) : await runNext(engine, { ...opts, factory, projectId }); // ONLY this project's missions; lease-expired = reclaim that one
      if (!r.ok && r.reason === "queue_empty") return null;
      stepBudget--;
      if (!r.ok) {
        report.steps.push(`${factory}: ${r.reason}${r.detail ? " — " + r.detail : ""}`);
        const blockedNow = store.get("missions", r.mission?.id) || projectMissions().find((m) => m.factory === factory && m.status === "blocked");
        const clsNow = blockedNow ? classifyWorkerBlocker(store, blockedNow, opts.env || process.env) : null;
        report.nextAction = r.reason === "antigravity_running"
          ? `Antigravity sandbox chal raha hai [${factory}] — thodi dair baad ▶ Run pipeline button dabao`
          : clsNow?.kind === "human-decision"
            ? `Decision needed: ${clsNow.decision} — use the ${clsNow.control}`
            : clsNow?.kind === "repair"
              ? `Worker-blocked [${factory}]: click Repair & requeue button on its mission card (project panel), or ▶ Run pipeline button auto-repairs once (cap ${WORKER_REPAIR_CAP} rounds)`
              : `Blocked [${factory}] mission: click Switch model, requeue & run button on its card (bounded ladder, backoff), or ▶ Run pipeline button after nextRetryAt, then ✓ Verify & close`;
        return "held";
      }
      const fresh = store.get("missions", r.mission.id);
      if (shouldAutoVerify(fresh, opts)) {
        engine.verifyMission(fresh.id, { pass: true, notes: "auto-verified (explicit autoVerify): done + artifacts + evidence present" });
        report.steps.push(`${factory}: "${fresh.title}" done (auto-verified)`);
        syncProjectArtifacts(store, projectId);
        continue;
      }
      report.steps.push(`waiting: verify ${factory} mission "${fresh.title}"${fresh.evidence?.status === "partial" ? " (partial — auto-verify refused)" : ""}`);
      report.nextAction = `Click ✓ Verify & close on [${factory}] "${fresh.title}" mission card, then ▶ Run pipeline button`;
      return "held";
    }
    return null;
  };
  const unfinished = (factories) => projectMissions().filter((m) => factories.includes(m.factory) && !["done", "superseded"].includes(m.status));
  const waiting = (msg, next) => { report.steps.push(msg); if (next) report.nextAction = next; return finish(); };

  project = advanceStage(store, project, "spec");
  if (await runFactory("architect") === "step") return finish();
  const arch = projectMissions().find((m) => m.factory === "architect" && m.status !== "superseded" && isPipelineMission(m));
  if (arch?.status !== "done")
    return waiting(`waiting: spec mission is ${arch?.status || "missing"}${arch?.blockedReason ? " — " + arch.blockedReason : ""}`,
      report.nextAction || "Use the ↻ Requeue & run / Repair & requeue button on the spec mission card, then ▶ Run pipeline button");
  project = advanceStage(store, project, "spec-approval");
  if (!hasApproval(store, projectId, "spec") && STAGES.indexOf(store.get("projects",projectId).stage) <= STAGES.indexOf("spec-approval")) {
    if (opts.autoApprove) approveGate(store, projectId, "spec", opts.approver || "Awais (demo)");
    else return waiting("waiting: spec approval", "Click ✓ Approve spec button, then ▶ Run pipeline button");
  }
  project = advanceStage(store, project, "build");
  // Build first, alone: QA/Security/Video are gated until ALL code is done,
  // so they check real verified build artifacts.
  if (await runFactory("code") === "step") return finish();
  const codePending = unfinished(["code"]);
  if (codePending.length)
    return waiting(`waiting: ${codePending.length} build mission(s) not done (${codePending.map((m) => `${m.factory}:${m.status}`).join(", ")}) — QA/Security/Video gated until build is verified`,
      report.nextAction || "Click ✓ Verify & close on each build mission card, then ▶ Run pipeline button");
  project = advanceStage(store, project, "qa");
  for (const factory of ["qa", "security", "video"]) {
    if (await runFactory(factory) === "step") return finish();
  }
  const pending = unfinished(["qa", "security", "video"]);
  if (pending.length)
    return waiting(`waiting: ${pending.length} QA/security/video mission(s) not done (${pending.map((m) => `${m.factory}:${m.status}`).join(", ")})`,
      report.nextAction || "Click ✓ Verify & close on the QA/security/video mission cards (or Repair & requeue on a blocked card), then ▶ Run pipeline button");
  project = advanceStage(store, project, "deploy-approval");
  if (!hasApproval(store, projectId, "deploy") && STAGES.indexOf(store.get("projects",projectId).stage) <= STAGES.indexOf("deploy-approval")) {
    if (opts.autoApprove) approveGate(store, projectId, "deploy", opts.approver || "Awais (demo)");
    else return waiting("waiting: deploy approval", "Click ✓ Approve deploy button, then ▶ Run pipeline button");
  }
  if (await runFactory("deploy") === "step") return finish();
  const dep = projectMissions().find((m) => m.factory === "deploy" && m.status !== "superseded" && isPipelineMission(m));
  if (dep?.status !== "done")
    return waiting(`waiting: deploy check is ${dep?.status || "missing"}${dep?.blockedReason ? " — " + dep.blockedReason : ""}`,
      report.nextAction || "Click Repair & requeue on the Deploy mission card (project panel), then ▶ Run pipeline button; after verify, ⬆ Push to GitHub button");
  syncProjectArtifacts(store, projectId);
  const handover = generateHandover(store, projectId, { persist: true });
  project = advanceStage(store, project, "handover");
  report.steps.push("handover bundle generated");
  report.handover = handover;
  report.nextAction = "Handover bundle tayyar hai — ⬆ Push to GitHub button se push/PR karo, phir Handover bundle button se client ko do";
  return finish();
}

// Read-only by default (GET must not mutate — Helium defect): the pipeline
// passes {persist:true} at the handover stage; the HTTP GET just renders.
export function generateHandover(store, projectId, { persist = false } = {}) {
  const p = store.get("projects", projectId);
  if (!p) throw new Error("project not found");
  const client = store.get("clients", p.clientId);
  const allMissions = store.all("missions", (m) => m.projectId === projectId);
  const missions = allMissions.filter((m) => m.status !== "superseded");
  const supersededCount = allMissions.length - missions.length;
  const doneCount = missions.filter((m) => m.status === "done").length;
  const draft = STAGES.indexOf(p.stage) < STAGES.indexOf("handover");
  const bundle = {
    project: p.name, client: client?.name, generatedAt: new Date().toISOString(),
    stage: p.stage, draft, doneCount, totalCount: missions.length, supersededCount,
    label: draft
      ? `DRAFT — ${doneCount}/${missions.length} missions done, stage ${p.stage} (not final handover)`
      : `Final handover — ${doneCount}/${missions.length} missions done, stage ${p.stage}`,
    features: p.intake?.features || [],
    evidence: missions.filter((m) => m.status === "done").map((m) => ({ factory: m.factory, title: m.title, summary: m.evidence?.summary, artifacts: m.evidence?.artifacts || [] })),
    envInventory: ["GEMINI_API_KEY (server env only)", "BEAST_ACCESS_KEY", "BEAST_VAULT_SECRET", "PORT"],
    runbook: ["Start: npm start", "Health: GET /healthz", "Missions resume from checkpoint after restart; quota never double-spends."],
    notIncluded: p.intake?.later || [],
    adminLogin: "handed over securely, never in plain files",
  };
  if (persist) {
    store.update("projects", projectId, { handover: bundle });
    store.log("handover.generated", { projectId });
  }
  return bundle;
}

// Phase 6 — maintenance loop
export function createChangeRequest(engine, { projectId, kind = "feature", detail }) {
  const store = engine.store;
  const p = store.get("projects", projectId);
  if (!p) throw new Error("project not found");
  if (!["bug", "feature", "improvement"].includes(kind)) throw new Error(`unknown change-request kind: ${kind}`);
  detail = cleanText(detail, "detail", 2000);
  if (!detail) throw new Error("detail required");
  const cr = store.insert("changeRequests", { projectId, kind, detail, status: "open" });
  const { mission } = engine.createMission({
    projectId, factory: kind === "bug" ? "code" : "architect", kind: "change-request",
    title: `Change (${kind}): ${detail.slice(0, 60)}`,
    objective: `Handle change request for ${p.name}: ${detail}. Regression QA required after.`,
    idempotencyKey: `cr:${cr.id}`,
  });
  const { mission: regression } = engine.createMission({
    projectId, factory: "qa", kind: "regression",
    title: `Regression QA: ${p.name}`,
    objective: `Regression checklist for ${p.name} after change: ${detail}`,
    idempotencyKey: `cr-qa:${cr.id}`,
  });
  store.log("changeRequest.created", { projectId, changeRequestId: cr.id });
  return { changeRequest: cr, missions: [mission, regression] };
}

export function clientProgressReport(store, projectId) {
  const p = store.get("projects", projectId);
  if (!p) throw new Error("project not found");
  const missions = store.all("missions", (m) => m.projectId === projectId);
  const by = (s) => missions.filter((m) => m.status === s).length;
  return {
    project: p.name, stage: p.stage, generatedAt: new Date().toISOString(),
    shipped: missions.filter((m) => m.status === "done").map((m) => m.title),
    inProgress: by("running") + by("verify"), queued: by("queued"),
    blocked: missions.filter((m) => m.status === "blocked").map((m) => ({ title: m.title, reason: m.blockedReason })),
    failed: missions.filter((m) => m.status === "failed").map((m) => ({ title: m.title, reason: m.blockedReason })),
  };
}

// GitHub push: only after spec + deploy gates approved, only verified
// (done) missions, and REAL artifact bodies (latest per name from project
// missions) pushed as files. README/WAIS-ARTIFACTS.md are an honest index
// of summaries — never dressed up as the artifacts themselves. If no real
// body exists (summary-only), a real push is BLOCKED with the reason;
// dry-run preview is labelled summary-only/partial. Never secrets.
// Real push gate: spec approval + code done WITH a real artifact body +
// qa+security+video+deploy verified + deploy approval (github module).
export function projectArtifactBodies(store, projectId) {
  const missions = store.all("missions", (m) => m.projectId === projectId);
  const doneIds = new Set(missions.filter((m) => m.status === "done").map((m) => m.id));
  const arts = store.all("artifacts", (a) =>
    (a.projectId === projectId || doneIds.has(a.missionId)) && doneIds.has(a.missionId));
  const byName = new Map();
  for (const a of arts) { if (!byName.has(a.name)) byName.set(a.name, []); byName.get(a.name).push(a); }
  const bodies = [], summaryOnly = [];
  for (const [name, versions] of byName) {
    const sorted = [...versions].sort((x, y) => (y.version || 1) - (x.version || 1)
      || String(y.createdAt || "").localeCompare(String(x.createdAt || "")));
    const real = sorted.find(hasBody);
    if (real) bodies.push(real); else summaryOnly.push(sorted[0]);
  }
  return { bodies, summaryOnly, missions };
}
const safePushPath = (name, used) => {
  let path = String(name || "artifact").replace(/\\/g, "/").split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..").join("/") || "artifact.txt";
  if (!/\.[a-z0-9]+$/i.test(path)) path += ".txt";
  if (["readme.md", "wais-artifacts.md"].includes(path.toLowerCase())) path = `artifacts/${path}`;
  if (used.has(path.toLowerCase())) {
    const dot = path.lastIndexOf("."), stem = dot > 0 ? path.slice(0, dot) : path, ext = dot > 0 ? path.slice(dot) : "";
    let n = 2; while (used.has(`${stem}-${n}${ext}`.toLowerCase())) n++;
    path = `${stem}-${n}${ext}`;
  }
  used.add(path.toLowerCase());
  return path;
};
export function pushGateMissing(store, projectId) {
  const missing = [];
  if (!hasApproval(store, projectId, "spec")) missing.push("spec approval");
  const codeMs = store.all("missions", (m) => m.projectId === projectId && m.factory === "code" && isPipelineMission(m));
  if (!codeMs.some((m) => m.status === "done"))
    missing.push(`code not verified${codeMs.length ? ` (${codeMs.map((m) => m.status).join(", ")})` : " (no mission)"}`);
  else {
    const { bodies } = projectArtifactBodies(store, projectId);
    const codeIds = new Set(codeMs.filter((m) => m.status === "done").map((m) => m.id));
    if (!bodies.some((a) => codeIds.has(a.missionId)))
      missing.push("code artifact body missing (summary-only — regenerate the real file)");
  }
  for (const factory of ["qa", "security", "video", "deploy"]) {
    const ms = store.all("missions", (m) => m.projectId === projectId && m.factory === factory && isPipelineMission(m));
    if (!ms.some((m) => m.status === "done"))
      missing.push(`${factory} not verified${ms.length ? ` (${ms.map((m) => m.status).join(", ")})` : " (no mission)"}`);
  }
  return missing;
}
export async function pushProjectArtifactsToGitHub(store, projectId, opts = {}) {
  const p = store.get("projects", projectId);
  if (!p) { const e = new Error("project not found"); e.statusCode = 404; throw e; }
  const missingMissions = pushGateMissing(store, projectId);
  let files = Array.isArray(opts.files) && opts.files.length ? opts.files : null;
  let summaryOnly = false, artifactWarnings = [];
  if (!files) {
    const done = store.all("missions", (m) => m.projectId === projectId && m.status === "done" && m.evidence);
    const { bodies, summaryOnly: summaryArts } = projectArtifactBodies(store, projectId);
    summaryOnly = bodies.length === 0;
    artifactWarnings = summaryArts.map((a) => `${a.name}: summary-only, no file body stored — not pushed as a file`);
    const realPush = !opts.dryRun && githubConfigured(opts.env || process.env);
    if (realPush && summaryOnly && hasApproval(store, projectId, "deploy")) {
      const e = new Error(`push blocked: no real artifact bodies to push — verified missions are summary-only (${artifactWarnings.join("; ") || "no artifacts registered"}). Regenerate the real files first; a README/summary bundle will not be pushed as if it were the product (dry-run preview is available, labelled summary-only)`);
      e.statusCode = 409; e.code = "summary_only_artifacts"; e.missing = missingMissions; throw e;
    }
    if (!done.length && !opts.dryRun) {
      if (missingMissions.length && hasApproval(store, projectId, "deploy")) {
        const e = new Error(`push gate incomplete: ${missingMissions.join("; ")} — verify those missions before a real push (dry-run preview is available)`);
        e.statusCode = 409; e.code = "push_gate_incomplete"; e.missing = missingMissions; throw e;
      }
      if (hasApproval(store, projectId, "deploy")) {
        const e = new Error("no verified artifacts to push: complete and verify missions first");
        e.statusCode = 409; throw e;
      }
    }
    const client = store.get("clients", p.clientId);
    const used = new Set(["readme.md", "wais-artifacts.md"]);
    const realFiles = bodies.map((a) => ({ path: safePushPath(a.name, used), content: a.content }));
    files = [
      { path: "README.md", content: `# ${p.name}\n\nClient: ${client?.name || ""}\nBuilt with WAIS Studio. Features: ${(p.intake?.features || []).join(", ")}\n\n${summaryOnly ? "WARNING: summary-only — no real artifact file bodies are included in this bundle yet. WAIS-ARTIFACTS.md is a summary index, not the product.\n" : `Real artifact files included: ${realFiles.map((f) => f.path).join(", ")}. WAIS-ARTIFACTS.md is the summary index.\n`}\nDeploy needs Awais approval. Secrets live in server env only, never in this repo.\n` },
      { path: "WAIS-ARTIFACTS.md", content: `# WAIS artifacts index (summaries only — real files are pushed separately)\n\n` + (done.length ? done.map((m) =>
        `## ${m.factory}: ${m.title}\n\n${m.evidence.summary || ""}\n\n${(m.evidence.artifacts || []).map((a) => `- ${typeof a === "string" ? a : a?.name || "artifact"}`).join("\n")}`).join("\n\n") : "No verified artifacts yet — partial preview only.")
        + (artifactWarnings.length ? `\n\nSummary-only (no body, not pushed as files):\n${artifactWarnings.map((w) => `- ${w}`).join("\n")}` : "") + "\n" },
      ...realFiles,
    ];
  }
  return pushProjectToGitHub(store, projectId, { ...opts, files, missingMissions, hasDeployApproval: hasApproval,
    summaryOnly, artifactWarnings });
}
