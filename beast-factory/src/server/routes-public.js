// Public shell: health/readiness + static assets (split from src/server.js).
import { isFactoryUiSlug } from "../../modules/factories/_ui.js";
import { registryStatus } from "../../modules/skill-loader/backend.js";
import { existsSync } from "node:fs";
import { join } from "node:path";

export async function handlePublicRoutes(ctx, req, res, url, path) {
  const { secHeaders, json, serveStatic, storageStatus, waitForStorageProbe, probeWaitMs, root } = ctx;
  // Method gate (L5/L7): the public shell is read-only — POST / or
  // POST /healthz must not answer like GET.
  const isPublicPath = path === "/healthz" || path === "/readyz" || path === "/" || path === "/index.html"
    || path === "/styles.css" || path === "/app.js" || path === "/icon.svg" || path === "/favicon.ico"
    || path === "/manifest.webmanifest" || /^\/modules\/[a-z-]+\/ui\.js$/.test(path)
    || /^\/modules\/factories\/[a-z-]+\/(ui|data)\.js$/.test(path) || /^\/app-js\/[A-Za-z0-9][A-Za-z0-9._-]*\.js$/.test(path);
  if (isPublicPath && req.method !== "GET" && req.method !== "HEAD")
    return json(res, 405, { error: "method not allowed" }, { allow: "GET, HEAD" });
  if (path === "/healthz" || path === "/readyz") {
    // Liveness (/healthz): ALWAYS 200 once the process can answer.
    // Railway/Render healthchecks gate deploy promotion on this;
    // returning 503 for a cold unreachable Postgres (no snapshot)
    // deadlocked deploys — the fix could never replace the broken
    // build. Short grace wait only, so a healthy/fast DB still
    // reports clean minimal health and a quota-degraded DB still
    // reports fallback, without blocking on connect timeouts.
    // Readiness (/readyz): honest gate, 503 until state can be
    // served (loaded or degraded fallback), longer bounded wait.
    const isReady = path === "/readyz";
    await waitForStorageProbe(isReady
      ? probeWaitMs("BEAST_READINESS_PROBE_WAIT_MS", 2500, 10000)
      : probeWaitMs("BEAST_HEALTH_PROBE_WAIT_MS", 250, 1000));
    const st = storageStatus();
    if (st.ready && !st.degraded && !isReady)
      // Minimal healthy liveness: no diagnostics/config leak.
      return json(res, 200, { ok: true, service: "beast-factory", skillRegistryLoaded: registryStatus().loaded });
    const bodyOut = { ok: isReady ? st.ready : true, service: "beast-factory",
      skillRegistryLoaded: registryStatus().loaded,
      ready: st.ready, degraded: st.degraded, storage: st.storage,
      ...(st.degradedKind ? { degradedKind: st.degradedKind } : {}),
      ...(st.nextProbeAt ? { nextProbeAt: st.nextProbeAt } : {}),
      // No raw storage error text unauthenticated (L6): the degraded
      // state/next-probe are disclosed, DB error detail stays in logs
      // and behind the auth gate.
      ...(st.degraded ? { error: st.ready
        ? "Postgres temporarily unavailable — serving fallback cache; work pauses before quota spend and merges back when Postgres returns"
        : "storage unavailable: Postgres unreachable and no verified fallback snapshot on this instance; process is alive, state is not ready, probing with backoff" } : {}) };
    return json(res, isReady && !st.ready ? 503 : 200, bodyOut);
  }
  if (path === "/" || path === "/index.html") return serveStatic(req, res, join(root, "public/index.html"), "text/html; charset=utf-8");
  if (path === "/styles.css") return serveStatic(req, res, join(root, "public/styles.css"), "text/css");
  const modUi = path.match(/^\/modules\/([a-z-]+)\/ui\.js$/);
  if (modUi && existsSync(join(root, "modules", modUi[1], "ui.js"))) return serveStatic(req, res, join(root, "modules", modUi[1], "ui.js"), "text/javascript");
  const facUi = path.match(/^\/modules\/factories\/([a-z-]+)\/(ui|data)\.js$/);
  if (facUi && isFactoryUiSlug(facUi[1]) && existsSync(join(root, "modules", "factories", facUi[1], `${facUi[2]}.js`))) return serveStatic(req, res, join(root, "modules", "factories", facUi[1], `${facUi[2]}.js`), "text/javascript");
  // Frontend split: /app-js/<name>.js serves public/app-js/<name>.js.
  // Name is a single path segment (no slash/backslash), so traversal
  // outside public/app-js is impossible; anything else falls to 404.
  const appJs = path.match(/^\/app-js\/([A-Za-z0-9][A-Za-z0-9._-]*\.js)$/);
  if (appJs) {
    const appJsFile = join(root, "public/app-js", appJs[1]);
    if (existsSync(appJsFile)) return serveStatic(req, res, appJsFile, "text/javascript");
    return json(res, 404, { error: "not found" });
  }
  // Legacy single-file frontend, kept while public/app.js exists.
  if (path === "/app.js" && existsSync(join(root, "public/app.js"))) return serveStatic(req, res, join(root, "public/app.js"), "text/javascript");
  if (path === "/icon.svg" || path === "/favicon.ico") { res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400", ...secHeaders(req) }); return res.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="Awais Codex Agent icon"><rect x="4" y="4" width="56" height="56" rx="14" fill="#0A0F1A"/><path d="M18 46 32 18l14 28" fill="none" stroke="#FFFFFF" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/><path d="M25 37h14" fill="none" stroke="#A3E635" stroke-width="6" stroke-linecap="round"/></svg>`); }
  if (path === "/manifest.webmanifest") return json(res, 200, { name: "Awais Codex Agent", short_name: "Awais Codex", display: "standalone", background_color: "#0A0F1A", theme_color: "#0A0F1A", start_url: "/", icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }] });
}
