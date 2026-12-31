// Evidence normalize/validate/parse + prompt (split from backend.js; backend.js re-exports).
import { redactSecrets } from "../security/backend.js";
import { ARTIFACT_CONTENT_CAP, ARTIFACTS_MAX_ITEMS, deliverableErrors } from "./artifacts.js";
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
  // Every clip is recorded (notes + truncatedFields): truncated evidence
  // must never read as the complete original.
  const truncatedFields = [];
  const clipField = (field, value, cap) => {
    const s = String(value ?? "");
    if (s.length > cap) { truncatedFields.push(field);
      notes.push(`${field} truncated: showing ${cap} of ${s.length} characters — ${s.length - cap} omitted, not complete`); }
    return s.slice(0, cap);
  };
  const clipEntries = (field, list, cap) => {
    let clipped = 0, original = 0;
    const out = list.map((x) => { const s = String(x?.text || x?.summary || x || "");
      if (s.length > cap) { clipped++; original = Math.max(original, s.length); }
      return s.slice(0, cap); }).filter(Boolean);
    if (clipped) { truncatedFields.push(field);
      notes.push(`${field}[] truncated: ${clipped} entr${clipped === 1 ? "y" : "ies"} clipped to ${cap} characters (longest original ${original}) — not complete`); }
    return out;
  };
  if (!Array.isArray(ev.evidence) || !ev.evidence.length) { ev.evidence = [clipField("evidence[0]", ev.summary || "model returned no evidence list", 1000)]; notes.push("evidence[] defaulted from summary"); }
  ev.evidence = clipEntries("evidence", ev.evidence, 1000);
  if (!Array.isArray(ev.risks)) { ev.risks = ev.risks ? [clipField("risks[0]", ev.risks, 500)] : []; notes.push("risks coerced"); }
  ev.risks = clipEntries("risks", ev.risks, 500);
  if (typeof ev.summary === "string" && ev.summary.length > 8000) ev.summary = clipField("summary", ev.summary, 8000);
  if (ev.next != null && typeof ev.next !== "string") ev.next = clipField("next", ev.next, 1000);
  else if (typeof ev.next === "string" && ev.next.length > 1000) ev.next = clipField("next", ev.next, 1000);
  const want = (expectedSkills || []).map((x) => x.name || x).filter(Boolean);
  const got = Array.isArray(ev.skills_applied) ? ev.skills_applied : [];
  const byName = new Map(got.filter((x) => x?.skill).map((x) => [x.skill, x]));
  if (want.length && (got.length !== want.length || want.some((n) => !byName.get(n)?.how))) {
    ev.skills_applied = want.map((n) => ({ skill: n, how: clipField(`skills_applied[${n}].how`, byName.get(n)?.how || "injected skill; model did not report how it was applied (recorded, not invented)", 1000) }));
    notes.push("skills_applied rebuilt from injected set");
  }
  if (truncatedFields.length) ev.truncatedFields = [...new Set(truncatedFields)];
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
  return `You are the ${pack.factory} factory in Awais Ali's Beast Factory. Main Office (WAIS) dispatched this ONE mission. Do it completely in this one reply — there is no follow-up request.\n${pack.skillsGuidance}\nCONTRACT: ${pack.contract}\nRULES: ${pack.rules.join(" ")}\nMISSION: ${pack.title}\nOBJECTIVE: ${pack.objective}\n${pack.planText ? `${pack.planText}\n` : ""}${pack.context ? `CONTEXT: ${pack.context}\n` : ""}${pack.upstreamContext && !pack.checkTarget ? `${pack.upstreamComplete === false || pack.upstreamTruncated ? "VERIFIED UPSTREAM ARTIFACTS — INCOMPLETE/TRUNCATED BODIES (build on what is shown, do not redo it, and do not claim the unseen remainder is complete):" : "VERIFIED UPSTREAM ARTIFACTS (build on these, do not redo them):"}\n${pack.upstreamContext}\n` : ""}${pack.teamContext && !pack.checkTarget ? `TEAM RESPONSES (teammates already helped — build on these, do not redo them):\n${pack.teamContext}\n` : ""}${pack.checkTarget ? `CHECK TARGET (fresh-context review): ${pack.checkTarget}\n` : ""}${pack.gateStateText ? `${pack.gateStateText}\n` : ""}${pack.client ? `CLIENT: ${pack.client.name} (${pack.client.business || ""})\n` : ""}${pack.project ? `PROJECT: ${pack.project.name}, stage ${pack.project.stage}\n` : ""}${pack.outputContract}\nReturn ONLY that JSON object — no markdown fence, no prose before or after it.`;
}
