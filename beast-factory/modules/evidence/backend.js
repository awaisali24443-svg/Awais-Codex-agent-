// M5 Evidence & Artifact Chaining
import { factoryBySlug, UPSTREAM_DEPENDENCIES, FRESH_CONTEXT_FACTORIES } from "../factories/registry.js";
export { UPSTREAM_DEPENDENCIES };
import { resolveModel } from "../models/backend.js";
import { createHash } from "node:crypto";
import { redactSecrets } from "../security/backend.js";
import { isSummaryStub } from "../preview-deploy/backend.js";
import { isBuildRequest } from "../planner/backend.js";
// BF-11 artifact registry: real versioned records (hash, parent, producer,
// status, capped content) instead of bare strings in evidence.
export const ARTIFACT_CONTENT_CAP = 200_000;
export function registerArtifact(store, { name, content = "", summary = "", missionId = null, projectId = null, factory = null, producer = null, status = "verify" }) {
  const cleanName = String(name || "artifact").slice(0, 200);
  const rawContent = String(content ?? "");
  // Truncation is never silent: flag + original size ride on the record and
  // surface via publicArtifact / UI. (HTTP create rejects oversize with 400;
  // model evidence over the cap fails validation before registering.)
  const truncated = rawContent.length > ARTIFACT_CONTENT_CAP;
  let cleanContent = rawContent.slice(0, ARTIFACT_CONTENT_CAP);
  let cleanSummary = String(summary || "").slice(0, 2000);
  // Never store prose as an .html body (legacy 896-byte stub): move it to
  // summary, leave content empty, flag summary-only honestly.
  if (cleanContent && isSummaryStub({ name: cleanName, content: cleanContent })) {
    if (!cleanSummary) cleanSummary = cleanContent.slice(0, 2000);
    cleanContent = "";
  }
  // Lineage scope: mission artifacts version within their mission;
  // manual/project artifacts within their project (missionId null for
  // all of them previously conflated unrelated projects' index.html).
  const prior = store.all("artifacts", (a) => a.name === cleanName
      && (missionId ? a.missionId === missionId
        : !a.missionId && (a.projectId || null) === (projectId || null)))
    .sort((a, b) => (a.version || 1) - (b.version || 1)
      || String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  const parent = prior[prior.length - 1] || null;
  // Identical re-register (repair rerun / duplicate evidence entry) is
  // the same version, not a new one.
  const sha = createHash("sha256").update(cleanContent).digest("hex");
  if (parent && cleanContent && parent.sha256 === sha) return parent;
  return store.insert("artifacts", {
    name: cleanName, content: cleanContent,
    // Sprint P1: summary is its OWN field, never the file body. A
    // summary-only artifact has empty content + summaryOnly, so preview
    // and download say so instead of serving the summary as the file.
    summary: cleanSummary, summaryOnly: !cleanContent,
    missionId, projectId, factory, producer, status,
    version: (parent?.version || 0) + 1, parentId: parent?.id || null,
    sha256: sha,
    bytes: Buffer.byteLength(cleanContent),
    ...(truncated ? { truncated: true, originalChars: rawContent.length,
      truncateWarning: `artifact body truncated at ${ARTIFACT_CONTENT_CAP} characters (original ${rawContent.length}) — stored file is incomplete` } : {}),
  });
}
// Audit fix (2026-12-28): a full HTML/app artifact is thousands of chars —
// the old 500-char artifacts cap rejected exactly the deliverable a build
// mission exists to produce. Artifact BODIES now live in the registry
// (exact content, capped 200k, downloadable); evidence keeps only
// name + summary + sha (legacy string shape, so UI/pipeline/handover
// consumers keep working) plus evidence.artifactRefs for download links.
// Entries may be short strings (legacy), long strings (the body itself),
// or structured {name, content, summary?}.
export const ARTIFACTS_MAX_ITEMS = 20;
export function deriveArtifactName(content) {
  const s = String(content || "").trimStart();
  if (/^<!doctype\s+html/i.test(s) || /^<html[\s>]/i.test(s)) return "index.html";
  if (/^[[{]/.test(s)) return "artifact.json";
  if (/^#{1,6}\s/.test(s)) return "artifact.md";
  if (/\b(function|const|let|var|import|export)\b/.test(s) && /[;{}]/.test(s)) return "artifact.js";
  return "artifact.txt";
}
export function normalizeArtifactEntry(a) {
  if (typeof a === "string") {
    if (a.length <= 500) return { name: a.slice(0, 200), content: null, summary: "", legacy: a };
    // "index.html\n<!doctype html>..." — filename line, then the body.
    const nl = a.indexOf("\n");
    const first = nl > 0 ? a.slice(0, nl).trim() : "";
    if (/^[\w][\w.-]{0,79}\.[a-z0-9]{1,10}$/i.test(first) && a.slice(nl + 1).trim())
      return { name: first, content: a.slice(nl + 1), summary: "" };
    return { name: deriveArtifactName(a), content: a, summary: "" };
  }
  if (a && typeof a === "object") {
    const content = typeof a.content === "string" ? a.content : "";
    return {
      name: (typeof a.name === "string" && a.name.trim() ? a.name.trim().slice(0, 200) : deriveArtifactName(content)),
      content: content || null,
      summary: typeof a.summary === "string" ? a.summary.slice(0, 500) : "",
    };
  }
  return { name: "artifact", content: null, summary: "" };
}
export function registerEvidenceArtifacts(store, mission, evidence) {
  const registered = [], normalized = [], refs = [];
  for (const a of (evidence.artifacts || []).slice(0, ARTIFACTS_MAX_ITEMS)) {
    const entry = normalizeArtifactEntry(a);
    const hasBody = typeof entry.content === "string" && entry.content.length > 0;
    const rec = registerArtifact(store, {
      name: entry.name, missionId: mission.id, projectId: mission.projectId || null,
      factory: mission.factory, producer: evidence.modelId || evidence.model || mission.factory,
      // Body artifacts store the EXACT body (download = the real file).
      // Name-only artifacts store NO body (summary separate) — the old
      // summary-wrapper body was the preview/download stub bug.
      content: hasBody ? entry.content : "",
      summary: entry.summary || evidence.summary || "",
    });
    registered.push(rec);
    const summary = entry.summary || String(evidence.summary || "").slice(0, 300);
    refs.push({ id: rec.id, name: rec.name, summary, sha256: rec.sha256, bytes: rec.bytes, version: rec.version });
    if (entry.legacy != null) normalized.push(entry.legacy);
    else {
      const suffix = ` (sha256:${rec.sha256.slice(0, 16)}…, ${rec.bytes} bytes, artifact:${rec.id})`;
      const head = `${rec.name} — ${summary}`.slice(0, Math.max(0, 500 - suffix.length));
      normalized.push(head + suffix);
    }
  }
  // finishEvidence stores this same evidence object on the mission next,
  // so normalizing here keeps full bodies OUT of mission.evidence/state.
  evidence.artifacts = normalized;
  evidence.artifactRefs = refs;
  return registered;
}
export const publicArtifact = ({ content, ...a }) => {
  const stub = isSummaryStub({ ...a, content });
  return { ...a,
    hasContent: Boolean(content) && !stub,
    summaryOnly: stub,
    summary: a.summary || (stub && content ? String(content).slice(0, 2000) : a.summary || ""),
    bytes: a.bytes ?? Buffer.byteLength(content || "") };
};
// Salvage a real HTML document the model emitted outside the artifact
// content field (summary/evidence prose, raw reply around the JSON).
// Only a complete <html>...</html> document counts — never invent a body.
export function extractHtmlBody(text) {
  const s = String(text || "");
  const start = s.search(/<!doctype\s+html|<html[\s>]/i);
  if (start < 0) return null;
  const end = s.toLowerCase().lastIndexOf("</html>");
  if (end <= start) return null;
  const html = s.slice(start, end + "</html>".length).trim();
  return html.length >= 200 ? html : null;
}
export function artifactHasRealBody(a) {
  const entry = normalizeArtifactEntry(a);
  return typeof entry.content === "string" && entry.content.trim().length > 0
    && !isSummaryStub({ name: entry.name, content: entry.content });
}
export function salvageArtifactBodies(evidence, rawText = null) {
  if (!evidence || !Array.isArray(evidence.artifacts)) return evidence;
  if (evidence.artifacts.some(artifactHasRealBody)) return evidence;
  const candidates = [rawText, evidence.summary, ...(evidence.evidence || []),
    ...evidence.artifacts.map((a) => typeof a === "string" ? a : a?.content || a?.summary || "")];
  for (const c of candidates) {
    const html = extractHtmlBody(c);
    if (html) {
      evidence.artifacts = [{ name: "index.html", content: html,
        summary: String(evidence.summary || "Built page").slice(0, 500) },
        ...evidence.artifacts.filter((a) => normalizeArtifactEntry(a).name !== "index.html")];
      evidence.artifactBodySalvaged = true;
      return evidence;
    }
  }
  return evidence;
}
// Build deliverable gate: a build mission may not claim "done" with only
// a name/summary artifact. That is exactly how a 26,775-byte claim became
// an 896-byte stub in verify. Blocked (repair path) instead of verify.
export function deliverableErrors(mission, evidence) {
  if (!mission || !evidence || !["done", "partial"].includes(evidence.status)) return [];
  const build = isBuildRequest(mission.objective) || isBuildRequest(mission.title)
    || (mission.factory === "code" && /\b(landing page|website|web ?app|html|page)\b/i.test(`${mission.title} ${mission.objective}`));
  if (!build) return [];
  const arts = Array.isArray(evidence.artifacts) ? evidence.artifacts : [];
  // Partial build with ZERO artifacts is not a partial deliverable — it is
  // no deliverable. Blocked (repair path), never verify.
  if (evidence.status === "partial" && arts.length === 0)
    return ["partial build deliverable missing: status partial but artifacts[] is empty — a build mission must return at least the real file body built so far, or status blocked naming what is missing"];
  if (evidence.status === "partial") return [];
  if (arts.some(artifactHasRealBody)) return [];
  return ["build deliverable missing: status done but no artifact contains the real file body (only name/summary). Return artifacts:[{name:\"index.html\",content:\"FULL HTML\",summary:\"...\"}] — a summary claiming bytes is not the deliverable"];
}
import { selectSkills, skillsGuidanceBlock } from "../skills/backend.js";
import { routeSkillsForTask, skillGuidanceBlock as routedSkillBlock } from "../skill-loader/backend.js";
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
  return {
    gateState, gateStateText: formatGateState(gateState, mission.factory),
    plan, planText: formatPlanBlock(plan),
    upstreamArtifacts, upstreamContext, teamResponses, teamContext,
    skills, loadedSkills, skillsGuidance: [skillsGuidanceBlock(skills), routedSkillBlock(loadedSkills)].filter(Boolean).join("\n"),
    factory: f.slug, contract: f.mission, rules: f.rules, lane: mission.lane,
    model: resolveModel(store, { factory: mission.factory, mission }, env),
    title: mission.title, objective: mission.objective,
    context: fresh ? "" : mission.context,
    checkTarget: fresh ? [mission.context, upstreamContext, teamContext].filter(Boolean).join("\n\nVERIFIED UPSTREAM ARTIFACTS TO CHECK (incl. team responses):\n") : "",
    client: client ? { name: client.name, business: client.business } : null,
    project: project ? { name: project.name, stage: project.stage } : null,
    checkpoint: mission.checkpoint,
    outputContract: `Reply with ONLY a JSON object: {"status":"done|partial|blocked","summary":"...","artifacts":[{"name":"index.html","content":"FULL artifact body — complete file content, never a placeholder or summary of it","summary":"one line"}],"evidence":["observable proof"],"risks":["..."],"next":"one next step or none","skills_applied":[${skills.map((x) => `{"skill":${JSON.stringify(x.name)},"how":"how this skill changed the output"}`).join(",")}] } — artifacts MUST contain the real deliverable body in content (a full HTML/app file is expected and accepted, up to 200000 characters per artifact; short name-only strings only when there is truly no body). Keep the artifact compact and complete (target under 30000 characters unless the task truly needs more; no filler sections) — speed matters. skills_applied MUST list exactly the injected skills above, each with how it affected the result.`,
  };
}
// Coerce mechanical model slips instead of burning a whole repair round
// (live 2026-12-30: Design step died twice on evidence shape, ~minutes
// each). Only shape is fixed, never content: missing arrays default,
// skills_applied rebuilt from the injected set with the omission recorded,
// over-long summary/entries clipped to contract caps. Deliverable gate
// and status/summary truth still decide done vs blocked.
export function normalizeEvidence(ev, expectedSkills = []) {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return ev;
  const notes = [];
  if (!Array.isArray(ev.artifacts)) { ev.artifacts = ev.artifacts ? [ev.artifacts] : []; notes.push("artifacts coerced to array"); }
  if (!Array.isArray(ev.evidence) || !ev.evidence.length) { ev.evidence = [String(ev.summary || "model returned no evidence list").slice(0, 1000)]; notes.push("evidence[] defaulted from summary"); }
  ev.evidence = ev.evidence.map((x) => String(x?.text || x?.summary || x || "").slice(0, 1000)).filter(Boolean);
  if (!Array.isArray(ev.risks)) { ev.risks = ev.risks ? [String(ev.risks).slice(0,500)] : []; notes.push("risks coerced"); }
  ev.risks = ev.risks.map((x) => String(x?.text || x || "").slice(0, 500)).filter(Boolean);
  if (typeof ev.summary === "string" && ev.summary.length > 8000) { ev.summary = ev.summary.slice(0, 8000); notes.push("summary clipped to 8000"); }
  if (ev.next != null && typeof ev.next !== "string") ev.next = String(ev.next).slice(0, 1000);
  const want = (expectedSkills || []).map((x) => x.name || x).filter(Boolean);
  const got = Array.isArray(ev.skills_applied) ? ev.skills_applied : [];
  const byName = new Map(got.filter((x) => x?.skill).map((x) => [x.skill, x]));
  if (want.length && (got.length !== want.length || want.some((n) => !byName.get(n)?.how))) {
    ev.skills_applied = want.map((n) => ({ skill: n, how: String(byName.get(n)?.how || "injected skill; model did not report how it was applied (recorded, not invented)").slice(0, 1000) }));
    notes.push("skills_applied rebuilt from injected set");
  }
  if (notes.length) ev.normalized = notes;
  return ev;
}
// Gemini structured-output schema: shape enforced by the API, not hoped
// for in prose. Artifact content stays a string field (real body).
export const EVIDENCE_SCHEMA = Object.freeze({ type: "OBJECT", properties: {
  status: { type: "STRING", enum: ["done", "partial", "blocked"] },
  summary: { type: "STRING" },
  artifacts: { type: "ARRAY", items: { type: "OBJECT", properties: {
    name: { type: "STRING" }, content: { type: "STRING" }, summary: { type: "STRING" } },
    required: ["name", "content"] } },
  evidence: { type: "ARRAY", items: { type: "STRING" } },
  risks: { type: "ARRAY", items: { type: "STRING" } },
  next: { type: "STRING" },
  skills_applied: { type: "ARRAY", items: { type: "OBJECT", properties: {
    skill: { type: "STRING" }, how: { type: "STRING" } }, required: ["skill", "how"] } },
}, required: ["status", "summary", "artifacts", "evidence", "risks", "next", "skills_applied"] });
export function validateEvidence(ev, expectedSkills = null, mission = null) {
  const errors = [];
  if (!ev || typeof ev !== "object") return { ok: false, errors: ["evidence is not an object"] };
  if (!["done", "partial", "blocked"].includes(ev.status)) errors.push("status must be done|partial|blocked");
  if (typeof ev.summary !== "string" || !ev.summary.trim()) errors.push("summary is required");
  // Caps (hardening): oversize evidence is rejected with a clear error,
  // never silently truncated into the store / state document.
  if (typeof ev.summary === "string" && ev.summary.length > 8000) errors.push("summary too long (max 8000 characters)");
  if (!Array.isArray(ev.evidence) || ev.evidence.length === 0) errors.push("evidence[] must contain at least one observable proof");
  if (!Array.isArray(ev.artifacts)) errors.push("artifacts[] is required");
  if (!Array.isArray(ev.risks)) errors.push("risks[] is required");
  const capList = (name, list, maxItems, maxChars) => {
    if (!Array.isArray(list)) return;
    if (list.length > maxItems) errors.push(`${name}[] too many items (max ${maxItems})`);
    for (const x of list) {
      if (typeof x !== "string") { errors.push(`${name}[] entries must be text`); break; }
      if (x.length > maxChars) { errors.push(`${name}[] entry too long (max ${maxChars} characters)`); break; }
    }
  };
  // Artifacts (audit fix 2026-12-28): full bodies are welcome — a long
  // string IS the artifact, or {name, content, summary?}. Bodies are
  // capped at the registry cap (200k) and stored separately by
  // registerEvidenceArtifacts; summary fields stay capped. The old
  // 500-char cap rejected full HTML deliverables outright.
  if (Array.isArray(ev.artifacts)) {
    if (ev.artifacts.length > ARTIFACTS_MAX_ITEMS)
      errors.push(`artifacts[] too many items (max ${ARTIFACTS_MAX_ITEMS})`);
    for (const a of ev.artifacts) {
      if (typeof a === "string") {
        if (a.length > ARTIFACT_CONTENT_CAP) { errors.push(`artifacts[] entry too long (max ${ARTIFACT_CONTENT_CAP} characters)`); break; }
      } else if (a && typeof a === "object" && !Array.isArray(a)) {
        if (a.name != null && (typeof a.name !== "string" || a.name.length > 200)) { errors.push("artifacts[] name must be text (max 200 characters)"); break; }
        if (a.content != null && typeof a.content !== "string") { errors.push("artifacts[] content must be text"); break; }
        if (typeof a.content === "string" && a.content.length > ARTIFACT_CONTENT_CAP) { errors.push(`artifacts[] content too long (max ${ARTIFACT_CONTENT_CAP} characters)`); break; }
        if (a.summary != null && (typeof a.summary !== "string" || a.summary.length > 500)) { errors.push("artifacts[] summary must be text (max 500 characters)"); break; }
        if (!String(a.name || "").trim() && !String(a.content || "").trim()) { errors.push("artifacts[] entry needs a name or content"); break; }
      } else { errors.push("artifacts[] entries must be text or {name, content}"); break; }
    }
  }
  capList("evidence", ev.evidence, 100, 1000);
  capList("risks", ev.risks, 50, 500);
  if (ev.next != null && (typeof ev.next !== "string" || ev.next.length > 1000)) errors.push("next must be text (max 1000 characters)");
  // Skills applied must be reported and must match the injected set exactly.
  // Edge: user rejected every starter and adopted none -> injected set is
  // empty, so an empty skills_applied is the honest match (previously every
  // such mission blocked forever on a requirement it could not satisfy).
  if (!Array.isArray(ev.skills_applied) || (ev.skills_applied.length === 0 && !(Array.isArray(expectedSkills) && expectedSkills.length === 0))) {
    errors.push("skills_applied[] is required: report which injected skills were used and how");
  } else {
    if (ev.skills_applied.length > 50) errors.push("skills_applied[] too many items (max 50)");
    for (const x of ev.skills_applied) {
      if (typeof x?.skill !== "string" || !x.skill.trim()) errors.push("skills_applied entry missing skill name");
      else if (x.skill.length > 200) errors.push("skills_applied skill name too long (max 200 characters)");
      else if (typeof x?.how !== "string" || !x.how.trim()) errors.push(`skills_applied "${x.skill}" missing how it affected the output`);
      else if (x.how.length > 1000) errors.push(`skills_applied "${x.skill}" how too long (max 1000 characters)`);
    }
    if (expectedSkills) {
      const want = expectedSkills.map((x) => x.name).sort();
      const got = ev.skills_applied.map((x) => x.skill).sort();
      if (JSON.stringify(want) !== JSON.stringify(got))
        errors.push(`skills_applied must match injected skills exactly (injected: ${want.join(", ")}; reported: ${got.join(", ") || "none"})`);
    }
  }
  errors.push(...deliverableErrors(mission, ev));
  return { ok: errors.length === 0, errors };
}
// Repair only mechanical JSON damage a model commonly produces: trailing
// commas before } / ] and raw control characters inside strings. This never
// invents missing fields or closes a truncated object — validateEvidence
// still decides whether the parsed object is acceptable evidence.
function repairJsonCandidate(s) {
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) { out += c; esc = false; continue; }
      if (c === "\\") { out += c; esc = true; continue; }
      if (c === '"') { out += c; inStr = false; continue; }
      if (c === "\n") { out += "\\n"; continue; }
      if (c === "\r") { out += "\\r"; continue; }
      if (c === "\t") { out += "\\t"; continue; }
      if (c.charCodeAt(0) < 0x20) { out += `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`; continue; }
      out += c; continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === ",") {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === "}" || s[j] === "]") continue; // trailing comma: drop it
    }
    out += c;
  }
  return out;
}
function tryParseObject(s) {
  for (const candidate of [s, repairJsonCandidate(s)]) {
    try {
      const v = JSON.parse(candidate);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {}
  }
  return null;
}
export function parseEvidence(text) {
  const s = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!s) return null;
  const whole = tryParseObject(s.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim());
  if (whole) return whole;
  // Extract balanced JSON objects from surrounding prose / code fences.
  // Try every "{" start in order: an example object in the prose must not
  // hide the real evidence object after it, and trailing prose containing
  // } must not break the scan. Prefer the first evidence-shaped object
  // (has a status); otherwise return the first object found and let
  // validateEvidence reject it honestly.
  const parsed = [];
  for (let start = s.indexOf("{"); start >= 0; start = s.indexOf("{", start + 1)) {
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (esc) { esc = false; continue; }
      if (c === "\\" && inStr) { esc = true; continue; }
      if (c === '"') inStr = !inStr;
      else if (!inStr && c === "{") depth++;
      else if (!inStr && c === "}" && --depth === 0) { end = i; break; }
    }
    if (end < 0) continue; // truncated from here: never invent the rest
    const obj = tryParseObject(s.slice(start, end + 1));
    if (obj) {
      if (["done", "partial", "blocked"].includes(obj.status)) return obj;
      parsed.push(obj);
    }
  }
  return parsed[0] || null;
}
// First ~300 chars of a raw model reply for the blocked reason, so a bad
// reply is diagnosable from the mission card. Sanitized: the API key (exact
// value and key-shaped strings) and control characters never reach the UI.
export function rawReplySnippet(text, apiKey = "") {
  let s = redactSecrets(String(text || ""), [apiKey]);
  s = s
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "(empty reply)";
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}
export function buildPrompt(pack) {
  return `You are the ${pack.factory} factory in Awais Ali's Beast Factory. Main Office (WAIS) dispatched this ONE mission. Do it completely in this one reply — there is no follow-up request.\n${pack.skillsGuidance}\nCONTRACT: ${pack.contract}\nRULES: ${pack.rules.join(" ")}\nMISSION: ${pack.title}\nOBJECTIVE: ${pack.objective}\n${pack.planText ? `${pack.planText}\n` : ""}${pack.context ? `CONTEXT: ${pack.context}\n` : ""}${pack.upstreamContext && !pack.checkTarget ? `VERIFIED UPSTREAM ARTIFACTS (build on these, do not redo them):\n${pack.upstreamContext}\n` : ""}${pack.teamContext && !pack.checkTarget ? `TEAM RESPONSES (teammates already helped — build on these, do not redo them):\n${pack.teamContext}\n` : ""}${pack.checkTarget ? `CHECK TARGET (fresh-context review): ${pack.checkTarget}\n` : ""}${pack.gateStateText ? `${pack.gateStateText}\n` : ""}${pack.client ? `CLIENT: ${pack.client.name} (${pack.client.business || ""})\n` : ""}${pack.project ? `PROJECT: ${pack.project.name}, stage ${pack.project.stage}\n` : ""}${pack.outputContract}\nReturn ONLY that JSON object — no markdown fence, no prose before or after it.`;
}
