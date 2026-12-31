// Public published-app serving. Runs BEFORE the auth gate: a stable
// /app/<key> link serves without login ONLY while an explicit publish
// record is live (see modules/factories/deploy/publish.js). Unpublished
// or unknown keys fall through untouched, so the auth gate still
// protects every unpublished preview/app page exactly as before.
import { hasBody } from "../../modules/preview-deploy/backend.js";
import { publishedArtifact } from "../../modules/factories/deploy/publish.js";

export const requestOrigin = (req) => {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",").pop().trim()
    || (req.socket?.encrypted ? "https" : "http");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",").pop().trim();
  return host ? `${proto}://${host}` : "";
};

export async function handlePublishedRoutes(ctx, req, res, url, path) {
  const m = path.match(/^\/app\/([a-f0-9]{16})(?:\/v\/(\d+))?\/?$/);
  if (!m || req.method !== "GET") return;
  const { store, json, storageUnavailableBody, refreshStore } = ctx;
  try { await refreshStore(); } catch (e) { return json(res, 503, storageUnavailableBody(e)); }
  const a = publishedArtifact(store, m[1], m[2] ? Number(m[2]) : null);
  if (!a || !hasBody(a)) return; // not published -> auth gate decides
  const isHtml = /\.html?$/i.test(a.name) || /<html[\s>]/i.test(a.content.slice(0, 2000));
  res.writeHead(200, { "content-type": isHtml ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "sandbox allow-scripts allow-popups; default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src data: https:; font-src data: https:; connect-src https:",
    "x-content-type-options": "nosniff", "x-wais-published": "1" });
  return res.end(a.content);
}
