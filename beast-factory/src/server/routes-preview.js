// Shareable preview / deployed-app pages (split from src/server.js).
import { hasBody, resolveLineage, stablePath, versionPath } from "../../modules/preview-deploy/backend.js";

export async function handlePreviewRoutes(ctx, req, res, url, path) {
  const { store, json, body, storageUnavailableBody, refreshStore } = ctx;
  const previewMatch = path.match(/^\/preview\/([\w-]+)$/);
  const appMatch = path.match(/^\/app\/([a-f0-9]{16})(?:\/v\/(\d+))?\/?$/);
  if ((previewMatch || appMatch) && req.method === "GET") {
    try { await refreshStore(); } catch (e) { return json(res, 503, storageUnavailableBody(e)); }
    const a = previewMatch ? store.get("artifacts", previewMatch[1])
      : resolveLineage(store, appMatch[1], appMatch[2] ? Number(appMatch[2]) : null);
    if (!a) return json(res, 404, { error: "artifact not found" });
    if (!hasBody(a)) return json(res, 409, { error: "summary-only artifact: no file body to preview. Re-run the build.", summary: a.summary || "" });
    const isHtml = /\.html?$/i.test(a.name) || /<html[\s>]/i.test(a.content.slice(0, 2000));
    res.writeHead(200, { "content-type": isHtml ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "sandbox allow-scripts allow-popups; default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src data: https:; font-src data: https:; connect-src https:",
      "x-content-type-options": "nosniff",
      "x-wais-artifact-version": String(a.version || 1),
      "x-wais-stable-path": stablePath(a), "x-wais-version-path": versionPath(a) });
    return res.end(a.content);
  }
  if (!path.startsWith("/api/")) return json(res, 404, { error: "not found" });
}
