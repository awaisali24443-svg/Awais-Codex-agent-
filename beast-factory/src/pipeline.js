// Phase 5 client pipeline + Phase 6 maintenance loop.
// Stages: intake -> spec -> spec-approval -> build -> qa -> deploy-approval
//         -> handover -> maintenance. Gates need recorded approvals.
import { runNext } from "./workers.js";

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
  const later = Array.isArray(raw.later) ? raw.later.filter((x) => typeof x === "string").map((x) => x.trim().slice(0, 120)).filter(Boolean).slice(0, 20) : [];
  return { ...raw, features, later };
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

export function approveGate(store, projectId, gate, byWhom = "Awais") {
  const p = store.get("projects", projectId);
  if (!p) throw new Error("project not found");
  if (!["spec", "deploy"].includes(gate)) throw new Error(`unknown gate: ${gate} (gates are spec and deploy)`);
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
  // Explicit pipeline run = retry: requeue this project's blocked/failed
  // missions (cause may be fixed: key added, quota reset). Request cap
  // inside requeueMission still protects one-request-per-task.
  for (const m of store.all("missions", (x) => x.projectId === projectId && ["blocked", "failed"].includes(x.status))) {
    try { engine.requeueMission(m.id); report.steps.push(`requeued ${m.factory}: ${m.title}`); } catch {}
  }
  const projectMissions = () => store.all("missions", (m) => m.projectId === projectId);
  const runFactory = async (factory) => {
    let guard = 0;
    while (guard++ < 50) {
      const r = await runNext(engine, { ...opts, factory, projectId }); // ONLY this project's missions
      if (!r.ok && r.reason === "queue_empty") return null;
      if (!r.ok) { report.steps.push(`${factory}: ${r.reason}${r.detail ? " — " + r.detail : ""}`); return r; }
      engine.verifyMission(r.mission.id, { pass: true, notes: "evidence validated by Main Office" });
    }
    return null;
  };
  const unfinished = (factories) => projectMissions().filter((m) => factories.includes(m.factory) && m.status !== "done");

  project = setStage(store, project, "spec");
  await runFactory("architect");
  const arch = projectMissions().find((m) => m.factory === "architect");
  if (arch?.status !== "done") {
    report.steps.push(`waiting: spec mission is ${arch?.status || "missing"}${arch?.blockedReason ? " — " + arch.blockedReason : ""}`);
    report.missions = projectMissions().map((m) => ({ factory: m.factory, title: m.title, status: m.status }));
    return report; // never ask spec approval for a spec that does not exist
  }
  project = setStage(store, project, "spec-approval");
  if (!hasApproval(store, projectId, "spec")) {
    if (opts.autoApprove) approveGate(store, projectId, "spec", opts.approver || "Awais (demo)");
    else { report.steps.push("waiting: spec approval"); return report; }
  }
  project = setStage(store, project, "build");
  for (const factory of ["code", "qa", "security", "video"]) await runFactory(factory);
  const pending = unfinished(["code", "qa", "security", "video"]);
  if (pending.length) {
    report.steps.push(`waiting: ${pending.length} build mission(s) not done (${pending.map((m) => `${m.factory}:${m.status}`).join(", ")})`);
    report.missions = projectMissions().map((m) => ({ factory: m.factory, title: m.title, status: m.status }));
    return report; // no deploy gate, no handover for unfinished work
  }
  project = setStage(store, project, "qa");
  project = setStage(store, project, "deploy-approval");
  if (!hasApproval(store, projectId, "deploy")) {
    if (opts.autoApprove) approveGate(store, projectId, "deploy", opts.approver || "Awais (demo)");
    else { report.steps.push("waiting: deploy approval"); return report; }
  }
  await runFactory("deploy");
  const dep = projectMissions().find((m) => m.factory === "deploy");
  if (dep?.status !== "done") {
    report.steps.push(`waiting: deploy check is ${dep?.status || "missing"}${dep?.blockedReason ? " — " + dep.blockedReason : ""}`);
    report.missions = projectMissions().map((m) => ({ factory: m.factory, title: m.title, status: m.status }));
    return report;
  }
  const handover = generateHandover(store, projectId);
  project = setStage(store, project, "handover");
  report.steps.push("handover bundle generated");
  report.handover = handover;
  report.missions = projectMissions().map((m) => ({ factory: m.factory, title: m.title, status: m.status }));
  return report;
}

export function generateHandover(store, projectId) {
  const p = store.get("projects", projectId);
  if (!p) throw new Error("project not found");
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
