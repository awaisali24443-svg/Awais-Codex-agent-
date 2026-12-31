// Shareable preview / deployed-app pages (split from src/server.js).
import { hasBody, resolveLineage, stablePath } from "../../modules/preview-deploy/backend.js";

// BUGFIX3-05 (M6): coalesce concurrent store refreshes — a burst of
// preview hits must not each force a full Postgres refresh. Only
// in-flight requests share; nothing is cached after completion, so a
// preview right after an edit/publish still sees fresh state.
const refreshInFlight = new WeakMap();
function refreshOnce(ctx) {
  if (typeof ctx.refreshStore !== "function") return Promise.resolve();
  let p = refreshInFlight.get(ctx.refreshStore);
  if (!p) {
    p = Promise.resolve().then(() => ctx.refreshStore());
    refreshInFlight.set(ctx.refreshStore, p);
    const clear = () => { if (refreshInFlight.get(ctx.refreshStore) === p) refreshInFlight.delete(ctx.refreshStore); };
    p.then(clear, clear);
  }
  return p;
}

export async function handlePreviewRoutes(ctx, req, res, url, path) {
  const { store, json, storageUnavailableBody } = ctx;
  const previewMatch = path.match(/^\/preview\/([\w-]+)\/?$/);
  const appMatch = path.match(/^\/app\/([a-f0-9]{16})(?:\/v\/(\d{1,9}))?\/?$/);
  if (previewMatch || appMatch) {
    if (req.method !== "GET" && req.method !== "HEAD")
      return json(res, 405, { error: "method not allowed" }, { allow: "GET, HEAD" });
    try { await refreshOnce(ctx); } catch (e) { return json(res, 503, storageUnavailableBody(e)); }
    const version = appMatch?.[2] ? Number(appMatch[2]) : null;
    if (version != null && (!Number.isInteger(version) || version < 1))
      return json(res, 404, { error: "artifact not found" });
    const a = previewMatch ? store.get("artifacts", previewMatch[1])
      : resolveLineage(store, appMatch[1], version);
    if (!a) return json(res, 404, { error: "artifact not found" });
    if (!hasBody(a)) return json(res, 409, { error: "summary-only artifact: no file body to preview. Re-run the build.", summary: a.summary || "" });
    const isHtml = /\.html?$/i.test(String(a.name || "")) || /<html[\s>]/i.test(a.content.slice(0, 2000));
    // Legacy/malformed records may carry a non-integer version; never
    // interpolate it raw into a header (CRLF would throw writeHead).
    const safeVersion = Number.isInteger(a.version) && a.version >= 1 ? a.version : 1;
    const stable = stablePath(a); // hash-keyed, always header-safe
    // Relative paths only: no absolute URL is ever built from Host /
    // x-forwarded-host / x-forwarded-proto here, so spoofed forwarded
    // headers cannot poison preview/stable links (M11 class).
    res.writeHead(200, { "content-type": isHtml ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
      "content-length": Buffer.byteLength(a.content),
      "cache-control": "no-store",
      // BUGFIX3-05 (L4): align with the app shell's hardening — no
      // framing by other origins, no referrer leak, no base-tag hijack,
      // no plugins, device APIs off. Scripts stay sandboxed (opaque
      // origin, no same-origin access to Awais Codex).
      "content-security-policy": "sandbox allow-scripts allow-popups; default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src data: https:; font-src data: https:; connect-src https:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
      "x-content-type-options": "nosniff",
      "x-frame-options": "SAMEORIGIN",
      "referrer-policy": "no-referrer",
      "permissions-policy": "microphone=(), camera=(), geolocation=(), payment=()",
      "cross-origin-resource-policy": "same-origin",
      "x-wais-artifact-version": String(safeVersion),
      "x-wais-preview-path": `/preview/${encodeURIComponent(String(a.id))}`,
      "x-wais-stable-path": stable, "x-wais-version-path": `${stable}/v/${safeVersion}` });
    return res.end(req.method === "HEAD" ? undefined : a.content);
  }
  if (!path.startsWith("/api/")) return json(res, 404, { error: "not found" });
}
