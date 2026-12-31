// Single-artifact routes: download/bundle/deploy/rollback/regenerate
// (split from src/server.js).
import { publicArtifact } from "../../modules/evidence/backend.js";
import { createGitHubClient, githubConfigured, redactGithubError } from "../../modules/github/backend.js";
import { deployArtifact, deploymentsOf, exportBundle, exportFilename, formatBytes, hasBody, rollbackDeploy, stablePath, versionPath } from "../../modules/preview-deploy/backend.js";
import { claimIdempotency, completeIdempotency, confirmIdempotency, failIdempotency, withIdempotencyHeartbeat } from "../../modules/reliability/backend.js";
import { httpStatusForError } from "./http-helpers.js";
import { publishArtifact, publishState, recordEdit, restoreVersion, unpublishArtifact, versionHistory } from "../../modules/factories/deploy/publish.js";
import { requestOrigin } from "./routes-publish.js";

// Bugfix3-06 (H7): the edit mission context carries the whole current
// body and demands the COMPLETE file back, so a body past this cap must
// be refused outright — truncating it would silently lose the tail in
// the next version. Never raise the slice without raising this gate.
export const ARTIFACT_EDIT_CONTEXT_LIMIT = 60000;

const POST_SUBS = new Set(["regenerate", "publish", "unpublish", "edit", "restore", "deploy", "rollback"]);
const GET_SUBS = new Set(["download", "versions", "bundle", "deployments"]);

// M11: a spoofed x-forwarded-host/proto must never bake an attacker
// host into stored stable/live URLs. requestOrigin (routes-publish.js)
// now honors forwarded headers only behind a known proxy and validates
// host/proto (plus BEAST_PUBLIC_ORIGIN / BEAST_ALLOWED_HOSTS) — but only
// when env is passed; the old call sites here omitted it, falling back
// to process.env instead of the app env. Always pass env, and keep a
// shape check at this boundary as belt-and-braces.
export function safeRequestOrigin(req, env = {}) {
  const origin = requestOrigin(req, env);
  return /^https?:\/\/(\[[0-9a-fA-F:]+\]|[\w.-]+)(:\d{1,5})?$/.test(origin) ? origin : "";
}

// L11: bounded list payloads. Versions are oldest-first, so the default
// page is the most recent `limit`; an explicit ?offset=&limit= pages
// from the start. Deployments are newest-first (deploymentsOf), so the
// default page is simply the first `limit`.
function pageOf(url, all, { defaultLimit, fromEnd }) {
  const rawLimit = Math.floor(Number(url?.searchParams?.get("limit")));
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : defaultLimit;
  const hasOffset = url?.searchParams?.has("offset");
  const rawOffset = Math.floor(Number(url?.searchParams?.get("offset")));
  const offset = hasOffset && Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;
  const page = hasOffset ? all.slice(offset, offset + limit)
    : fromEnd ? all.slice(-limit) : all.slice(0, limit);
  return { page, total: all.length, truncated: page.length < all.length };
}

// H3: POST /api/artifacts/:id/edit creates a model mission but was in no
// limiter group in rate-limit.js. Wire the per-IP rate + concurrency
// guard here from the ctx exports createRateLimit provides, in the
// "run" group — edit spends a model run like run-next. Preferred path
// is guardExpensive (added by the concurrent rate-limit agent, which
// also classified edit as "run" in expensiveOp): it adopts the entry
// routes-api-guard already charged instead of double-charging, and does
// the full check itself when no api-guard entry exists. The manual
// fallback below uses only the original exports (clientIp, limiters,
// expensiveOp, inFlightByIp, MAX_CONCURRENT_EXPENSIVE) if
// guardExpensive is absent. Returns true when denied (429/503 sent).
function guardArtifactEdit(ctx, req, res, path) {
  const { clientIp, limiters, expensiveOp, inFlightByIp, MAX_CONCURRENT_EXPENSIVE, guardExpensive, json } = ctx;
  let classified = null;
  try { classified = typeof expensiveOp === "function" ? expensiveOp("POST", path) : null; } catch { classified = null; }
  if (typeof guardExpensive === "function") {
    // Pass group only when expensiveOp does not classify edit, so the
    // group always matches whatever routes-api-guard charged.
    const guard = guardExpensive(req, res, classified ? { path, json } : { path, group: "run", json });
    return !guard.ok;
  }
  if (classified) return false; // api-guard already applied rate+concurrency
  if (typeof clientIp !== "function" || !limiters?.run?.take || !(inFlightByIp instanceof Map)
      || !Number.isFinite(MAX_CONCURRENT_EXPENSIVE)) {
    // Fail closed: an unguarded model-spending route is the bug. The
    // exports above exist in rate-limit.js today; this only fires if
    // they are renamed/removed without updating this call site.
    json(res, 503, { error: "rate guard unavailable — artifact edit is disabled until the limiter is wired", code: "rate_guard_unavailable" });
    return true;
  }
  const ip = clientIp(req);
  // Mirror routes-api-guard counting: planner entries are cheap queue
  // acceptance and do not consume a concurrency slot.
  const liveCount = [...(inFlightByIp.get(ip) || [])].filter((e) => e?.opGroup !== "planner").length;
  if (liveCount >= MAX_CONCURRENT_EXPENSIVE) {
    json(res, 429, { error: `too many expensive operations already running from this client (max ${MAX_CONCURRENT_EXPENSIVE} concurrent) — wait for one to finish`, retryAfterSec: 5 },
      { "retry-after": "5" });
    return true;
  }
  const verdict = limiters.run.take(ip);
  if (!verdict.ok) {
    json(res, 429, { error: `rate limit: run operations are capped at ${limiters.run.capacity}/min per client — retry after ${verdict.retryAfterSec}s`, retryAfterSec: verdict.retryAfterSec },
      { "retry-after": String(verdict.retryAfterSec) });
    return true;
  }
  const entry = { opGroup: "run", path, missionId: null, startedAt: Date.now() };
  if (!inFlightByIp.has(ip)) inFlightByIp.set(ip, new Set());
  inFlightByIp.get(ip).add(entry);
  let released = false;
  const release = () => { if (!released) { released = true; const set = inFlightByIp.get(ip); set?.delete(entry); if (set && !set.size) inFlightByIp.delete(ip); } };
  res.on?.("finish", release); res.on?.("close", release);
  return false;
}

export async function handleArtifactRoutes(ctx, req, res, url, path) {
  const { store, env, fetchImpl, engine, broadcast, publicMission, secHeaders, json, body } = ctx;
  const artMatch = path.match(/^\/api\/artifacts\/([\w-]+)(\/(download|versions|bundle|deploy|rollback|deployments|regenerate|publish|unpublish|edit|restore))?$/);
  if (artMatch) {
    const sub = artMatch[3] || null;
    // L7: method mismatch is an explicit 405, never a fallthrough to the
    // artifact-detail 200 (GET on edit/publish/...) or a bare 404.
    const allowed = sub === null ? ["GET"] : POST_SUBS.has(sub) ? ["POST"] : GET_SUBS.has(sub) ? ["GET"] : ["GET"];
    if (!allowed.includes(req.method))
      return json(res, 405, { error: `method ${req.method} not allowed here — use ${allowed.join(" or ")}` }, { allow: allowed.join(", ") });
    const a = store.get("artifacts", artMatch[1]);
    if (!a) return json(res, 404, { error: "artifact not found" });
    if (sub === "regenerate" && req.method === "POST") {
      const b = await body(req);
      if (hasBody(a)) return json(res, 409, { error: "artifact already has a real file body — nothing to regenerate" });
      // Idempotent regenerate: same UI key replays; even without a key,
      // an already-active regen mission for this artifact is returned
      // instead of creating a duplicate build.
      const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey, scope: `regenerate:${a.id}`, payload: {} });
      if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
      // M8: every claimed section fails its idempotency record on error,
      // so a retry with the same key re-runs instead of wedging pending.
      try {
        const confirmedIdem = await confirmIdempotency(store, idem);
        if (confirmedIdem.replay) return json(res, 200, { ...confirmedIdem.result, idempotentReplay: true });
        const activeRegen = store.all("missions", (m) => String(m.idempotencyKey || "").startsWith(`regen:${a.id}:`)
          && ["queued", "running", "verify"].includes(m.status))[0];
        if (activeRegen) {
          const out = { mission: publicMission(activeRegen), artifact: publicArtifact(a), deduplicated: true };
          completeIdempotency(store, idem.record, out);
          return json(res, 200, out);
        }
        const src = a.missionId ? store.get("missions", a.missionId) : null;
        const objective = src?.objective || `Rebuild ${a.name} as a complete working file`;
        const r = engine.createMission({ factory: "code",
          title: `Regenerate ${a.name}: ${objective}`.slice(0, 200),
          objective: `Build the complete working artifact again: ${objective}`,
          context: `Previous artifact ${a.name} v${a.version || 1} is summary-only (no file body stored; summary: ${(a.summary || a.content || "").slice(0, 1000)}). Deliver artifacts:[{name:${JSON.stringify(a.name)},content:"FULL file body",summary:"one line"}]. A summary claiming bytes is a failure.`,
          idempotencyKey: `regen:${a.id}:${String(b.idempotencyKey || req.headers["idempotency-key"] || Date.now()).slice(0, 80)}` });
        // Cross-instance dedupe gate: a losing duplicate regen mission
        // is superseded and the survivor returned (null = degraded
        // storage; supervisor pauses until recovery, card stays queued).
        const dedupe = r.deduplicated ? null : await engine.confirmMissionDedupe(r.mission.id);
        const regenMission = dedupe?.mission || r.mission;
        store.log("artifact.regenerate", { artifactId: a.id, missionId: regenMission.id });
        const out = { mission: publicMission(regenMission), artifact: publicArtifact(a), deduplicated: r.deduplicated || dedupe?.deduplicated === true };
        completeIdempotency(store, idem.record, out);
        return json(res, out.deduplicated ? 200 : 201, out);
      } catch (e) { failIdempotency(store, idem.record, e); return json(res, httpStatusForError(e), { error: e.message, ...(e.code ? { code: e.code } : {}) }); }
    }
    if ((sub === "publish" || sub === "unpublish") && req.method === "POST") {
      const b = await body(req);
      const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey,
        scope: `${sub}:${a.id}`, payload: {} });
      if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
      try {
        const confirmedIdem = await confirmIdempotency(store, idem);
        if (confirmedIdem.replay) return json(res, 200, { ...confirmedIdem.result, idempotentReplay: true });
        const origin = safeRequestOrigin(req, env);
        const rec = sub === "publish"
          ? publishArtifact(store, a, { origin })
          : unpublishArtifact(store, a);
        broadcast("deploy", { artifactId: a.id, status: rec.status, liveUrl: rec.stableUrl });
        const out = { deployment: rec, publish: publishState(store, a, origin) };
        completeIdempotency(store, idem.record, out);
        return json(res, 200, out);
      } catch (e) { failIdempotency(store, idem.record, e); return json(res, httpStatusForError(e), { error: e.message, ...(e.code ? { code: e.code } : {}) }); }
    }
    if (sub === "edit" && req.method === "POST") {
      // H3: rate/concurrency guard before body parse or any model work.
      if (guardArtifactEdit(ctx, req, res, path)) return;
      const b = await body(req);
      const prompt = String(b.prompt || "").trim().slice(0, 2000);
      if (!prompt) return json(res, 400, { error: "edit prompt is required — say what to change." });
      if (!hasBody(a)) return json(res, 409, { error: "summary-only artifact: no file body to edit. Regenerate the real file first." });
      // H7: refuse oversized bodies explicitly, before claiming
      // idempotency or creating a mission. The context below carries
      // the body verbatim and the objective demands the COMPLETE file
      // back — sending a truncated body would silently drop the tail.
      if (a.content.length > ARTIFACT_EDIT_CONTEXT_LIMIT)
        return json(res, 413, { error: `artifact body is ${a.content.length} chars, over the ${ARTIFACT_EDIT_CONTEXT_LIMIT}-char edit limit — refusing to edit from truncated context (the tail would be lost). Split the file or regenerate it with the change described.`,
          code: "artifact_too_large_for_edit", contentLength: a.content.length, limit: ARTIFACT_EDIT_CONTEXT_LIMIT });
      const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey,
        scope: `edit:${a.id}`, payload: { prompt } });
      if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
      try {
        const confirmedIdem = await confirmIdempotency(store, idem);
        if (confirmedIdem.replay) return json(res, 200, { ...confirmedIdem.result, idempotentReplay: true });
        const src = a.missionId ? store.get("missions", a.missionId) : null;
        const r = engine.createMission({ factory: "code",
          title: `Edit ${a.name}: ${prompt}`.slice(0, 200),
          objective: `Edit the existing ${a.name} file: ${prompt}. Keep everything not mentioned unchanged. Return the COMPLETE updated file as artifacts:[{name:${JSON.stringify(a.name)},content:"FULL updated file body",summary:"one line"}] — same filename, self-contained single file, inline CSS/JS, no CDN. The previous version stays in history; this becomes the next version.`,
          context: `Current ${a.name} body to edit (edit this, do not start from scratch):\n${a.content}`,
          projectId: a.projectId || src?.projectId || null,
          parentMissionId: src?.id || null, rootMissionId: src?.rootMissionId || src?.id || null,
          idempotencyKey: `edit:${a.id}:${String(b.idempotencyKey || req.headers["idempotency-key"] || Date.now()).slice(0, 80)}` });
        const dedupe = r.deduplicated ? null : await engine.confirmMissionDedupe(r.mission.id);
        const editMission = dedupe?.mission || r.mission;
        if (!r.deduplicated && !dedupe?.deduplicated)
          recordEdit(store, a, { prompt, editMissionId: editMission.id });
        store.log("artifact.edit", { artifactId: a.id, missionId: editMission.id });
        const out = { mission: publicMission(editMission), artifact: publicArtifact(a),
          deduplicated: r.deduplicated || dedupe?.deduplicated === true };
        completeIdempotency(store, idem.record, out);
        return json(res, out.deduplicated ? 200 : 201, out);
      } catch (e) { failIdempotency(store, idem.record, e); return json(res, httpStatusForError(e), { error: e.message, ...(e.code ? { code: e.code } : {}) }); }
    }
    if (sub === "restore" && req.method === "POST") {
      const b = await body(req);
      const versionArtifactId = String(b.versionArtifactId || "");
      if (!versionArtifactId) return json(res, 400, { error: "versionArtifactId is required — pick a version from history." });
      const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey,
        scope: `restore:${a.id}`, payload: { versionArtifactId } });
      if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
      try {
        const confirmedIdem = await confirmIdempotency(store, idem);
        if (confirmedIdem.replay) return json(res, 200, { ...confirmedIdem.result, idempotentReplay: true });
        const origin = safeRequestOrigin(req, env);
        const rec = restoreVersion(store, a, versionArtifactId, { origin });
        broadcast("deploy", { artifactId: rec.artifactId, status: rec.status, liveUrl: rec.stableUrl });
        const versions = pageOf(url, versionHistory(store, a), { defaultLimit: 200, fromEnd: true });
        const out = { deployment: rec, publish: publishState(store, a, origin), versions: versions.page,
          ...(versions.truncated ? { versionsTotal: versions.total, versionsTruncated: true } : {}) };
        completeIdempotency(store, idem.record, out);
        return json(res, 200, out);
      } catch (e) { failIdempotency(store, idem.record, e); return json(res, httpStatusForError(e), { error: e.message, ...(e.code ? { code: e.code } : {}) }); }
    }
    if (sub === "versions" && req.method === "GET") {
      const versions = pageOf(url, versionHistory(store, a), { defaultLimit: 200, fromEnd: true });
      return json(res, 200, { versions: versions.page, versionsTotal: versions.total, versionsTruncated: versions.truncated,
        publish: publishState(store, a, safeRequestOrigin(req, env)) });
    }
    if (sub === "deployments" && req.method === "GET") {
      const deployments = pageOf(url, deploymentsOf(store, a.id), { defaultLimit: 50, fromEnd: false });
      return json(res, 200, { deployments: deployments.page, deploymentsTotal: deployments.total, deploymentsTruncated: deployments.truncated });
    }
    if (sub === "bundle" && req.method === "GET") {
      const bundle = exportBundle(store, { missionId: a.missionId, projectId: a.projectId, artifactId: a.id });
      if (!bundle.files.some((f) => !["README.md", "WAIS-EXPORT.md"].includes(f.name)))
        return json(res, 409, { error: "nothing to export: every artifact here is summary-only (no file body).", warnings: bundle.warnings });
      // M10: content-length from the actual zip bytes, filename id
      // re-sanitized — never trust stored metadata for headers.
      const zip = Buffer.isBuffer(bundle.zip) ? bundle.zip : Buffer.from(bundle.zip || "");
      res.writeHead(200, { "content-type": "application/zip",
        "content-disposition": `attachment; filename="wais-export-${String(a.id).replace(/[^\w-]/g, "").slice(0, 8) || "artifact"}.zip"`,
        "content-length": zip.length, "cache-control": "no-store", ...secHeaders(req) });
      return res.end(zip);
    }
    if ((sub === "deploy" || sub === "rollback") && req.method === "POST") {
      const b = await body(req);
      // Idempotent deploy: double-tap / retry with the same UI key
      // replays the recorded deployment, never deploys twice.
      const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey,
        scope: `${sub}:${a.id}`, payload: { approved: b.approved === true } });
      if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
      try {
        const confirmedIdem = await confirmIdempotency(store, idem);
        if (confirmedIdem.replay) return json(res, 200, { ...confirmedIdem.result, idempotentReplay: true });
        let github = null, owner = null;
        if (githubConfigured(env)) {
          github = createGitHubClient({ env, fetchImpl });
          // M8: the owner-lookup 502 must fail the claim too, or a retry
          // with the same key sticks on the pending record.
          try { owner = (await github.getAuthenticatedUser()).login; }
          catch (e) { failIdempotency(store, idem.record, e); return json(res, 502, { error: redactGithubError(e, env) }); }
        }
        const rec = await withIdempotencyHeartbeat(store, idem, () => sub === "deploy"
          ? deployArtifact(store, a, { approved: b.approved === true, github, owner })
          : rollbackDeploy(store, a, { approved: b.approved === true, github, owner }));
        broadcast("deploy", { artifactId: a.id, status: rec.status, liveUrl: rec.liveUrl });
        const out = { deployment: rec };
        completeIdempotency(store, idem.record, out);
        return json(res, 200, out);
      } catch (e) { failIdempotency(store, idem.record, e); return json(res, httpStatusForError(e), { error: redactGithubError(e, env), ...(e.code ? { code: e.code } : {}) }); }
    }
    if (req.method !== "GET") return json(res, 404, { error: "not found" });
    if (sub === "download") {
      if (!hasBody(a)) return json(res, 409, { error: "summary-only artifact: no file body stored, download would be a stub. Re-run the build.", summary: a.summary || "" });
      // M10: exportFilename already sanitizes to [\w.-]; re-sanitize at
      // the header boundary anyway (quote/CRLF in a stored name must
      // never reach content-disposition), and only send the sha header
      // when it is a real hex digest — undefined throws in writeHead
      // on legacy artifacts.
      const filename = exportFilename(a).replace(/[^\w.-]+/g, "_") || "artifact.txt"; // exact name, e.g. index.html
      res.writeHead(200, { "content-type": /\.html?$/i.test(filename) ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "content-length": Buffer.byteLength(a.content),
        "cache-control": "no-store",
        ...(/^[a-f0-9]{64}$/i.test(String(a.sha256 || "")) ? { "x-artifact-sha256": a.sha256 } : {}),
        ...secHeaders(req) });
      return res.end(a.content);
    }
    const versions = pageOf(url, versionHistory(store, a), { defaultLimit: 200, fromEnd: true });
    const deployments = pageOf(url, deploymentsOf(store, a.id), { defaultLimit: 50, fromEnd: false });
    return json(res, 200, { artifact: { ...publicArtifact(a), content: hasBody(a) ? a.content : "",
      size: formatBytes(a.bytes ?? Buffer.byteLength(a.content || "")),
      previewPath: hasBody(a) ? `/preview/${encodeURIComponent(a.id)}` : null,
      stablePath: stablePath(a), versionPath: hasBody(a) ? versionPath(a) : null,
      versions: versions.page, versionsTotal: versions.total, versionsTruncated: versions.truncated,
      publish: publishState(store, a, safeRequestOrigin(req, env)),
      deployments: deployments.page, deploymentsTotal: deployments.total, deploymentsTruncated: deployments.truncated } });
  }
}
