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
export function buildUpstreamArtifacts(store, mission) {
  if (!mission.projectId) return [];
  const deps = UPSTREAM_DEPENDENCIES[mission.factory];
  if (!deps) return [];
  let bodyBudget = 8000; // speed: enough to check, half the prompt // real bodies for QA/Security, capped total
  return store.all("missions", (m) => m.projectId === mission.projectId && m.id !== mission.id
      && deps.includes(m.factory) && m.status === "done" && m.evidence)
    .map((m) => {
      const bodies = [];
      for (const a of store.all("artifacts", (x) => x.missionId === m.id && x.content && !x.summaryOnly)) {
        if (bodyBudget <= 0) break;
        const content = a.content.slice(0, bodyBudget); bodyBudget -= content.length;
        bodies.push({ name: a.name, content, truncated: content.length < a.content.length });
      }
      return { factory: m.factory, title: m.title, summary: m.evidence.summary || "",
        artifacts: m.evidence.artifacts || [], bodies,
        evidence: m.evidence.evidence || [], risks: m.evidence.risks || [] };
    });
}
export function formatUpstreamContext(artifacts) {
  if (!artifacts?.length) return "";
  return artifacts.map((a) => `[${a.factory}] ${a.title}\nSummary: ${a.summary}` +
    (a.artifacts.length ? `\nArtifacts: ${a.artifacts.map((x) => typeof x === "string" ? x : x?.name || "").filter(Boolean).join("; ")}` : "") +
    ((a.bodies || []).length ? `\nArtifact bodies (check THESE, not the summary):\n${a.bodies.map((b) => `--- ${b.name}${b.truncated ? " (truncated)" : ""} ---\n${b.content}`).join("\n")}` : "") +
    (a.evidence.length ? `\nEvidence: ${a.evidence.join("; ")}` : "") +
    (a.risks.length ? `\nRisks: ${a.risks.join("; ")}` : "")).join("\n---\n");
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
  return responses.map((r) => `[team ${r.toFactory}/${r.serviceId}] ${r.summary}` +
    (r.artifacts.length ? `\nArtifacts: ${r.artifacts.join("; ")}` : "") +
    (r.evidence.length ? `\nEvidence: ${r.evidence.join("; ")}` : "")).join("\n---\n");
}

// Recorded gate state injected into EVERY project mission pack
// (2026-12-27 live P1: Deploy worker claimed "awaiting Awais final
// deployment approval" while deploy gate was approved — it was never
// told). Approval is workflow state read from the store, not something
// the model may guess. GitHub configured is boolean only, never token.
export function buildGateState(store, mission, env = process.env) {
  if (!mission.projectId) return null;
  const approved = (gate) => store.all("approvals",
    (a) => a.projectId === mission.projectId && a.gate === gate && a.decision === "approved").length > 0;
  const project = store.get("projects", mission.projectId);
  return { specApproved: approved("spec"), deployApproved: approved("deploy"),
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
  const clip = (v, n) => String(v ?? "").slice(0, n);
  const lines = [
    `PLAN (made before dispatch by ${clip(plan.planner?.used || "planner", 60)}; follow it, you own your steps): ${clip(plan.summary, 2000)}`,
    ...plan.steps.slice(0, 12).map((s, i) =>
      `${s.n || i + 1}. [${clip(s.owner, 60)}] ${clip(s.title, 160)} — ${clip(s.detail, 1200)} (check: ${clip(s.check, 500)})`),
  ];
  if (Array.isArray(plan.checks) && plan.checks.length)
    lines.push(`PLAN ACCEPTANCE CHECKS: ${plan.checks.slice(0, 12).map((c) => clip(c, 500)).join("; ")}`);
  if (Array.isArray(plan.risks) && plan.risks.length)
    lines.push(`PLAN RISKS: ${plan.risks.slice(0, 10).map((r) => clip(r, 500)).join("; ")}`);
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
    skills, loadedSkills, appBackendGuidance, skillsGuidance: [skillsGuidanceBlock(skills), routedSkillBlock(loadedSkills), designGuidance, appBackendGuidance, intakeText].filter(Boolean).join("\n"),
    factory: f.slug, contract: f.mission, rules: f.rules, lane: mission.lane,
    model: resolveModel(store, { factory: mission.factory, mission }, env),
    title: mission.title, objective: mission.objective,
    context: fresh ? "" : mission.context,
    checkTarget: fresh ? [mission.context, upstreamContext, teamContext].filter(Boolean).join("\n\nVERIFIED UPSTREAM ARTIFACTS TO CHECK (incl. team responses):\n") : "",
    client: client ? { name: client.name, business: client.business } : null,
    project: project ? { name: project.name, stage: project.stage } : null,
    checkpoint: mission.checkpoint,
    outputContract: `Reply with ONLY a JSON object: {"status":"done|partial|blocked","summary":"...","artifacts":[{"name":"index.html","content":"FULL artifact body — complete file content, never a placeholder or summary of it","summary":"one line"}],"evidence":["observable proof"],"risks":["..."],"next":"one next step or none","skills_applied":[${skills.map((x) => `{"skill":${JSON.stringify(x.name)},"how":"how this skill changed the output"}`).join(",")}] } — artifacts MUST contain the real deliverable body in content (a full HTML/app file is expected and accepted, up to 200000 characters per artifact; short name-only strings only when there is truly no body). Keep the artifact compact and complete (target under 30000 characters unless the task truly needs more; no filler sections) — speed matters. HTML artifacts MUST be self-contained single files: all CSS in an inline <style> block and all JS in an inline <script> block; NEVER use CDN scripts/styles, Tailwind CDN, Google Fonts, or any external http/https asset (the sandboxed preview blocks them and the page renders unstyled); use system font stacks and inline SVG/data-URI images only. UI NO-COMPROMISE: when a DESIGN RECIPE is injected, ship its WAIS component CSS and w-* classes with real hierarchy, gradients/SVG imagery, hover/focus micro-interactions, 48px tap targets, dark-mode tokens and 390px mobile layout — plain unstyled sections, lorem ipsum, missing viewport/media queries or contrast failures are QA blockers sent back for repair. skills_applied MUST list exactly the injected skills above, each with how it affected the result.`,
  };
}
