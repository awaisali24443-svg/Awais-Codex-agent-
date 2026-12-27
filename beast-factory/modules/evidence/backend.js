// M5 Evidence & Artifact Chaining
import { factoryBySlug, UPSTREAM_DEPENDENCIES, FRESH_CONTEXT_FACTORIES } from "../factories/registry.js";
export { UPSTREAM_DEPENDENCIES };
import { resolveModel } from "../models/backend.js";
import { createHash } from "node:crypto";
import { redactSecrets } from "../security/backend.js";
// BF-11 artifact registry: real versioned records (hash, parent, producer,
// status, capped content) instead of bare strings in evidence.
export const ARTIFACT_CONTENT_CAP = 200_000;
export function registerArtifact(store, { name, content = "", missionId = null, projectId = null, factory = null, producer = null, status = "verify" }) {
  const cleanName = String(name || "artifact").slice(0, 200);
  const cleanContent = String(content ?? "").slice(0, ARTIFACT_CONTENT_CAP);
  const prior = store.all("artifacts", (a) => a.name === cleanName && (a.missionId || null) === missionId)
    .sort((a, b) => (a.version || 1) - (b.version || 1));
  const parent = prior[prior.length - 1] || null;
  return store.insert("artifacts", {
    name: cleanName, content: cleanContent, missionId, projectId, factory, producer, status,
    version: (parent?.version || 0) + 1, parentId: parent?.id || null,
    sha256: createHash("sha256").update(cleanContent).digest("hex"),
    bytes: Buffer.byteLength(cleanContent),
  });
}
export function registerEvidenceArtifacts(store, mission, evidence) {
  return (evidence.artifacts || []).slice(0, 20).map((a) => registerArtifact(store, {
    name: String(a).slice(0, 200), missionId: mission.id, projectId: mission.projectId || null,
    factory: mission.factory, producer: evidence.modelId || evidence.model || mission.factory,
    content: `${a}\n\nSummary: ${evidence.summary || ""}\nEvidence: ${(evidence.evidence || []).join("; ")}`,
  }));
}
export const publicArtifact = ({ content, ...a }) => ({ ...a, hasContent: Boolean(content) });
import { selectSkills, skillsGuidanceBlock } from "../skills/backend.js";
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
  return store.all("missions", (m) => m.projectId === mission.projectId && m.id !== mission.id
      && deps.includes(m.factory) && m.status === "done" && m.evidence)
    .map((m) => ({ factory: m.factory, title: m.title, summary: m.evidence.summary || "",
      artifacts: m.evidence.artifacts || [], evidence: m.evidence.evidence || [], risks: m.evidence.risks || [] }));
}
export function formatUpstreamContext(artifacts) {
  if (!artifacts?.length) return "";
  return artifacts.map((a) => `[${a.factory}] ${a.title}\nSummary: ${a.summary}` +
    (a.artifacts.length ? `\nArtifacts: ${a.artifacts.join("; ")}` : "") +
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
export function buildContextPack(store, mission, env = process.env) {
  const f = factoryBySlug(mission.factory);
  const project = mission.projectId ? store.get("projects", mission.projectId) : null;
  const client = mission.clientId ? store.get("clients", mission.clientId) : null;
  // Fresh-context factories (QA/Security) do NOT receive the writer's
  // reasoning — only the objective and the artifact summary to check.
  const fresh = FRESH_CONTEXT_FACTORIES.includes(mission.factory); // factory data.js freshContext
  const skills = selectSkills(store, mission.factory); // deterministic, no model call
  const upstreamArtifacts = buildUpstreamArtifacts(store, mission);
  const upstreamContext = formatUpstreamContext(upstreamArtifacts);
  const teamResponses = buildTeamResponses(store, mission);
  const teamContext = formatTeamContext(teamResponses);
  const gateState = buildGateState(store, mission, env);
  return {
    gateState, gateStateText: formatGateState(gateState, mission.factory),
    upstreamArtifacts, upstreamContext, teamResponses, teamContext,
    skills, skillsGuidance: skillsGuidanceBlock(skills),
    factory: f.slug, contract: f.mission, rules: f.rules, lane: mission.lane,
    model: resolveModel(store, { factory: mission.factory, mission }, env),
    title: mission.title, objective: mission.objective,
    context: fresh ? "" : mission.context,
    checkTarget: fresh ? [mission.context, upstreamContext, teamContext].filter(Boolean).join("\n\nVERIFIED UPSTREAM ARTIFACTS TO CHECK (incl. team responses):\n") : "",
    client: client ? { name: client.name, business: client.business } : null,
    project: project ? { name: project.name, stage: project.stage } : null,
    checkpoint: mission.checkpoint,
    outputContract: `Reply with ONLY a JSON object: {"status":"done|partial|blocked","summary":"...","artifacts":["..."],"evidence":["observable proof"],"risks":["..."],"next":"one next step or none","skills_applied":[${skills.map((x) => `{"skill":${JSON.stringify(x.name)},"how":"how this skill changed the output"}`).join(",")}] } — skills_applied MUST list exactly the injected skills above, each with how it affected the result.`, 
  };
}
export function validateEvidence(ev, expectedSkills = null) {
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
  capList("artifacts", ev.artifacts, 100, 500);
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
  return `You are the ${pack.factory} factory in Awais Ali's Beast Factory. Main Office (WAIS) dispatched this ONE mission. Do it completely in this one reply — there is no follow-up request.\n${pack.skillsGuidance}\nCONTRACT: ${pack.contract}\nRULES: ${pack.rules.join(" ")}\nMISSION: ${pack.title}\nOBJECTIVE: ${pack.objective}\n${pack.context ? `CONTEXT: ${pack.context}\n` : ""}${pack.upstreamContext && !pack.checkTarget ? `VERIFIED UPSTREAM ARTIFACTS (build on these, do not redo them):\n${pack.upstreamContext}\n` : ""}${pack.teamContext && !pack.checkTarget ? `TEAM RESPONSES (teammates already helped — build on these, do not redo them):\n${pack.teamContext}\n` : ""}${pack.checkTarget ? `CHECK TARGET (fresh-context review): ${pack.checkTarget}\n` : ""}${pack.gateStateText ? `${pack.gateStateText}\n` : ""}${pack.client ? `CLIENT: ${pack.client.name} (${pack.client.business || ""})\n` : ""}${pack.project ? `PROJECT: ${pack.project.name}, stage ${pack.project.stage}\n` : ""}${pack.outputContract}\nReturn ONLY that JSON object — no markdown fence, no prose before or after it.`;
}
