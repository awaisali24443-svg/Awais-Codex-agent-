// M5 Evidence & Artifact Chaining
import { createHash } from "node:crypto";
import { isSummaryStub } from "../preview-deploy/backend.js";
import { isBuildRequest } from "../planner/backend.js";
// BF-11 artifact registry: real versioned records (hash, parent, producer,
// status, capped content) instead of bare strings in evidence.
export const ARTIFACT_CONTENT_CAP = 200_000;
// F5 (2026-12-31 Noor Coffee): index.html / index-step2.html /
// qa-report.html were byte-identical 1.7KB. Root cause: dedupe was
// name-scoped only, so the same body under three names registered as
// three "different" artifacts, and a QA step returning a copy of the
// page was stored as the QA report. Integrity rules below: report-role
// artifacts must carry the actual verdict, duplicate bodies across
// names in one evidence batch collapse to one honest artifact, and any
// cross-name duplicate that still registers is flagged, never silent.
export const artifactSha256 = (content) =>
  createHash("sha256").update(String(content ?? "")).digest("hex");
export const isReportArtifactName = (name) =>
  /(^|[-_/ ])(qa|security|test|verification|verify)([-_ ]?report)?\.(html?|md|txt)$/i.test(String(name || ""))
  || /(qa|security|test|verification)[-_ ]report/i.test(String(name || ""));
const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// Honest QA report body built ONLY from recorded evidence (status,
// summary, evidence lines, checked-artifact hashes) — never a copy of
// the page under test, never an invented pass.
export function buildQaReportContent({ name = "qa-report.html", evidence = {}, checkedArtifacts = [] } = {}) {
  const verdict = evidence.status === "done" ? "PASS (evidence status: done)"
    : evidence.status ? `NOT PASSED (evidence status: ${evidence.status})` : "NO VERDICT RECORDED";
  const lines = [
    `QA verdict: ${verdict}`,
    evidence.summary ? `Summary: ${evidence.summary}` : null,
    ...(Array.isArray(evidence.evidence) ? evidence.evidence.map((e) => `Evidence: ${e}`) : []),
    ...(Array.isArray(evidence.risks) && evidence.risks.length
      ? evidence.risks.map((r) => `Risk: ${r}`) : []),
    ...checkedArtifacts.filter((a) => a?.content).map((a) =>
      `Checked artifact: ${a.name} sha256:${artifactSha256(a.content).slice(0, 16)}… ${Buffer.byteLength(String(a.content))} bytes`),
  ].filter(Boolean);
  if (/\.html?$/i.test(name))
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>QA Report</title></head><body><h1>QA Report</h1>${lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("")}</body></html>`;
  return `# QA Report\n\n${lines.join("\n")}\n`;
}
// A report body is a page copy (not a verdict) when it duplicates
// another artifact body, or is a full page with no verdict language.
export function reportBodyIsPageCopy(entry, otherEntries = []) {
  const body = typeof entry?.content === "string" ? entry.content : "";
  if (!body.trim()) return true;
  const sha = artifactSha256(body);
  if (otherEntries.some((o) => o !== entry && typeof o?.content === "string"
      && o.content && artifactSha256(o.content) === sha)) return true;
  return /<html[\s>]/i.test(body) && !/\b(qa verdict|verdict|pass(ed)?|fail(ed)?|defects?|checked artifact)\b/i.test(body.slice(0, 4000));
}
export function registerArtifact(store, { name, content = "", summary = "", missionId = null, projectId = null, factory = null, producer = null, status = "verify", templateFallback = false }) {
  const rawName = String(name || "artifact");
  const cleanName = rawName.slice(0, 200);
  const rawContent = String(content ?? "");
  const rawSummary = String(summary || "");
  // Truncation is never silent: flag + original size ride on the record and
  // surface via publicArtifact / UI. (HTTP create rejects oversize with 400;
  // model evidence over the cap fails validation before registering.)
  const truncated = rawContent.length > ARTIFACT_CONTENT_CAP;
  let cleanContent = rawContent.slice(0, ARTIFACT_CONTENT_CAP);
  let cleanSummary = rawSummary.slice(0, 2000);
  const summaryTruncated = rawSummary.length > 2000;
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
  const sha = artifactSha256(cleanContent);
  // Exact-body dedupe only: a truncated registration's stored prefix can
  // hash-match a DIFFERENT oversize body, and returning the parent would
  // serve that stale prefix as the new artifact. Oversize re-registers
  // create a new (explicitly truncated) version instead.
  if (parent && cleanContent && !truncated && !parent.truncated
      && parent.content === cleanContent && parent.sha256 === sha) {
    // Same body, newer metadata: refresh it so a stale summary/producer
    // is not served as current for this version.
    const patch = {};
    if (cleanSummary && cleanSummary !== parent.summary) patch.summary = cleanSummary;
    if (summaryTruncated && !parent.summaryTruncated)
      Object.assign(patch, { summaryTruncated: true, originalSummaryChars: rawSummary.length });
    if (factory && factory !== parent.factory) patch.factory = factory;
    if (producer && producer !== parent.producer) patch.producer = producer;
    if (Object.keys(patch).length && typeof store.update === "function")
      return store.update("artifacts", parent.id, patch);
    return parent;
  }
  // Cross-name duplicate in the same scope: same bytes, different
  // name/role. Flag it on the record (duplicateOf + integrityWarning)
  // so UI/download/gates never present it as a distinct deliverable.
  const duplicateOf = cleanContent ? store.all("artifacts", (a) => a.name !== cleanName
      && a.sha256 === sha && a.content
      && (missionId ? a.missionId === missionId
        : !a.missionId && (a.projectId || null) === (projectId || null)))[0] || null : null;
  return store.insert("artifacts", {
    ...(duplicateOf ? { duplicateOf: duplicateOf.id, duplicateOfName: duplicateOf.name,
      integrityWarning: `duplicate content: ${cleanName} is byte-identical to ${duplicateOf.name} (sha256 ${sha.slice(0, 16)}…) — not a distinct deliverable` } : {}),
    name: cleanName, content: cleanContent,
    // Sprint P1: summary is its OWN field, never the file body. A
    // summary-only artifact has empty content + summaryOnly, so preview
    // and download say so instead of serving the summary as the file.
    summary: cleanSummary, summaryOnly: !cleanContent,
    ...(templateFallback ? { templateFallback: true } : {}),
    missionId, projectId, factory, producer, status,
    version: (parent?.version || 0) + 1, parentId: parent?.id || null,
    sha256: sha,
    bytes: Buffer.byteLength(cleanContent),
    complete: Boolean(cleanContent) && !truncated,
    ...(truncated ? { truncated: true, originalChars: rawContent.length,
      truncateWarning: `artifact body truncated at ${ARTIFACT_CONTENT_CAP} characters (original ${rawContent.length}) — stored file is incomplete, never serve it as the complete file` } : {}),
    ...(rawName.length > 200 ? { nameTruncated: true, originalNameChars: rawName.length } : {}),
    ...(summaryTruncated ? { summaryTruncated: true, originalSummaryChars: rawSummary.length } : {}),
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
    const rawName = typeof a.name === "string" ? a.name.trim() : "";
    const rawSummary = typeof a.summary === "string" ? a.summary : "";
    return {
      name: (rawName ? rawName.slice(0, 200) : deriveArtifactName(content)),
      ...(rawName.length > 200 ? { nameTruncated: true, originalNameChars: rawName.length } : {}),
      ...(a.templateFallback ? { templateFallback: true } : {}),
      ...(a.owner ? { owner: a.owner } : {}),
      content: content || null,
      summary: rawSummary.slice(0, 500),
      ...(rawSummary.length > 500 ? { summaryTruncated: true, originalSummaryChars: rawSummary.length } : {}),
    };
  }
  return { name: "artifact", content: null, summary: "" };
}
export function registerEvidenceArtifacts(store, mission, evidence) {
  const registered = [], normalized = [], refs = [];
  const allEntries = Array.isArray(evidence.artifacts) ? evidence.artifacts : [];
  const entries = allEntries.slice(0, ARTIFACTS_MAX_ITEMS).map(normalizeArtifactEntry);
  // Overflow past the item cap is explicit, never a silent slice: the
  // omitted entries are named on the evidence and in integrityWarnings.
  const overflow = allEntries.slice(ARTIFACTS_MAX_ITEMS);
  if (overflow.length) {
    const omittedNames = overflow.map((a) => normalizeArtifactEntry(a).name);
    evidence.artifactsTruncated = { shown: ARTIFACTS_MAX_ITEMS, total: allEntries.length,
      omitted: overflow.length, omittedNames };
    evidence.integrityWarnings = [...(evidence.integrityWarnings || []),
      `artifacts[] truncated: showing ${ARTIFACTS_MAX_ITEMS} of ${allEntries.length} entries — ${overflow.length} omitted (${omittedNames.join(", ")}); evidence is NOT the complete artifact set`];
  }
  for (const entry of entries) {
    if (entry.nameTruncated || entry.summaryTruncated)
      evidence.integrityWarnings = [...(evidence.integrityWarnings || []),
        `${entry.name}: ${entry.nameTruncated ? `name truncated from ${entry.originalNameChars} characters` : ""}${entry.nameTruncated && entry.summaryTruncated ? "; " : ""}${entry.summaryTruncated ? `summary truncated from ${entry.originalSummaryChars} characters` : ""}`];
  }
  // F5 integrity pass over the batch before anything registers:
  // 1) report-role artifact carrying a page copy / no verdict gets a
  //    real report body built from this evidence;
  // 2) non-report duplicate bodies under different names collapse to
  //    the first (recorded in evidence.integrityWarnings, not silent).
  const integrityWarnings = [];
  const seenBodySha = new Map();
  const kept = [];
  for (const entry of entries) {
    const reportRole = isReportArtifactName(entry.name)
      || (["qa", "security"].includes(mission?.factory) && /report/i.test(entry.name));
    if (reportRole && reportBodyIsPageCopy(entry, entries)) {
      entry.content = buildQaReportContent({ name: entry.name, evidence,
        checkedArtifacts: entries.filter((o) => o !== entry && !isReportArtifactName(o.name)) });
      entry.summary = entry.summary || `QA report: ${evidence.status || "no verdict"} — ${String(evidence.summary || "").slice(0, 200)}`;
      integrityWarnings.push(`${entry.name}: body was a copy of the page under test (or empty) — replaced with the recorded QA verdict from evidence`);
    }
    const sha = typeof entry.content === "string" && entry.content
      ? artifactSha256(entry.content) : null;
    if (sha && seenBodySha.has(sha) && seenBodySha.get(sha) !== entry.name) {
      integrityWarnings.push(`${entry.name}: duplicate content of ${seenBodySha.get(sha)} (sha256 ${sha.slice(0, 16)}…) — collapsed, not registered as a distinct artifact`);
      continue;
    }
    if (sha) seenBodySha.set(sha, entry.name);
    kept.push(entry);
  }
  if (integrityWarnings.length)
    evidence.integrityWarnings = [...(evidence.integrityWarnings || []), ...integrityWarnings];
  for (const entry of kept) {
    const hasBody = typeof entry.content === "string" && entry.content.length > 0;
    // QA/security are read-only: ANY html they return (index/result/
    // page) is a report, never a new version of the deliverable.
    const owner = entry.owner || mission.factory;
    if (["qa", "security"].includes(owner) && /\.html?$/i.test(entry.name)
        && !isReportArtifactName(entry.name))
      entry.name = `${owner}-report.html`;
    const rec = registerArtifact(store, {
      name: entry.name, missionId: mission.id, projectId: mission.projectId || null,
      factory: owner, producer: evidence.modelId || evidence.model || owner,
      templateFallback: Boolean(entry.templateFallback || evidence.templateFallback),
      // Body artifacts store the EXACT body (download = the real file).
      // Name-only artifacts store NO body (summary separate) — the old
      // summary-wrapper body was the preview/download stub bug.
      content: hasBody ? entry.content : "",
      summary: entry.summary || evidence.summary || "",
    });
    registered.push(rec);
    const summary = entry.summary || String(evidence.summary || "").slice(0, 300);
    refs.push({ id: rec.id, name: rec.name, summary, sha256: rec.sha256, bytes: rec.bytes, version: rec.version,
      truncated: Boolean(rec.truncated), complete: Boolean(rec.content) && !rec.truncated,
      ...(rec.truncated ? { originalChars: rec.originalChars } : {}) });
    if (entry.legacy != null) normalized.push(entry.legacy);
    else {
      const suffix = ` (sha256:${rec.sha256.slice(0, 16)}…, ${rec.bytes} bytes, artifact:${rec.id}${rec.truncated ? `, TRUNCATED — stored prefix only, original ${rec.originalChars} characters, NOT the complete file` : ""})`;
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
  const stub = isSummaryStub({ ...a, content }) || !String(content || "").trim();
  const truncated = Boolean(a.truncated);
  const hasContent = Boolean(content) && !stub;
  return { ...a,
    hasContent,
    // A truncated stored prefix is never "complete", however it is served.
    truncated, complete: hasContent && !truncated,
    ...(truncated ? { originalChars: a.originalChars ?? null,
      truncateWarning: a.truncateWarning
        || `artifact body was truncated at registration${a.originalChars ? ` (original ${a.originalChars} characters)` : ""} — stored file is incomplete, not the complete file` } : {}),
    summaryOnly: stub,
    summary: a.summary || (stub && content ? String(content).slice(0, 2000) : a.summary || ""),
    ...(stub && content && String(content).length > 2000 && !a.summary
      ? { summaryTruncated: true, originalSummaryChars: String(content).length } : {}),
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
