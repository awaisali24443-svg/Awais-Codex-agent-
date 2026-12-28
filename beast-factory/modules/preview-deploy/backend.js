// Preview / export / deploy (sprint 2026-12-28 P1-P3).
// Artifact CONTENT and artifact SUMMARY are separate fields. A
// summary-only artifact has no body: preview/export must say so plainly
// instead of rendering/downloading the summary as if it were the file
// (the 896-byte stub bug). Deploy never invents a live URL: a URL is
// returned only after the GitHub Pages API confirms the site; without a
// token the result is an honest deploy-ready bundle + status/logs.
import { createHash } from "node:crypto";

export const isHtmlName = (name) => /\.html?$/i.test(String(name || ""));
export const looksHtml = (body) => /<!doctype html|<html[\s>]/i.test(String(body || "").slice(0, 2000));
export const artifactKind = (a) => (isHtmlName(a?.name) || looksHtml(a?.content)) ? "html" : "text";
export const hasBody = (a) => typeof a?.content === "string" && a.content.length > 0 && !a.summaryOnly;
export const formatBytes = (n) => {
  const b = Number(n) || 0;
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(2)} MB`;
};
export function exportFilename(a) {
  const safe = String(a?.name || "artifact").replace(/[^\w.-]+/g, "_").slice(0, 80) || "artifact";
  return /\.[a-z0-9]+$/i.test(safe) ? safe : safe + ".txt";
}
// Versions of one artifact lineage (same mission + name), oldest first,
// each with a diff summary vs the previous version.
export function artifactVersions(store, artifact) {
  const all = store.all("artifacts", (x) => x.name === artifact.name
    && (x.missionId || null) === (artifact.missionId || null))
    .sort((x, y) => (x.version || 1) - (y.version || 1));
  return all.map((v, i) => ({
    id: v.id, version: v.version || i + 1, bytes: v.bytes ?? Buffer.byteLength(v.content || ""),
    size: formatBytes(v.bytes ?? Buffer.byteLength(v.content || "")),
    summary: v.summary || "", summaryOnly: !hasBody(v), sha256: v.sha256,
    createdAt: v.createdAt || null,
    diff: i === 0 ? "first version" : diffSummary(all[i - 1].content || "", v.content || ""),
  }));
}
export function diffSummary(before, after) {
  if (before === after) return "no content change";
  const a = String(before).split("\n"), b = String(after).split("\n");
  const setA = new Map(); for (const l of a) setA.set(l, (setA.get(l) || 0) + 1);
  let added = 0; for (const l of b) { const c = setA.get(l) || 0; if (c) setA.set(l, c - 1); else added++; }
  let removed = 0; for (const c of setA.values()) removed += c;
  const dBytes = Buffer.byteLength(after) - Buffer.byteLength(before);
  return `+${added} / -${removed} lines, ${dBytes >= 0 ? "+" : ""}${dBytes} bytes`;
}
// ---- ZIP (stored, no compression lib needed) ------------------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
export function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
export function buildZip(files) { // [{name, content(string|Buffer)}]
  const locals = [], centrals = []; let offset = 0;
  for (const f of files) {
    const name = Buffer.from(String(f.name).replace(/\\/g, "/").replace(/^\/+/, ""), "utf8");
    const data = Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content ?? ""), "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const centralSize = centrals.reduce((s, b) => s + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}
// Export bundle for a mission/project: every artifact WITH a body, plus a
// README manifest. Summary-only artifacts are listed as warnings, never
// exported as stub files.
export function exportBundle(store, { missionId = null, projectId = null } = {}) {
  const arts = store.all("artifacts", (a) =>
    (missionId && a.missionId === missionId) || (projectId && a.projectId === projectId));
  const latest = new Map();
  for (const a of arts) if (!latest.has(a.name) || (a.version || 1) > (latest.get(a.name).version || 1)) latest.set(a.name, a);
  const files = [], warnings = [];
  for (const a of latest.values()) {
    if (hasBody(a)) files.push({ name: exportFilename(a), content: a.content, bytes: Buffer.byteLength(a.content), version: a.version });
    else warnings.push(`${a.name} v${a.version || 1}: summary-only, no file body stored — not exported.`);
  }
  if (!files.some((f) => f.name === "README.md"))
    files.push({ name: "README.md", bytes: 0, version: null, content:
      `# WAIS Studio export\n\nFiles:\n${files.map((f) => `- ${f.name} (${formatBytes(f.bytes)}, v${f.version})`).join("\n") || "- (none)"}\n` +
      (warnings.length ? `\nWarnings:\n${warnings.map((w) => `- ${w}`).join("\n")}\n` : "") });
  for (const f of files) if (!f.bytes) f.bytes = Buffer.byteLength(f.content);
  const zip = buildZip(files);
  return { zip, files: files.map(({ content, ...f }) => f), warnings, bytes: zip.length, size: formatBytes(zip.length) };
}
// ---- deploy ----------------------------------------------------------------
// Records live on store.data.deployments (array; whole-document store).
export const deploymentsOf = (store, artifactId) =>
  (store.data.deployments || []).filter((d) => d.artifactId === artifactId)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
function recordDeploy(store, rec) {
  if (!store.data.deployments) store.data.deployments = [];
  const full = { id: `dep-${createHash("sha256").update(JSON.stringify(rec) + Date.now()).digest("hex").slice(0, 12)}`,
    createdAt: new Date().toISOString(), liveUrl: null, logs: [], ...rec };
  store.data.deployments.push(full);
  if (typeof store.save === "function") store.save();
  return full;
}
// approval MUST be explicit (approved === true) — the UI approval step.
// github: injected client (createRepo/getRepo/upsertFile/enablePages) or
// null when GITHUB_TOKEN is not configured.
export async function deployArtifact(store, artifact, { approved = false, github = null, owner = null } = {}) {
  if (!hasBody(artifact)) {
    const e = new Error("summary-only artifact: no file body to deploy. Re-run the build so a real file is stored.");
    e.statusCode = 400; e.code = "summary_only"; throw e;
  }
  if (approved !== true) {
    const e = new Error("deploy needs the approval step first (approved: true).");
    e.statusCode = 409; e.code = "approval_required"; throw e;
  }
  const logs = [`deploy requested for ${artifact.name} v${artifact.version || 1} (${formatBytes(artifact.bytes)})`];
  if (!github || !owner) {
    logs.push("GITHUB_TOKEN not configured on the server — deploy-ready bundle prepared, nothing published.");
    const bundle = exportBundle(store, { missionId: artifact.missionId, projectId: artifact.projectId });
    return recordDeploy(store, { artifactId: artifact.id, version: artifact.version || 1,
      status: "deploy-ready", target: "github-pages", liveUrl: null, logs,
      bundle: { files: bundle.files, bytes: bundle.bytes, warnings: bundle.warnings },
      note: "Set GITHUB_TOKEN on the server, then Deploy again for a real live URL. No URL is claimed until Pages confirms." });
  }
  const repoName = `wais-preview-${String(artifact.name).replace(/\.[a-z0-9]+$/i, "").replace(/[^\w-]+/g, "-").toLowerCase().slice(0, 40) || "artifact"}`;
  try {
    let repo;
    try { repo = await github.getRepo(owner, repoName); logs.push(`repo ${owner}/${repoName} exists`); }
    catch (e) {
      if (e.githubStatus !== 404) throw e;
      repo = await github.createRepo({ name: repoName, description: "WAIS Studio preview deploy", private: false, autoInit: true });
      logs.push(`created public repo ${owner}/${repoName} (Pages needs public on free plan)`);
    }
    const path = isHtmlName(artifact.name) ? "index.html" : exportFilename(artifact);
    const up = await github.upsertFile(owner, repoName, { path, content: artifact.content,
      message: `WAIS Studio deploy ${artifact.name} v${artifact.version || 1}`, branch: repo.defaultBranch || "main" });
    logs.push(`pushed ${path} commit ${up.commitSha || "?"}`);
    const pages = await github.enablePages(owner, repoName, { branch: repo.defaultBranch || "main", path: "/" });
    const liveUrl = pages.htmlUrl || `https://${owner}.github.io/${repoName}/`;
    logs.push(`GitHub Pages enabled: ${liveUrl} (first build can take a minute)`);
    return recordDeploy(store, { artifactId: artifact.id, version: artifact.version || 1,
      status: "live", target: "github-pages", repo: `${owner}/${repoName}`,
      commitSha: up.commitSha || null, liveUrl, logs });
  } catch (e) {
    logs.push(`deploy failed: ${e.message}`);
    return recordDeploy(store, { artifactId: artifact.id, version: artifact.version || 1,
      status: "failed", target: "github-pages", liveUrl: null, logs, error: e.message });
  }
}
// Rollback = deploy the previous version's body again (same approval rule).
export async function rollbackDeploy(store, artifact, opts = {}) {
  const versions = store.all("artifacts", (x) => x.name === artifact.name
    && (x.missionId || null) === (artifact.missionId || null) && hasBody(x))
    .sort((a, b) => (b.version || 1) - (a.version || 1));
  const prev = versions.find((v) => (v.version || 1) < (artifact.version || 1));
  if (!prev) { const e = new Error("no previous version with a file body to roll back to."); e.statusCode = 409; throw e; }
  const rec = await deployArtifact(store, prev, opts);
  rec.rollbackOf = artifact.id; rec.logs.unshift(`rollback to v${prev.version}`);
  return rec;
}
