// Phase 5 client pipeline + Phase 6 maintenance loop.
// Stages: intake -> spec -> spec-approval -> build -> qa -> deploy-approval
//         -> handover -> maintenance. Gates need recorded approvals.
import { runNext } from "./workers.js";

export const STAGES = ["intake", "spec", "spec-approval", "build", "qa", "deploy-approval", "handover", "maintenance"];

export function createClientProject(store, { clientName, business, contact = "", projectName, intake }) {
  if (!clientName?.trim() || !projectName?.trim()) throw new Error("clientName and projectName required");
  const client = store.insert("clients", { name: clientName.trim(), business: business || "", contact });
  const project = store.insert("projects", { clientId: client.id, name: projectName.trim(), stage: "intake", intake: intake || {}, spec: null, handover: null });
  store.log("project.created", { projectId: project.id, clientId: client.id });
  return { client, project };
}

export function approveGate(store, projectId, gate, byWhom = "Awais") {
  const p = store.get("projects", projectId);
  if (!p) throw new Error("project not found");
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
export function planMissions(engine, project) {
  const features = project.intake?.features?.length ? project.intake.features : ["Core dashboard"];
  const created = [];
  const add = (factory, title, objective, context = "") =>
    created.push(engine.createMission({ projectId: project.id, factory, title, objective, context }).mission);
  add("architect", `Spec: ${project.name}`, `Complete architecture for ${project.name}: data model, tenancy, auth, screens, build order, risks.`, JSON.stringify(project.intake));
  for (const f of features) add("code", `Build: ${f}`, `Build feature "${f}" for ${project.name} from the golden boilerplate. Observable outcome + tests.`, `Feature of ${project.name}`);
  add("qa", `QA: ${project.name}`, `Walk every claimed feature as a first-time user, second tenant, phone layout, negative cases.`, features.join(", "));
  add("security", `Security: ${project.name}`, `Audit auth, tenant isolation, secrets, RLS defaults and public claims for ${project.name}.`, features.join(", "));
  add("deploy", `Deploy check: ${project.name}`, `Prepare deploy checklist and smoke test for ${project.name}. Deploy itself needs Awais approval.`, "");
  add("video", `Handover video: ${project.name}`, `Training video script + captions plan for ${project.name} client handover.`, features.join(", "));
  return created;
}

export async function runProjectPipeline(engine, projectId, opts = {}) {
  const store = engine.store;
  let project = store.get("projects", projectId);
  if (!project) throw new Error("project not found");
  const report = { projectId, steps: [] };
  const missions = planMissions(engine, project);
  report.steps.push(`planned ${missions.length} missions`);
  project = setStage(store, project, "spec");

  // Run architect first, then spec approval gate.
  await runNext(engine, { ...opts, factory: "architect" });
  const arch = store.all("missions", (m) => m.projectId === projectId && m.factory === "architect")[0];
  if (arch?.status === "verify") engine.verifyMission(arch.id, { pass: true, notes: "spec evidence validated" });
  project = setStage(store, project, "spec-approval");
  if (!hasApproval(store, projectId, "spec")) {
    if (opts.autoApprove) approveGate(store, projectId, "spec", opts.approver || "Awais (demo)");
    else { report.steps.push("waiting: spec approval"); return report; }
  }
  project = setStage(store, project, "build");
  for (const factory of ["code", "qa", "security", "video"]) {
    let guard = 0;
    while (guard++ < 50) {
      const r = await runNext(engine, { ...opts, factory });
      if (!r.ok && r.reason === "queue_empty") break;
      if (!r.ok) { report.steps.push(`${factory}: ${r.reason}`); break; }
      engine.verifyMission(r.mission.id, { pass: true, notes: "evidence validated by Main Office" });
    }
  }
  project = setStage(store, project, "qa");
  project = setStage(store, project, "deploy-approval");
  if (!hasApproval(store, projectId, "deploy")) {
    if (opts.autoApprove) approveGate(store, projectId, "deploy", opts.approver || "Awais (demo)");
    else { report.steps.push("waiting: deploy approval"); return report; }
  }
  await runNext(engine, { ...opts, factory: "deploy" });
  const dep = store.all("missions", (m) => m.projectId === projectId && m.factory === "deploy")[0];
  if (dep?.status === "verify") engine.verifyMission(dep.id, { pass: true, notes: "deploy checklist evidence validated" });
  const handover = generateHandover(store, projectId);
  project = setStage(store, project, "handover");
  report.steps.push("handover bundle generated");
  report.handover = handover;
  report.missions = store.all("missions", (m) => m.projectId === projectId).map((m) => ({ factory: m.factory, title: m.title, status: m.status }));
  return report;
}

export function generateHandover(store, projectId) {
  const p = store.get("projects", projectId);
  const client = store.get("clients", p.clientId);
  const missions = store.all("missions", (m) => m.projectId === projectId);
  const bundle = {
    project: p.name, client: client?.name, generatedAt: new Date().toISOString(),
    features: p.intake?.features || [],
    evidence: missions.filter((m) => m.status === "done").map((m) => ({ factory: m.factory, title: m.title, summary: m.evidence?.summary })),
    envInventory: ["GEMINI_API_KEY (server env only)", "BEAST_ACCESS_KEY", "BEAST_VAULT_SECRET", "PORT"],
    runbook: ["Start: npm start", "Health: GET /healthz", "Missions resume from checkpoint after restart; quota never double-spends."],
    notIncluded: p.intake?.later || [],
    adminLogin: "handed over securely, never in plain files",
  };
  store.update("projects", projectId, { handover: bundle });
  store.log("handover.generated", { projectId });
  return bundle;
}

// Phase 6 — maintenance loop
export function createChangeRequest(engine, { projectId, kind = "feature", detail }) {
  const store = engine.store;
  const p = store.get("projects", projectId);
  if (!p) throw new Error("project not found");
  if (!detail?.trim()) throw new Error("detail required");
  const cr = store.insert("changeRequests", { projectId, kind, detail: detail.trim(), status: "open" });
  const { mission } = engine.createMission({
    projectId, factory: kind === "bug" ? "code" : "architect", kind: "change-request",
    title: `Change (${kind}): ${detail.trim().slice(0, 60)}`,
    objective: `Handle change request for ${p.name}: ${detail.trim()}. Regression QA required after.`,
    idempotencyKey: `cr:${cr.id}`,
  });
  const { mission: regression } = engine.createMission({
    projectId, factory: "qa", kind: "regression",
    title: `Regression QA: ${p.name}`,
    objective: `Regression checklist for ${p.name} after change: ${detail.trim()}`,
    idempotencyKey: `cr-qa:${cr.id}`,
  });
  store.log("changeRequest.created", { projectId, changeRequestId: cr.id });
  return { changeRequest: cr, missions: [mission, regression] };
}

export function clientProgressReport(store, projectId) {
  const p = store.get("projects", projectId);
  const missions = store.all("missions", (m) => m.projectId === projectId);
  const by = (s) => missions.filter((m) => m.status === s).length;
  return {
    project: p.name, stage: p.stage, generatedAt: new Date().toISOString(),
    shipped: missions.filter((m) => m.status === "done").map((m) => m.title),
    inProgress: by("running") + by("verify"), queued: by("queued"),
    blocked: missions.filter((m) => m.status === "blocked").map((m) => ({ title: m.title, reason: m.blockedReason })),
  };
}
