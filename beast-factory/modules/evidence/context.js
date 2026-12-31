// Context pack + gate state (split from backend.js; backend.js re-exports).
import { factoryBySlug, UPSTREAM_DEPENDENCIES, FRESH_CONTEXT_FACTORIES } from "../factories/registry.js";
import { resolveModel } from "../models/backend.js";
import { selectSkills, skillsGuidanceBlock } from "../skills/backend.js";
import { routeSkillsForTask, skillGuidanceBlock as routedSkillBlock } from "../skill-loader/backend.js";
import { selectDesign, formatDesignGuidance, intakeGuidance } from "../templates/backend.js";
import { backendGuidance } from "../app-data/backend.js";
// ---- context pack + evidence contract ------------------------------------
// Artifact chaining (Helium AI Studio finding 2026-12-26): a project
// mission receives the REAL verified output of its upstream missions, not
// a feature-name list. QA/Security stay fresh-context: upstream artifacts
// arrive as checkTarget (the thing to check), never as writer reasoning.
// Upstream deps live in each factory module data.js (upstreamDependencies).
export const UPSTREAM_BODY_BUDGET = 8000;
// Pipeline singleton stages (mirror pipeline/planning PIPELINE_SINGLETONS;
// not imported — pipeline imports evidence, that would cycle). A singleton
// factory has ONE current mission per project: an older done rerun is
// stale and must never be served beside / instead of the latest. Code is
// per-feature, so its current mission is the latest done per feature title.
const SINGLETON_FACTORIES = new Set(["architect", "qa", "security", "deploy", "video"]);
const ts = (v) => { const n = Date.parse(v || ""); return Number.isFinite(n) ? n : 0; };
const missionDoneAt = (m) => ts(m.result?.verifiedAt) || ts(m.statusAt) || ts(m.updatedAt) || ts(m.createdAt);
const byRecency = (a, b) => missionDoneAt(b) - missionDoneAt(a)
  || ts(b.createdAt) - ts(a.createdAt) || String(b.id).localeCompare(String(a.id));
const clipExplicit = (v, cap, label) => {
  const s = String(v ?? "");
  return s.length <= cap ? s
    : `${s.slice(0, cap)}\n[TRUNCATED ${label}: showing ${cap} of ${s.length} characters — ${s.length - cap} omitted; this is NOT the complete ${label}]`;
};
const clipList = (list, cap, itemCap, label) => {
  const items = (Array.isArray(list) ? list : []).map((x) =>
    clipExplicit(typeof x === "string" ? x : x?.name || x?.text || x?.summary || "", itemCap, label)).filter(Boolean);
  const shown = items.slice(0, cap);
  if (items.length > cap) shown.push(`[TRUNCATED ${label} list: showing ${cap} of ${items.length} entries — ${items.length - cap} omitted]`);
  return shown;
};

export function buildUpstreamArtifacts(store, mission, opts = {}) {
  const empty = []; empty.complete = true; empty.truncated = false;
  empty.staleExcludedCount = 0; empty.omittedCount = 0;
  if (!mission.projectId) return empty;
  const deps = UPSTREAM_DEPENDENCIES[mission.factory];
  if (!deps?.length) return empty;
  const budget = Number.isFinite(opts.bodyBudget) ? Math.max(0, Math.floor(opts.bodyBudget)) : UPSTREAM_BODY_BUDGET;

  // Current upstream = latest verified done mission per factory (singleton)
  // or per feature (code). Archived / superseded / non-done-evidence
  // missions are stale or unverified and are excluded, never served.
  const candidates = store.all("missions", (m) => m.projectId === mission.projectId && m.id !== mission.id
    && deps.includes(m.factory) && m.status === "done" && m.evidence && typeof m.evidence === "object"
    && !m.archivedAt && !m.supersededAt && !m.supersededBy
    && (!m.evidence.status || m.evidence.status === "done"));
  const groups = new Map();
  for (const m of candidates) {
    const key = SINGLETON_FACTORIES.has(m.factory) ? m.factory
      : `${m.factory}:${String(m.title || "").trim().toLowerCase()}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  const selected = [], staleByMission = new Map();
  for (const group of groups.values()) {
    group.sort(byRecency);
    selected.push(group[0]);
    if (group.length > 1) staleByMission.set(group[0].id, group.slice(1).map((m) => ({
      missionId: m.id, title: m.title, completedAt: new Date(missionDoneAt(m) || 0).toISOString(),
      reason: "superseded by a newer done mission for the same stage/feature — stale, not current" })));
  }
  selected.sort((a, b) => deps.indexOf(a.factory) - deps.indexOf(b.factory) || byRecency(a, b));

  // Collect CURRENT artifact bodies first (no budget spent yet): only the
  // artifacts the selected mission's final evidence references
  // (artifactRefs) when present — registry leftovers from an earlier
  // repair attempt on the same mission are stale. Legacy evidence without
  // refs falls back to the latest version per name; an older version's
  // body is never substituted when the current version has no body.
  const entries = [], allBodies = [];
  for (const m of selected) {
    const refs = Array.isArray(m.evidence.artifactRefs) && m.evidence.artifactRefs.length
      ? m.evidence.artifactRefs : null;
    const registered = store.all("artifacts", (x) => x.missionId === m.id);
    const omittedArtifacts = [], staleArtifacts = [];
    let current = [];
    if (refs) {
      const byId = new Map(registered.map((a) => [a.id, a]));
      for (const ref of refs) {
        const a = byId.get(ref?.id);
        if (a) current.push(a);
        else omittedArtifacts.push({ name: ref?.name || "artifact", artifactId: ref?.id || null,
          reason: "referenced by final evidence but missing from the artifact registry — body unavailable, not complete" });
      }
      const refIds = new Set(refs.map((r) => r?.id));
      for (const a of registered) if (!refIds.has(a.id))
        staleArtifacts.push({ name: a.name, artifactId: a.id, version: a.version || 1,
          reason: "not referenced by the mission's final evidence (earlier attempt/edit) — stale, not current" });
    } else {
      const byName = new Map();
      for (const a of registered) {
        if (!byName.has(a.name)) byName.set(a.name, []);
        byName.get(a.name).push(a);
      }
      for (const versions of byName.values()) {
        versions.sort((a, b) => (b.version || 1) - (a.version || 1)
          || ts(b.createdAt) - ts(a.createdAt) || String(b.id).localeCompare(String(a.id)));
        current.push(versions[0]);
        for (const old of versions.slice(1)) staleArtifacts.push({ name: old.name,
          artifactId: old.id, version: old.version || 1,
          reason: `superseded by version ${versions[0].version || 1} — stale, not current` });
      }
    }
    const bodies = [];
    for (const a of current) {
      if (a.duplicateOf) { omittedArtifacts.push({ name: a.name, artifactId: a.id,
        reason: `duplicate content of ${a.duplicateOfName || a.duplicateOf} — not a distinct current deliverable` }); continue; }
      if (typeof a.content !== "string" || !a.content || a.summaryOnly) {
        omittedArtifacts.push({ name: a.name, artifactId: a.id,
          reason: "current version is summary-only / has no body — no older version substituted" }); continue;
      }
      // A body already truncated at registration stays truncated here even
      // if the stored prefix fits the context budget in full.
      const storedChars = a.content.length;
      const originalChars = Math.max(storedChars,
        Number.isFinite(a.originalChars) ? a.originalChars : 0);
      const body = { name: a.name, artifactId: a.id, version: a.version || 1,
        sha256: a.sha256 || null, _full: a.content, _storedChars: storedChars,
        originalChars, storedTruncated: Boolean(a.truncated) || originalChars > storedChars,
        _priority: missionDoneAt(m) };
      bodies.push(body); allBodies.push(body);
    }
    bodies.sort((a, b) => (a.name === "index.html" ? -1 : b.name === "index.html" ? 1 : a.name.localeCompare(b.name)));
    entries.push({ missionId: m.id, factory: m.factory, title: m.title, current: true,
      completedAt: new Date(missionDoneAt(m) || 0).toISOString(),
      evidenceStatus: m.evidence.status || "unknown",
      summary: m.evidence.summary || "", artifacts: m.evidence.artifacts || [], bodies,
      evidence: m.evidence.evidence || [], risks: m.evidence.risks || [],
      omittedArtifacts, staleArtifacts, staleMissions: staleByMission.get(m.id) || [] });
  }

  // Fair-share (water-filling) budget: every current body gets a share and
  // unused share from small bodies redistributes — one large stale/early
  // artifact can no longer starve the rest first-come-first-served.
  const alloc = new Map(allBodies.map((b) => [b, 0]));
  let remaining = budget, hungry = allBodies.filter((b) => b._storedChars > 0);
  while (remaining > 0 && hungry.length) {
    const share = Math.max(1, Math.floor(remaining / hungry.length));
    let spent = 0;
    for (const b of hungry) {
      const give = Math.min(share, b._storedChars - alloc.get(b), remaining - spent);
      if (give > 0) { alloc.set(b, alloc.get(b) + give); spent += give; }
      if (spent >= remaining) break;
    }
    remaining -= spent;
    hungry = hungry.filter((b) => alloc.get(b) < b._storedChars);
    if (!spent) break;
  }
  for (const entry of entries) {
    for (const b of entry.bodies) {
      const shown = alloc.get(b) || 0;
      b.content = b._full.slice(0, shown);
      b.shownChars = shown;
      b.omittedChars = b.originalChars - shown;
      b.truncated = b.omittedChars > 0;
      b.complete = !b.truncated;
      b.truncationReason = !b.truncated ? null
        : shown === 0 ? "omitted entirely: upstream body budget exhausted"
        : b.storedTruncated && shown >= b._storedChars
          ? "stored artifact was already truncated at registration; only its stored prefix exists"
          : "upstream body budget: only a prefix is shown";
      delete b._full; delete b._storedChars; delete b._priority;
    }
    entry.truncated = entry.bodies.some((b) => b.truncated) || entry.omittedArtifacts.length > 0;
    entry.complete = entry.evidenceStatus === "done" && entry.bodies.length > 0 && !entry.truncated;
    entry.incompleteReasons = [
      ...(entry.evidenceStatus !== "done" ? [`evidence status is ${entry.evidenceStatus}, not verified done`] : []),
      ...(entry.bodies.length === 0 ? ["no current artifact body available"] : []),
      ...entry.bodies.filter((b) => b.truncated).map((b) =>
        `${b.name}: showing ${b.shownChars} of ${b.originalChars} characters (${b.omittedChars} omitted)`),
      ...entry.omittedArtifacts.map((o) => `${o.name}: ${o.reason}`),
    ];
  }
  entries.complete = entries.every((e) => e.complete);
  entries.truncated = entries.some((e) => e.truncated);
  entries.staleExcludedCount = entries.reduce((n, e) => n + e.staleMissions.length + e.staleArtifacts.length, 0);
  entries.omittedCount = entries.reduce((n, e) => n + e.omittedArtifacts.length
    + e.bodies.filter((b) => b.shownChars === 0 && b.originalChars > 0).length, 0);
  return entries;
}
export function formatUpstreamContext(artifacts) {
  if (!artifacts?.length) return "";
  const incomplete = artifacts.complete === false || artifacts.some((a) =>
    a.complete === false || (a.bodies || []).some((b) => b.truncated) || (a.omittedArtifacts || []).length);
  const header = incomplete
    ? "INCOMPLETE UPSTREAM CONTEXT: the artifact bodies below are TRUNCATED and/or some current bodies are OMITTED (each marked with shown/total characters). They are prefixes, NOT complete files — do not claim to have checked, verified, or built on the unseen remainder; name the truncation as a risk/blocker if your verdict depends on it. Stale/superseded missions and artifact versions were excluded and are not current.\n"
    : "Current upstream artifacts only (latest verified done per stage/feature; stale/superseded versions excluded). Bodies below are complete.\n";
  return header + artifacts.map((a) => `[${a.factory}] ${a.title}${a.completedAt ? ` (current, completed ${a.completedAt})` : ""}\nSummary: ${clipExplicit(a.summary, 2000, "summary")}` +
    ((a.artifacts || []).length ? `\nArtifacts: ${clipList(a.artifacts, 20, 300, "artifact name").join("; ")}` : "") +
    ((a.bodies || []).length ? `\nArtifact bodies (check THESE, not the summary):\n${a.bodies.map((b) => {
      const shown = b.shownChars ?? b.content?.length ?? 0;
      const total = b.originalChars ?? b.content?.length ?? 0;
      const label = b.truncated
        ? `${b.name} — TRUNCATED: showing ${shown} of ${total} characters, ${total - shown} omitted${b.truncationReason ? ` (${b.truncationReason})` : ""}; NOT the complete file`
        : `${b.name} — complete (${total} characters)`;
      return `--- ${label} ---\n${b.content || "[body omitted — no characters shown]"}` +
        (b.truncated ? `\n[END OF SHOWN PREFIX of ${b.name}: ${total - shown} characters omitted]` : "");
    }).join("\n")}` : "\nArtifact bodies: NONE available — this upstream entry is summary-only and INCOMPLETE; do not treat the summary as the deliverable.") +
    ((a.omittedArtifacts || []).length ? `\nOmitted current artifacts (INCOMPLETE): ${a.omittedArtifacts.map((o) => `${o.name} (${o.reason})`).join("; ")}` : "") +
    (((a.staleMissions || []).length + (a.staleArtifacts || []).length)
      ? `\nExcluded as stale (not current, do not use): ${[...(a.staleMissions || []).map((s) => `mission "${s.title}"`), ...(a.staleArtifacts || []).map((s) => `${s.name} v${s.version}`)].join("; ")}` : "") +
    ((a.evidence || []).length ? `\nEvidence: ${clipList(a.evidence, 20, 500, "evidence entry").join("; ")}` : "") +
    ((a.risks || []).length ? `\nRisks: ${clipList(a.risks, 20, 500, "risk entry").join("; ")}` : "")).join("\n---\n");
}

// Team-bus responses: completed service requests for THIS mission feed its
// next context pack (who helped, with what). Read directly from the store
// collection — evidence never imports team-bus (no cycle), factories never
// import each other; Main Office routed the request.
export function buildTeamResponses(store, mission) {
  const all = store.data?.serviceRequests || [];
  return all.filter((r) => r.parentMissionId === mission.id && r.status === "done")
    .map((r) => ({ requestId: r.id, fromFactory: r.fromFactory, toFactory: r.toFactory,
      serviceId: r.serviceId, childMissionId: r.childMissionId || null,
      summary: r.response?.summary || "", artifacts: r.response?.artifacts || [],
      evidence: r.response?.evidence || [], output: r.response?.output || null }));
}
export function formatTeamContext(responses) {
  if (!responses?.length) return "";
  return responses.map((r) => `[team ${r.toFactory}/${r.serviceId}] ${clipExplicit(r.summary, 2000, "team summary")}` +
    ((r.artifacts || []).length ? `\nArtifacts: ${clipList(r.artifacts, 20, 300, "team artifact").join("; ")}` : "") +
    ((r.evidence || []).length ? `\nEvidence: ${clipList(r.evidence, 20, 500, "team evidence entry").join("; ")}` : "")).join("\n---\n");
}

// Recorded gate state injected into EVERY project mission pack
// (2026-12-27 live P1: Deploy worker claimed "awaiting Awais final
// deployment approval" while deploy gate was approved — it was never
// told). Approval is workflow state read from the store, not something
// the model may guess. GitHub configured is boolean only, never token.
export function buildGateState(store, mission, env = process.env) {
  if (!mission.projectId) return null;
  // Latest decision per gate wins: a historical approval superseded by a
  // later rejection/revocation is stale and must not read as APPROVED.
  const latestDecision = (gate) => store.all("approvals",
    (a) => a.projectId === mission.projectId && a.gate === gate)
    .sort((a, b) => (ts(b.createdAt) || ts(b.updatedAt)) - (ts(a.createdAt) || ts(a.updatedAt))
      || String(b.id).localeCompare(String(a.id)))[0]?.decision || null;
  const project = store.get("projects", mission.projectId);
  const specDecision = latestDecision("spec"), deployDecision = latestDecision("deploy");
  return { specApproved: specDecision === "approved", deployApproved: deployDecision === "approved",
    specDecision, deployDecision,
    githubConfigured: Boolean(env.GITHUB_TOKEN), stage: project?.stage || null };
}
export function formatGateState(gs, factory) {
  if (!gs) return "";
  const lines = [
    `RECORDED GATE STATE (system truth — never contradict it, never ask for an approval marked approved): spec gate ${gs.specApproved ? "APPROVED" : "not approved"}; deploy gate ${gs.deployApproved ? "APPROVED" : "not approved"}; GitHub ${gs.githubConfigured ? "configured" : "not configured (push = dry-run preview)"}; project stage ${gs.stage || "unknown"}.`,
  ];
  if (factory === "deploy") lines.push(
    "DEPLOY MISSION CONTRACT: your deliverable is the deploy CHECKLIST + SMOKE-TEST PLAN prepared from verified upstream artifacts. Execution is the separate Push to GitHub button in the project panel, clicked by Awais after this mission is verified — you do not deploy, push, or need production env values. This mission is COMPLETE (status done) when checklist + smoke plan + rollback note are ready. Return status blocked ONLY for a named input that is truly absent from the upstream artifacts, and name that exact input; awaiting approval or env details is NOT a valid blocker when the gate state above shows approval recorded / GitHub configured.");
  return lines.join("\n");
}
// Hydrogen plan block: the plan made before this mission was created is
// dispatch truth for the worker — steps, owners and acceptance checks.
// Included for fresh-context factories too: it is Main Office's plan, not
// the writer's reasoning. Caps re-applied defensively (plan is stored data).
export function formatPlanBlock(plan) {
  if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) return "";
  const clip = (v, n, label = "plan field") => clipExplicit(v, n, label);
  const lines = [
    `PLAN (made before dispatch by ${clip(plan.planner?.used || "planner", 60, "planner name")}; follow it, you own your steps): ${clip(plan.summary, 2000, "plan summary")}`,
    ...plan.steps.slice(0, 12).map((s, i) =>
      `${s.n || i + 1}. [${clip(s.owner, 60, "step owner")}] ${clip(s.title, 160, "step title")} — ${clip(s.detail, 1200, "step detail")} (check: ${clip(s.check, 500, "step check")})`),
    ...(plan.steps.length > 12
      ? [`[TRUNCATED plan steps: showing 12 of ${plan.steps.length} steps — ${plan.steps.length - 12} omitted; this is NOT the complete plan]`] : []),
  ];
  if (Array.isArray(plan.checks) && plan.checks.length)
    lines.push(`PLAN ACCEPTANCE CHECKS: ${clipList(plan.checks, 12, 500, "plan check").join("; ")}`);
  if (Array.isArray(plan.risks) && plan.risks.length)
    lines.push(`PLAN RISKS: ${clipList(plan.risks, 10, 500, "plan risk").join("; ")}`);
  return lines.join("\n");
}
export function buildContextPack(store, mission, env = process.env) {
  const f = factoryBySlug(mission.factory);
  const project = mission.projectId ? store.get("projects", mission.projectId) : null;
  const client = mission.clientId ? store.get("clients", mission.clientId) : null;
  // Fresh-context factories (QA/Security) do NOT receive the writer's
  // reasoning — only the objective and the artifact summary to check.
  const fresh = FRESH_CONTEXT_FACTORIES.includes(mission.factory); // factory data.js freshContext
  // Top-3 relevance-ranked skills for THIS objective (deterministic).
  const skills = selectSkills(store, mission.factory, mission.objective || "");
  const plan = mission.plan || null;
  // Skill Loader progressive disclosure: max 1-2 orchestration skills
  // matched to task+plan, sanitized prompt templates only, never executed.
  let loadedSkills = [];
  try { loadedSkills = routeSkillsForTask(`${mission.objective || ""} ${plan?.summary || ""} ${(plan?.steps || []).map((x) => x.title).join(" ")}`, 2); } catch { loadedSkills = []; }
  const upstreamArtifacts = buildUpstreamArtifacts(store, mission);
  const upstreamContext = formatUpstreamContext(upstreamArtifacts);
  const teamResponses = buildTeamResponses(store, mission);
  const teamContext = formatTeamContext(teamResponses);
  const gateState = buildGateState(store, mission, env);
  // Design recipe from the verified template catalog (metadata + WAIS
  // tokens only, original code) for the factories that produce pages.
  // Fresh-context reviewers never get it — they check the artifact as-is.
  const design = !fresh && ["design", "code"].includes(mission.factory)
    ? selectDesign(`${mission.title || ""} ${mission.objective || ""}`, client?.business || "") : null;
  const designGuidance = formatDesignGuidance(design);
  // Phase 12: form tasks wire to the app-data backend (orders/
  // appointments/messages) with offline fallback; reviewers excluded.
  const appBackendGuidance = !fresh && ["design", "code"].includes(mission.factory)
    ? backendGuidance(`${mission.title || ""} ${mission.objective || ""}`) : "";
  // P0 intake contract: local-business facts verbatim, never invented.
  const intakeText = !fresh && ["design", "code"].includes(mission.factory)
    ? intakeGuidance(`${mission.title || ""} ${mission.objective || ""} ${client?.business || ""}`) : "";
  return {
    gateState, gateStateText: formatGateState(gateState, mission.factory),
    plan, planText: formatPlanBlock(plan), design, designGuidance,
    upstreamArtifacts, upstreamContext, teamResponses, teamContext,
    upstreamComplete: upstreamArtifacts.complete !== false,
    upstreamTruncated: Boolean(upstreamArtifacts.truncated),
    upstreamStaleExcludedCount: upstreamArtifacts.staleExcludedCount || 0,
    upstreamOmittedCount: upstreamArtifacts.omittedCount || 0,
    skills, loadedSkills, appBackendGuidance, skillsGuidance: [skillsGuidanceBlock(skills), routedSkillBlock(loadedSkills), designGuidance, appBackendGuidance, intakeText].filter(Boolean).join("\n"),
    factory: f.slug, contract: f.mission, rules: f.rules, lane: mission.lane,
    model: resolveModel(store, { factory: mission.factory, mission }, env),
    title: mission.title, objective: mission.objective,
    context: fresh ? "" : mission.context,
    checkTarget: fresh ? [mission.context, upstreamContext, teamContext].filter(Boolean).join(
      upstreamArtifacts.complete === false
        ? "\n\nVERIFIED UPSTREAM ARTIFACTS TO CHECK — INCOMPLETE/TRUNCATED BODIES, NOT COMPLETE FILES (incl. team responses):\n"
        : "\n\nVERIFIED UPSTREAM ARTIFACTS TO CHECK (incl. team responses):\n") : "",
    client: client ? { name: client.name, business: client.business } : null,
    project: project ? { name: project.name, stage: project.stage } : null,
    checkpoint: mission.checkpoint,
    outputContract: `Reply with ONLY a JSON object: {"status":"done|partial|blocked","summary":"...","artifacts":[{"name":"index.html","content":"FULL artifact body — complete file content, never a placeholder or summary of it","summary":"one line"}],"evidence":["observable proof"],"risks":["..."],"next":"one next step or none","skills_applied":[${skills.map((x) => `{"skill":${JSON.stringify(x.name)},"how":"how this skill changed the output"}`).join(",")}] } — artifacts MUST contain the real deliverable body in content (a full HTML/app file is expected and accepted, up to 200000 characters per artifact; short name-only strings only when there is truly no body). Keep the artifact compact and complete (target under 30000 characters unless the task truly needs more; no filler sections) — speed matters. HTML artifacts MUST be self-contained single files: all CSS in an inline <style> block and all JS in an inline <script> block; NEVER use CDN scripts/styles, Tailwind CDN, Google Fonts, or any external http/https asset (the sandboxed preview blocks them and the page renders unstyled); use system font stacks and inline SVG/data-URI images only. UI NO-COMPROMISE: when a DESIGN RECIPE is injected, ship its WAIS component CSS and w-* classes with real hierarchy, gradients/SVG imagery, hover/focus micro-interactions, 48px tap targets, dark-mode tokens and 390px mobile layout — plain unstyled sections, lorem ipsum, missing viewport/media queries or contrast failures are QA blockers sent back for repair. skills_applied MUST list exactly the injected skills above, each with how it affected the result.`,
  };
}
