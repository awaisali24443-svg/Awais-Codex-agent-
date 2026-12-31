// One-click publish + edit-iterate lineage (Lovable core flow).
// Publish = explicit owner act that makes ONE artifact version public
// at the stable /app/<lineageKey> link on this same Railway origin —
// no GitHub token, no external account. Unpublished artifacts stay
// behind the login gate; unpublish revokes public serving. Records
// live in the deployments collection (kind: "publish" | "edit"), so
// they merge/persist like every other deployment record.
import { diffSummary, formatBytes, hasBody, lineageKey, sameLineage, stablePath } from "../../preview-deploy/backend.js";

const records = (store) => store.data.deployments || [];
// Edit missions register under a NEW missionId, so lineageKey(edited)
// differs from lineageKey(original). Identity follows the edit chain
// back to the root artifact; every publish/history key uses the root.
export function rootArtifact(store, artifact) {
  let cur = artifact;
  for (let hop = 0; hop < 50 && cur?.missionId; hop++) {
    const rec = records(store).find((d) => d.kind === "edit" && d.editMissionId === cur.missionId);
    const parent = rec && store.get("artifacts", rec.fromArtifactId);
    if (!parent || parent.id === cur.id) break;
    cur = parent;
  }
  return cur;
}
const keyOf = (store, artifact) => lineageKey(rootArtifact(store, artifact));
const byTime = (a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || ""));

// Full version history: base lineage (same mission+name) PLUS artifacts
// produced by edit-by-prompt missions chained from any version in the
// lineage. Edit missions register under their own missionId, so without
// this chain an edit would look like an unrelated v1 and the old
// version would vanish from history. Old versions are never removed.
export function versionHistory(store, artifact) {
  const seen = new Map();
  const queue = [rootArtifact(store, artifact), artifact];
  while (queue.length) {
    const cur = queue.pop();
    for (const v of store.all("artifacts", (x) => sameLineage(x, cur)))
      if (!seen.has(v.id)) { seen.set(v.id, v); queue.push(v); }
    for (const r of records(store).filter((d) => d.kind === "edit" && d.fromArtifactId === cur.id))
      for (const v of store.all("artifacts", (x) => x.missionId === r.editMissionId && x.name === cur.name))
        if (!seen.has(v.id)) { seen.set(v.id, v); queue.push(v); }
  }
  const all = [...seen.values()].sort((a, b) => byTime(a, b) || (a.version || 1) - (b.version || 1));
  const published = latestPublish(store, keyOf(store, artifact));
  return all.map((v, i) => ({
    id: v.id, version: i + 1, artifactVersion: v.version || 1,
    bytes: v.bytes ?? Buffer.byteLength(v.content || ""),
    size: formatBytes(v.bytes ?? Buffer.byteLength(v.content || "")),
    summary: v.summary || "", summaryOnly: !hasBody(v), sha256: v.sha256,
    previewPath: hasBody(v) ? `/preview/${encodeURIComponent(v.id)}` : null,
    stablePath: stablePath(rootArtifact(store, artifact)),
    versionPath: hasBody(v) ? `/app/${keyOf(store, artifact)}/v/${i + 1}` : null,
    isPublished: Boolean(published && published.status === "live" && published.artifactId === v.id),
    isCurrent: v.id === artifact.id,
    createdAt: v.createdAt || null,
    diff: i === 0 ? "first version" : diffSummary(all[i - 1].content || "", v.content || ""),
  }));
}
export const displayVersionOf = (store, artifact) =>
  versionHistory(store, artifact).find((v) => v.id === artifact.id)?.version || artifact.version || 1;

// Latest publish record for a lineage; status "live" = public now,
// "unpublished" = revoked. Anything else (github-pages deploys) is a
// different target and never makes /app public by itself.
export function latestPublish(store, key) {
  const pubs = records(store).map((d, i) => [d, i])
    .filter(([d]) => d.kind === "publish" && d.lineageKey === key)
    .sort((a, b) => byTime(a[0], b[0]) || a[1] - b[1]);
  return pubs.length ? pubs[pubs.length - 1][0] : null;
}
export function publishArtifact(store, artifact, { origin = "" } = {}) {
  if (!hasBody(artifact)) {
    const e = new Error("summary-only artifact: no file body to publish. Re-run the build so a real file is stored.");
    e.statusCode = 400; e.code = "summary_only"; throw e;
  }
  const key = keyOf(store, artifact), version = displayVersionOf(store, artifact);
  const stableUrl = `${origin}/app/${key}`;
  const liveUrl = `${origin}/app/${key}/v/${version}`;
  return store.insert("deployments", {
    kind: "publish", artifactId: artifact.id, version, lineageKey: key,
    status: "live", target: "wais-live", liveUrl, stableUrl,
    stablePath: stablePath(rootArtifact(store, artifact)), versionPath: `/app/${key}/v/${version}`,
    logs: [`published ${artifact.name} v${version} at ${stableUrl}`],
  });
}
// Restore = re-publish an older version from THIS lineage. Newer
// versions stay in history untouched; stable link moves to the
// restored version. Rejects artifacts outside the lineage.
export function restoreVersion(store, artifact, versionArtifactId, { origin = "" } = {}) {
  const history = versionHistory(store, artifact);
  const target = history.find((v) => v.id === versionArtifactId);
  if (!target) {
    const e = new Error("that version is not in this app's history — restore refused.");
    e.statusCode = 404; e.code = "version_not_in_lineage"; throw e;
  }
  if (target.summaryOnly) {
    const e = new Error("that version is summary-only (no file body) — regenerate it before restoring.");
    e.statusCode = 409; e.code = "summary_only"; throw e;
  }
  const targetArtifact = store.get("artifacts", target.id);
  const rec = publishArtifact(store, targetArtifact, { origin });
  rec.restoredFromVersion = target.version;
  rec.logs = [`restored v${target.version} — stable link now serves it; newer versions kept in history`];
  return rec;
}
export function unpublishArtifact(store, artifact) {
  const key = keyOf(store, artifact);
  const cur = latestPublish(store, key);
  if (!cur || cur.status !== "live") {
    const e = new Error("this app is not published — nothing to unpublish.");
    e.statusCode = 409; e.code = "not_published"; throw e;
  }
  return store.insert("deployments", {
    kind: "publish", artifactId: cur.artifactId, version: cur.version, lineageKey: key,
    status: "unpublished", target: "wais-live", liveUrl: null, stableUrl: null,
    stablePath: stablePath(rootArtifact(store, artifact)), versionPath: cur.versionPath || null,
    logs: [`unpublished ${artifact.name} — stable link is login-gated again`],
  });
}
// Public serving resolution: ONLY an explicit live publish record
// serves without login. Stable link = latest published version;
// /v/<n> = exact published version (older publishes stay reachable
// while the app is published; unpublish revokes all of them).
export function publishedArtifact(store, key, version = null) {
  const cur = latestPublish(store, key);
  if (!cur || cur.status !== "live") return null;
  if (version == null) {
    const a = store.get("artifacts", cur.artifactId);
    return a && hasBody(a) ? a : null;
  }
  const rec = records(store).filter((d) => d.kind === "publish" && d.lineageKey === key
    && d.status === "live" && d.version === Number(version)).sort(byTime).pop();
  if (!rec) return null;
  const a = store.get("artifacts", rec.artifactId);
  return a && hasBody(a) ? a : null;
}
export const publishState = (store, artifact, origin = "") => {
  const key = keyOf(store, artifact);
  const cur = latestPublish(store, key);
  if (!cur || cur.status !== "live") return { published: false, stableUrl: null, liveUrl: null, version: null };
  return { published: true, version: cur.version, artifactId: cur.artifactId,
    stableUrl: `${origin}/app/${key}`, liveUrl: `${origin}/app/${key}/v/${cur.version}` };
};
// Edit-by-prompt: chain record + mission spec. The mission edits the
// CURRENT body and must return the complete file under the same name,
// so it registers as the next version in this history (old kept).
export function recordEdit(store, artifact, { prompt, editMissionId }) {
  return store.insert("deployments", {
    kind: "edit", artifactId: artifact.id, fromArtifactId: artifact.id,
    editMissionId, lineageKey: keyOf(store, artifact),
    version: displayVersionOf(store, artifact), status: "edit-requested",
    target: "wais-live", liveUrl: null, prompt: String(prompt).slice(0, 2000),
    logs: [`edit requested on ${artifact.name}: ${String(prompt).slice(0, 200)}`],
  });
}
