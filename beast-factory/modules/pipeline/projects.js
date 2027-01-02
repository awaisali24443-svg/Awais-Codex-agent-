// Phase 5 client pipeline + Phase 6 maintenance loop.
// Stages: intake -> spec -> spec-approval -> build -> qa -> deploy-approval
//         -> handover -> maintenance. Gates need recorded approvals.

export const STAGES = ["intake", "spec", "spec-approval", "build", "qa", "deploy-approval", "handover", "maintenance"];

export const cleanText = (v, name, max) => {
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

// F6 (2026-12-31): Studio tasks created missions/artifacts but no
// project record — Projects tab (state.projects) stayed empty while
// work sat in Studio. ensureStudioProject idempotently creates/links
// ONE project per root mission and links children + artifacts to it,
// so Projects shows the real work with real counts. Stage mirrors
// root status honestly (verify -> qa, done -> handover).
//
// The ROOT mission itself must NOT be stamped projectId (live tutor
// card, 2027-01-02): boardMissions excludes project missions, and the
// orchestration-resume guards require !projectId, so stamping the
// root at finalize (4/4 -> verify) made its card vanish from every
// board column/search (visible total 13 -> 12) and broke verify-
// reject repair — while the record itself survived merge/trim. It
// also silently moved the root's dedupe scope personal -> project.
// The project links to the root via rootMissionId instead; roots
// stamped by the old code are healed (unlinked) here.
export function isStudioLinkedRoot(store, m) {
  if (!m?.id || !m.projectId) return false;
  const p = store.get("projects", m.projectId);
  return Boolean(p && p.kind === "studio" && p.rootMissionId === m.id);
}
export function ensureStudioProject(store, root) {
  if (!root?.id) return null;
  if (root.projectId && !isStudioLinkedRoot(store, root))
    return store.get("projects", root.projectId) || null; // client pipeline root: untouched
  let project = store.all("projects", (p) => p.kind === "studio" && p.rootMissionId === root.id)[0] || null;
  const stage = root.status === "done" ? "handover" : "qa";
  if (!project) {
    project = store.insert("projects", {
      kind: "studio", rootMissionId: root.id, clientId: null,
      name: String(root.title || root.objective || "Studio task").slice(0, 160),
      stage, intake: { features: [], later: [], users: [],
        notes: "Studio task (Main Office orchestration) — linked automatically so Projects shows the real work." },
      spec: null, handover: null,
    });
    store.log?.("project.studio_linked", { projectId: project.id, rootMissionId: root.id });
  } else if (project.stage !== stage && root.status === "done") {
    project = store.update("projects", project.id, { stage });
  }
  const link = (coll, rec) => { if (rec && !rec.projectId) store.update(coll, rec.id, { projectId: project.id }); };
  // Heal a root stamped by the old code; never stamp a fresh root.
  const storedRoot = store.get("missions", root.id);
  if (storedRoot?.projectId === project.id)
    store.update("missions", root.id, { projectId: null });
  for (const child of store.all("missions",
      (m) => m.rootMissionId === root.id || m.parentMissionId === root.id)) link("missions", child);
  for (const a of store.all("artifacts",
      (x) => x.missionId === root.id
        || store.get("missions", x.missionId)?.rootMissionId === root.id)) link("artifacts", a);
  return store.get("projects", project.id) || project;
}
// Backfill for roots finished before the fix (bounded, idempotent:
// roots in verify/done with evidence and no project link), plus heal
// for roots the old code stamped projectId (any status — a verify-
// reject repair root is queued/blocked with the stamp still on it).
export function ensureStudioProjectsForFinishedRoots(store, cap = 20) {
  // Roots already linked via rootMissionId are done: without this the
  // unstamped root reselected every tick (flush + broadcast forever).
  const linked = new Set(store.all("projects", (p) => p.kind === "studio")
    .map((p) => p.rootMissionId));
  const roots = store.all("missions", (m) => !m.parentMissionId
    && ((!m.projectId && !linked.has(m.id)
        && ["verify", "done"].includes(m.status) && m.evidence)
      || isStudioLinkedRoot(store, m))).slice(-cap);
  return roots.map((r) => ensureStudioProject(store, r)).filter(Boolean);
}

// Pipeline stage missions only: change-request/regression/team-service
// missions share factories (architect/qa/code) but must never satisfy a
// pipeline stage or push gate. Legacy records without kind count.
export const isPipelineMission = (m) => !m.kind || m.kind === "task";
export function approveGate(store, projectId, gate, byWhom = "Awais") {
  const p = store.get("projects", projectId);
  if (!p) throw new Error("project not found");
  if (p.kind === "studio") { const e = new Error("studio project: spec/deploy pipeline gates do not apply — verify the root mission in the Verify column to close it"); e.statusCode = 409; e.code = "studio_project"; throw e; }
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

export function setStage(store, project, stage) {
  if (!STAGES.includes(stage)) throw new Error(`unknown stage ${stage}`);
  const p = store.update("projects", project.id, { stage });
  store.log("project.stage", { projectId: project.id, stage });
  return p;
}
