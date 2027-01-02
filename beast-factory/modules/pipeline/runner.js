// Pipeline runner (split from backend.js; backend.js re-exports).
import { runNext } from "../workers/backend.js";
import { recoveryEligible, providerRetryWaiting, PROVIDER_RETRY_CAP, WORKER_REPAIR_CAP } from "../missions/backend.js";
import { STAGES, isPipelineMission, approveGate, hasApproval } from "./projects.js";
import { planMissions, reconcileProjectDuplicates, advanceStage, shouldAutoVerify,
  syncProjectArtifacts, classifyWorkerBlocker, workerRepairContext } from "./planning.js";
import { generateHandover } from "./handover.js";

export async function runProjectPipeline(engine, projectId, opts = {}) {
  const store = engine.store;
  let project = store.get("projects", projectId);
  if (!project) throw new Error("project not found");
  const report = { projectId, steps: [], nextAction: null };
  // F6: a studio project is a visibility record for orchestrated work,
  // not a client pipeline — running the pipeline on it would spawn
  // duplicate architect/code/qa missions. Say so, point at verify.
  if (project.kind === "studio") {
    const root = project.rootMissionId ? store.get("missions", project.rootMissionId) : null;
    report.stage = project.stage;
    report.missions = store.all("missions", (m) => m.projectId === projectId || m.id === project.rootMissionId)
      .map((m) => ({ factory: m.factory, title: m.title, status: m.status }));
    report.steps.push("studio project: work already ran in Studio orchestration — client pipeline not started, no duplicate missions created");
    report.nextAction = root?.status === "verify"
      ? `Click ✓ Verify & close on the root mission "${root.title}" in the Verify column to move it to DONE`
      : root?.status === "done" ? "Root mission verified done — download/preview its artifacts from the mission card"
      : "Open the root mission card in Studio to continue this work";
    return report;
  }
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
  // Pipeline missions only: blocked/failed change-request/regression
  // work is maintenance, never requeued (or held on) by this runner.
  for (const m of store.all("missions", (x) => x.projectId === projectId && isPipelineMission(x) && ["blocked", "failed"].includes(x.status))) {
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
      // Pipeline missions only in every hold/run decision below: an
      // unrelated verify/blocked/queued maintenance mission of the same
      // factory must neither hold the stage nor be run by the pipeline.
      const stageMissions = () => projectMissions().filter((m) => m.factory === factory && isPipelineMission(m));
      const backoff = stageMissions().find((m) => providerRetryWaiting(m, { now: nowMs }));
      if (backoff) {
        report.steps.push(`waiting: provider retry at ${backoff.nextRetryAt} [${factory}] "${backoff.title}" (backoff after provider failure)`);
        report.nextAction = `waiting: provider retry at ${backoff.nextRetryAt} [${factory}] — Run pipeline again after that time`;
        return "held";
      }
      const held = stageMissions().find((m) => m.status === "verify");
      if (held) {
        report.steps.push(`waiting: verify ${factory} mission "${held.title}" (evidence in Verify column — pipeline does not self-certify)`);
        report.nextAction = `Click ✓ Verify & close on [${factory}] "${held.title}" mission card, then ▶ Run pipeline button`;
        return "held";
      }
      const planning = stageMissions().find((m) => m.status === "queued" && m.submission?.state === "planning" && !m.plan);
      if (planning) {
        const stale = Date.now() - (Date.parse(planning.submission?.at || "") || 0) >= 65000;
        report.steps.push(`waiting: ${factory} mission "${planning.title}" is ${stale ? "stale-planning (planner died) — replan needed, pipeline will not run it unplanned" : "still planning"}`);
        report.nextAction = stale
          ? `Replan [${factory}] "${planning.title}": resubmit the same task or tap Run on its card (plan-first), then Run pipeline again`
          : `Wait for planning [${factory}] "${planning.title}", then Run pipeline again`;
        return "held";
      }
      const running = stageMissions().find((m) => m.status === "running");
      if (running && running.lease?.expiresAt >= Date.now()) {
        report.steps.push(`waiting: ${factory} mission "${running.title}" is running`);
        report.nextAction = `Wait for [${factory}] "${running.title}", then Run pipeline again`;
        return "held";
      }
      if (running) report.steps.push(`reclaiming lease-expired ${factory} mission "${running.title}" (killed runner — resume, no silent hold)`);
      // Run THAT pipeline mission by id — never "next in factory queue",
      // which could claim a queued change-request/regression mission.
      const target = running || stageMissions().find((m) => m.status === "queued");
      if (!target) return null;
      if (stepBudget <= 0) { report.nextAction = "Click ▶ Run pipeline button for the next mission (step mode)"; return "step"; }
      let r;
      try {
        r = await runNext(engine, { ...opts, factory, projectId, missionId: target.id });
      } catch (e) {
        if (["claim_conflict", "mission_not_queued", "already_running"].includes(e.code)) {
          report.steps.push(`waiting: ${factory} mission "${target.title}" could not be claimed (${e.message})`);
          report.nextAction = `Wait for [${factory}] "${target.title}", then Run pipeline again`;
          return "held";
        }
        throw e;
      }
      if (!r.ok && r.reason === "queue_empty") return null;
      stepBudget--;
      if (!r.ok) {
        report.steps.push(`${factory}: ${r.reason}${r.detail ? " — " + r.detail : ""}`);
        const blockedNow = store.get("missions", r.mission?.id) || stageMissions().find((m) => m.status === "blocked");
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
  const unfinished = (factories) => projectMissions().filter((m) => factories.includes(m.factory) && isPipelineMission(m) && !["done", "superseded"].includes(m.status));
  const waiting = (msg, next) => { report.steps.push(msg); if (next) report.nextAction = next; return finish(); };

  project = advanceStage(store, project, "spec");
  if (await runFactory("architect") === "step") return finish();
  const archCandidates = projectMissions().filter((m) => m.factory === "architect" && m.status !== "superseded" && isPipelineMission(m));
  const arch = archCandidates.find((m) => m.status === "done") || archCandidates[0];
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
  const depCandidates = projectMissions().filter((m) => m.factory === "deploy" && m.status !== "superseded" && isPipelineMission(m));
  const dep = depCandidates.find((m) => m.status === "done") || depCandidates[0];
  if (dep?.status !== "done")
    return waiting(`waiting: deploy check is ${dep?.status || "missing"}${dep?.blockedReason ? " — " + dep.blockedReason : ""}`,
      report.nextAction || "Click Repair & requeue on the Deploy mission card (project panel), then ▶ Run pipeline button; after verify, ⬆ Push to GitHub button");
  syncProjectArtifacts(store, projectId);
  // Advance BEFORE generating: the bundle reads project.stage, so
  // generating first labelled the final bundle draft:true.
  project = advanceStage(store, project, "handover");
  const handover = generateHandover(store, projectId, { persist: true });
  report.steps.push("handover bundle generated");
  report.handover = handover;
  report.nextAction = "Handover bundle tayyar hai — ⬆ Push to GitHub button se push/PR karo, phir Handover bundle button se client ko do";
  return finish();
}
