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
// Legacy stub (pre-sprint v7, 896 bytes): prose summary was stored AS
// content of an .html artifact. An HTML-named artifact whose content is
// not HTML is summary-only, whatever summaryOnly says — preview/download
// must refuse it instead of rendering prose as the page.
export const isSummaryStub = (a) => Boolean(a?.summaryOnly) || !String(a?.content || "").trim()
  || (isHtmlName(a?.name) && !looksHtml(a.content) && !/<(body|main|section|div|h1)[\s>]/i.test(String(a.content || "")));
export const hasBody = (a) => typeof a?.content === "string" && a.content.length > 0 && !isSummaryStub(a);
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
// Same lineage scope as registerArtifact: mission, else project.
export const sameLineage = (x, artifact) => x.name === artifact.name
  && (artifact.missionId ? x.missionId === artifact.missionId
    : !x.missionId && (x.projectId || null) === (artifact.projectId || null));
// Stable lineage identity: same mission/project + name across versions.
// Gives Replit-style URLs: /app/<key> = latest deployed-or-newest body,
// /app/<key>/v/<n> = immutable exact version. Key is a hash, never raw ids.
export const lineageKey = (a) => createHash("sha256")
  .update(`${a?.missionId || a?.projectId || "solo"}|${a?.name || ""}`).digest("hex").slice(0, 16);
export const stablePath = (a) => `/app/${lineageKey(a)}`;
export const versionPath = (a) => `/app/${lineageKey(a)}/v/${a?.version || 1}`;
export function resolveLineage(store, key, version = null) {
  const all = store.all("artifacts", (x) => lineageKey(x) === key && hasBody(x))
    .sort((x, y) => (y.version || 1) - (x.version || 1)
      || String(y.createdAt || "").localeCompare(String(x.createdAt || "")));
  if (!all.length) return null;
  if (version != null) return all.find((x) => (x.version || 1) === Number(version)) || null;
  // Stable URL serves latest DEPLOYED version when one exists (deploy is
  // the publish act); otherwise newest body, labelled by caller header.
  const deployedIds = new Set((store.data.deployments || [])
    .filter((d) => d.status === "live" && d.liveUrl).map((d) => d.artifactId));
  return all.find((x) => deployedIds.has(x.id)) || all[0];
}
export function artifactVersions(store, artifact) {
  const all = store.all("artifacts", (x) => sameLineage(x, artifact))
    .sort((x, y) => (x.version || 1) - (y.version || 1)
      || String(x.createdAt || "").localeCompare(String(y.createdAt || "")));
  return all.map((v, i) => ({
    id: v.id, version: v.version || i + 1, bytes: v.bytes ?? Buffer.byteLength(v.content || ""),
    size: formatBytes(v.bytes ?? Buffer.byteLength(v.content || "")),
    summary: v.summary || "", summaryOnly: !hasBody(v), sha256: v.sha256,
    previewPath: hasBody(v) ? `/preview/${v.id}` : null,
    stablePath: stablePath(v), versionPath: hasBody(v) ? versionPath(v) : null,
    deployment: (() => { const d = deploymentsOf(store, v.id).find((x) => x.liveUrl) || deploymentsOf(store, v.id)[0] || null;
      return d ? { status: d.status, liveUrl: d.liveUrl || null, stableUrl: d.stableUrl || null, createdAt: d.createdAt || null } : null; })(),
    isPublished: (() => { const ids = new Set(all.map((x) => x.id));
      const latest = (store.data.deployments || []).map((d, i) => [d, i])
        .filter(([d]) => ids.has(d.artifactId) && d.status === "live" && d.liveUrl)
        .sort((x, y) => String(y[0].createdAt).localeCompare(String(x[0].createdAt)) || y[1] - x[1])[0]?.[0];
      return Boolean(latest && latest.artifactId === v.id); })(),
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
    const name = Buffer.from(String(f.name).replace(/\\/g, "/").split("/")
      .filter((seg) => seg && seg !== "." && seg !== "..").join("/") || "artifact.txt", "utf8");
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
export function exportBundle(store, { missionId = null, projectId = null, artifactId = null } = {}) {
  const arts = store.all("artifacts", (a) =>
    (artifactId && a.id === artifactId)
    || (missionId && a.missionId === missionId) || (projectId && a.projectId === projectId));
  // Latest version WITH a body per name wins; a newer summary-only version
  // is a warning, never a reason to export a stub or drop the real file.
  const byName = new Map();
  for (const a of arts) { if (!byName.has(a.name)) byName.set(a.name, []); byName.get(a.name).push(a); }
  const files = [], warnings = [], usedNames = new Set();
  for (const [name, versions] of byName) {
    const sorted = [...versions].sort((x, y) => (y.version || 1) - (x.version || 1));
    const a = sorted.find(hasBody);
    if (!a) { warnings.push(`${name} v${sorted[0].version || 1}: summary-only, no file body stored — not exported.`); continue; }
    if ((sorted[0].version || 1) > (a.version || 1))
      warnings.push(`${name}: newest v${sorted[0].version} is summary-only — exported v${a.version || 1} with a real body instead.`);
    // Filename collision after sanitizing ("a b.txt" vs "a_b.txt", or an
    // artifact literally named README.md): disambiguate, never overwrite
    // silently inside the ZIP.
    let fileName = exportFilename(a);
    if (usedNames.has(fileName.toLowerCase())) {
      const dot = fileName.lastIndexOf(".");
      const stem = dot > 0 ? fileName.slice(0, dot) : fileName, ext = dot > 0 ? fileName.slice(dot) : "";
      let n = 2; while (usedNames.has(`${stem}-${n}${ext}`.toLowerCase())) n++;
      warnings.push(`${name}: export filename ${fileName} already used in this bundle — exported as ${stem}-${n}${ext}.`);
      fileName = `${stem}-${n}${ext}`;
    }
    usedNames.add(fileName.toLowerCase());
    files.push({ name: fileName, content: a.content, bytes: Buffer.byteLength(a.content), version: a.version });
  }
  if (!usedNames.has("readme.md")) usedNames.add("readme.md");
  else warnings.push("README.md is an artifact in this bundle — export manifest saved as WAIS-EXPORT.md.");
  files.push({ name: files.some((f) => f.name === "README.md") ? "WAIS-EXPORT.md" : "README.md", bytes: 0, version: null, content:
      `# WAIS Studio export\n\nFiles:\n${files.map((f) => `- ${f.name} (${formatBytes(f.bytes)}, v${f.version})`).join("\n") || "- (none)"}\n` +
      (warnings.length ? `\nWarnings:\n${warnings.map((w) => `- ${w}`).join("\n")}\n` : "") });
  for (const f of files) if (!f.bytes) f.bytes = Buffer.byteLength(f.content);
  const zip = buildZip(files);
  return { zip, files: files.map(({ content, ...f }) => f), warnings, bytes: zip.length, size: formatBytes(zip.length) };
}
// ---- deploy ----------------------------------------------------------------
// Records live on store.data.deployments (array; whole-document store).
export const deploymentsOf = (store, artifactId) =>
  (store.data.deployments || []).map((d, i) => [d, i]).filter(([d]) => d.artifactId === artifactId)
    // Same-millisecond deploys (CI) tie on createdAt: insertion order is
    // the real sequence, later record wins.
    .sort((a, b) => String(b[0].createdAt).localeCompare(String(a[0].createdAt)) || b[1] - a[1])
    .map(([d]) => d);
function recordDeploy(store, rec, artifact = null) {
  if (artifact) rec = { stablePath: stablePath(artifact), versionPath: versionPath(artifact), lineageKey: lineageKey(artifact), ...rec };
  if (!Array.isArray(store.data.deployments)) store.data.deployments = [];
  const full = { liveUrl: null, logs: [], ...rec };
  // deployments is a real collection now: store.insert gives id/createdAt
  // and the Postgres merge unions records by id (previously a loose array
  // outside COLLECTIONS was overwritten whole on cross-instance merge).
  if (typeof store.insert === "function") return store.insert("deployments", full);
  full.id = `dep-${createHash("sha256").update(JSON.stringify(rec) + Date.now()).digest("hex").slice(0, 12)}`;
  full.createdAt = new Date().toISOString();
  store.data.deployments.push(full);
  if (typeof store.save === "function") store.save();
  return full;
}
// Unique repo per artifact id (two index.html artifacts must never share
// wais-preview-index and overwrite each other) + ownership marker in the
// repo description, checked before any reuse.
export const previewRepoName = (artifact) =>
  `wais-app-${String(artifact.name).replace(/\.[a-z0-9]+$/i, "").replace(/[^\w-]+/g, "-").toLowerCase().slice(0, 40) || "artifact"}-${lineageKey(artifact)}`;
export const previewRepoMarker = (artifact) => `WAIS Studio app deploy: lineage ${lineageKey(artifact)}`;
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
    const bundle = exportBundle(store, { missionId: artifact.missionId, projectId: artifact.projectId, artifactId: artifact.id });
    return recordDeploy(store, { artifactId: artifact.id, version: artifact.version || 1,
      status: "deploy-ready", target: "github-pages", liveUrl: null, logs,
      bundle: { files: bundle.files, bytes: bundle.bytes, warnings: bundle.warnings },
      note: "Set GITHUB_TOKEN on the server, then Deploy again for a real live URL. No URL is claimed until Pages confirms." }, artifact);
  }
  const repoName = previewRepoName(artifact);
  const marker = previewRepoMarker(artifact);
  try {
    let repo;
    try {
      repo = await github.getRepo(owner, repoName);
      if (repo.description !== marker) {
        // Existing repo is not provably this artifact's — never overwrite it.
        logs.push(`repo ${owner}/${repoName} exists but ownership marker mismatch (description is not "${marker}") — refusing to overwrite`);
        return recordDeploy(store, { artifactId: artifact.id, version: artifact.version || 1,
          status: "failed", target: "github-pages", repo: `${owner}/${repoName}`, liveUrl: null, logs,
          error: `repo ownership check failed for ${owner}/${repoName}: existing repo was not created for this artifact — nothing was overwritten` }, artifact);
      }
      logs.push(`repo ${owner}/${repoName} exists (ownership marker verified)`);
    } catch (e) {
      if (e.githubStatus !== 404) throw e;
      repo = await github.createRepo({ name: repoName, description: marker, private: false, autoInit: true });
      logs.push(`created public repo ${owner}/${repoName} (Pages needs public on free plan)`);
    }
    const file = isHtmlName(artifact.name) ? "index.html" : exportFilename(artifact);
    const vPath = `v/${artifact.version || 1}/${file}`;
    const branch = repo.defaultBranch || "main";
    const msg = `WAIS Studio deploy ${artifact.name} v${artifact.version || 1}`;
    // Immutable per-version copy first, then stable root = this version.
    // Older v/<n>/ paths are never touched, so old version URLs keep
    // serving their exact body after newer deploys (rollback = redeploy
    // old version to root; its v/<n>/ URL already exists).
    await github.upsertFile(owner, repoName, { path: ".nojekyll", content: "", message: msg, branch }).catch(() => {});
    const upV = await github.upsertFile(owner, repoName, { path: vPath, content: artifact.content, message: msg, branch });
    const up = await github.upsertFile(owner, repoName, { path: file, content: artifact.content, message: msg, branch });
    logs.push(`pushed ${vPath} commit ${upV.commitSha || "?"} and stable ${file} commit ${up.commitSha || "?"}`);
    const pages = await github.enablePages(owner, repoName, { branch: repo.defaultBranch || "main", path: "/" });
    const stableUrl = typeof pages?.htmlUrl === "string" && /^https:\/\//i.test(pages.htmlUrl)
      ? pages.htmlUrl.replace(/\/?$/, "/") : null;
    const liveUrl = stableUrl ? `${stableUrl}v/${artifact.version || 1}/` : null;
    if (!liveUrl) {
      // Pages did not confirm a URL: pushed, but NOT live and no invented
      // github.io URL is claimed.
      logs.push("GitHub Pages enable returned no confirmed URL — site is not claimed live; check Pages settings / first build, then Deploy again");
      return recordDeploy(store, { artifactId: artifact.id, version: artifact.version || 1,
        status: "pages-pending", target: "github-pages", repo: `${owner}/${repoName}`,
        commitSha: up.commitSha || null, liveUrl: null, logs,
        note: "Files pushed to the preview repo, but GitHub Pages has not confirmed a live URL yet. No URL is claimed until Pages confirms." }, artifact);
    }
    logs.push(`GitHub Pages confirmed: stable ${stableUrl} version ${liveUrl} (first build can take a minute)`);
    return recordDeploy(store, { artifactId: artifact.id, version: artifact.version || 1,
      status: "live", target: "github-pages", repo: `${owner}/${repoName}`,
      commitSha: up.commitSha || null, liveUrl, stableUrl, logs }, artifact);
  } catch (e) {
    logs.push(`deploy failed: ${e.message}`);
    return recordDeploy(store, { artifactId: artifact.id, version: artifact.version || 1,
      status: "failed", target: "github-pages", liveUrl: null, logs, error: e.message }, artifact);
  }
}
// Rollback = deploy the previous version's body again (same approval rule).
export async function rollbackDeploy(store, artifact, opts = {}) {
  const versions = store.all("artifacts", (x) => sameLineage(x, artifact) && hasBody(x))
    .sort((a, b) => (b.version || 1) - (a.version || 1)
      || String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  const prev = versions.find((v) => (v.version || 1) < (artifact.version || 1));
  if (!prev) { const e = new Error("no previous version with a file body to roll back to."); e.statusCode = 409; throw e; }
  const rec = await deployArtifact(store, prev, opts);
  rec.rollbackOf = artifact.id; rec.logs.unshift(`rollback to v${prev.version}`);
  return rec;
}
