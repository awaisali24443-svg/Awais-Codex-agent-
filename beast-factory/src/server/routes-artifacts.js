// Single-artifact routes: download/bundle/deploy/rollback/regenerate
// (split from src/server.js).
import { publicArtifact } from "../../modules/evidence/backend.js";
import { createGitHubClient, githubConfigured, redactGithubError } from "../../modules/github/backend.js";
import { artifactVersions, deployArtifact, deploymentsOf, exportBundle, exportFilename, formatBytes, hasBody, rollbackDeploy, stablePath, versionPath } from "../../modules/preview-deploy/backend.js";
import { claimIdempotency, completeIdempotency, confirmIdempotency, failIdempotency } from "../../modules/reliability/backend.js";
import { httpStatusForError } from "./http-helpers.js";

export async function handleArtifactRoutes(ctx, req, res, url, path) {
  const { store, env, fetchImpl, engine, broadcast, publicMission, secHeaders, json, body } = ctx;
  const artMatch = path.match(/^\/api\/artifacts\/([\w-]+)(\/(download|versions|bundle|deploy|rollback|deployments|regenerate))?$/);
  if (artMatch && (req.method === "GET" || req.method === "POST")) {
    const a = store.get("artifacts", artMatch[1]);
    if (!a) return json(res, 404, { error: "artifact not found" });
    const sub = artMatch[3] || null;
    if (sub === "regenerate" && req.method === "POST") {
      const b = await body(req);
      if (hasBody(a)) return json(res, 409, { error: "artifact already has a real file body — nothing to regenerate" });
      // Idempotent regenerate: same UI key replays; even without a key,
      // an already-active regen mission for this artifact is returned
      // instead of creating a duplicate build.
      const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey, scope: `regenerate:${a.id}`, payload: {} });
      if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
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
    }
    if (sub === "versions" && req.method === "GET")
      return json(res, 200, { versions: artifactVersions(store, a) });
    if (sub === "deployments" && req.method === "GET")
      return json(res, 200, { deployments: deploymentsOf(store, a.id) });
    if (sub === "bundle" && req.method === "GET") {
      const bundle = exportBundle(store, { missionId: a.missionId, projectId: a.projectId, artifactId: a.id });
      if (!bundle.files.some((f) => !["README.md", "WAIS-EXPORT.md"].includes(f.name)))
        return json(res, 409, { error: "nothing to export: every artifact here is summary-only (no file body).", warnings: bundle.warnings });
      res.writeHead(200, { "content-type": "application/zip",
        "content-disposition": `attachment; filename="wais-export-${a.id.slice(0, 8)}.zip"`,
        "content-length": bundle.bytes, "cache-control": "no-store", ...secHeaders(req) });
      return res.end(bundle.zip);
    }
    if ((sub === "deploy" || sub === "rollback") && req.method === "POST") {
      const b = await body(req);
      // Idempotent deploy: double-tap / retry with the same UI key
      // replays the recorded deployment, never deploys twice.
      const idem = claimIdempotency(store, { key: req.headers["idempotency-key"] || b.idempotencyKey,
        scope: `${sub}:${a.id}`, payload: { approved: b.approved === true } });
      if (idem.replay) return json(res, 200, { ...idem.result, idempotentReplay: true });
      const confirmedIdem = await confirmIdempotency(store, idem);
      if (confirmedIdem.replay) return json(res, 200, { ...confirmedIdem.result, idempotentReplay: true });
      let github = null, owner = null;
      if (githubConfigured(env)) {
        github = createGitHubClient({ env, fetchImpl });
        try { owner = (await github.getAuthenticatedUser()).login; }
        catch (e) { return json(res, 502, { error: redactGithubError(e, env) }); }
      }
      try {
        const rec = sub === "deploy"
          ? await deployArtifact(store, a, { approved: b.approved === true, github, owner })
          : await rollbackDeploy(store, a, { approved: b.approved === true, github, owner });
        broadcast("deploy", { artifactId: a.id, status: rec.status, liveUrl: rec.liveUrl });
        const out = { deployment: rec };
        completeIdempotency(store, idem.record, out);
        return json(res, 200, out);
      } catch (e) { failIdempotency(store, idem.record, e); return json(res, httpStatusForError(e), { error: redactGithubError(e, env), ...(e.code ? { code: e.code } : {}) }); }
    }
    if (req.method !== "GET") return json(res, 404, { error: "not found" });
    if (sub === "download") {
      if (!hasBody(a)) return json(res, 409, { error: "summary-only artifact: no file body stored, download would be a stub. Re-run the build.", summary: a.summary || "" });
      const filename = exportFilename(a); // exact name, e.g. index.html
      res.writeHead(200, { "content-type": /\.html?$/i.test(filename) ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
        "content-length": Buffer.byteLength(a.content),
        "cache-control": "no-store", "x-artifact-sha256": a.sha256, ...secHeaders(req) });
      return res.end(a.content);
    }
    return json(res, 200, { artifact: { ...publicArtifact(a), content: hasBody(a) ? a.content : "",
      size: formatBytes(a.bytes ?? Buffer.byteLength(a.content || "")),
      previewPath: hasBody(a) ? `/preview/${a.id}` : null,
      stablePath: stablePath(a), versionPath: hasBody(a) ? versionPath(a) : null,
      versions: artifactVersions(store, a), deployments: deploymentsOf(store, a.id) } });
  }
}
