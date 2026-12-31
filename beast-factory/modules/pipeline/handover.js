// Handover, change requests, progress + artifact bodies (split from backend.js; backend.js re-exports).
import { hasBody, exportFilename } from "../preview-deploy/backend.js";
import { STAGES, cleanText } from "./projects.js";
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

// Phase 6 — maintenance loop. Idempotent on retry (bugs-3): previously
// the CR row was inserted before its missions with no rollback, so a
// failure (or a lost response) orphaned the CR and a retry duplicated
// CR + missions. Now a retry finds the existing CR — by explicit
// idempotencyKey when the caller supplies one, else by identical
// project+kind+detail whose work is not yet done — and resumes it:
// mission creation dedupes on cr:<id> / cr-qa:<id> keys, so only the
// missing mission is created. A partial failure marks the CR
// "incomplete" (honest, resumable) instead of leaving it "open".
// Identical detail filed again after both missions are done is new work.
export function createChangeRequest(engine, { projectId, kind = "feature", detail, idempotencyKey = null }) {
  const store = engine.store;
  const p = store.get("projects", projectId);
  if (!p) throw new Error("project not found");
  if (!["bug", "feature", "improvement"].includes(kind)) throw new Error(`unknown change-request kind: ${kind}`);
  detail = cleanText(detail, "detail", 2000);
  if (!detail) throw new Error("detail required");
  if (idempotencyKey != null && (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 200))
    throw new Error("bad idempotencyKey");
  const missionsOf = (cr) => ["cr:", "cr-qa:"].map((prefix) =>
    store.all("missions", (m) => m.idempotencyKey === `${prefix}${cr.id}`)
      .find((m) => m.status !== "superseded") || null);
  let cr = null;
  if (idempotencyKey) {
    cr = store.all("changeRequests", (c) => c.projectId === projectId && c.idempotencyKey === idempotencyKey)[0] || null;
    if (cr && (cr.kind !== kind || cr.detail !== detail)) {
      const e = new Error("idempotencyKey already used for a different change request");
      e.statusCode = 409; e.code = "idempotency_conflict"; throw e;
    }
  }
  if (!cr) {
    cr = store.all("changeRequests", (c) => c.projectId === projectId && c.kind === kind
      && c.detail === detail && ["open", "incomplete"].includes(c.status))
      .find((c) => !missionsOf(c).every((m) => m?.status === "done")) || null;
  }
  const deduplicated = Boolean(cr);
  if (!cr) cr = store.insert("changeRequests",
    { projectId, kind, detail, status: "incomplete", ...(idempotencyKey ? { idempotencyKey } : {}) });
  let mission, regression;
  try {
    ({ mission } = engine.createMission({
      projectId, factory: kind === "bug" ? "code" : "architect", kind: "change-request",
      title: `Change (${kind}): ${detail.slice(0, 60)}`,
      objective: `Handle change request for ${p.name}: ${detail}. Regression QA required after.`,
      idempotencyKey: `cr:${cr.id}`,
    }));
    ({ mission: regression } = engine.createMission({
      projectId, factory: "qa", kind: "regression",
      title: `Regression QA: ${p.name}`,
      objective: `Regression checklist for ${p.name} after change: ${detail}`,
      idempotencyKey: `cr-qa:${cr.id}`,
    }));
  } catch (e) {
    store.update("changeRequests", cr.id, { status: "incomplete" });
    throw e;
  }
  if (cr.status !== "open") cr = store.update("changeRequests", cr.id, { status: "open" });
  if (!deduplicated) store.log("changeRequest.created", { projectId, changeRequestId: cr.id });
  return { changeRequest: cr, missions: [mission, regression], deduplicated };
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
