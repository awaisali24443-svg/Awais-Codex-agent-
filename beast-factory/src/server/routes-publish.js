// Public published-app serving. Runs BEFORE the auth gate: a stable
// /app/<key> link serves without login ONLY while an explicit publish
// record is live (see modules/factories/deploy/publish.js). Unpublished
// or unknown keys fall through untouched, so the auth gate still
// protects every unpublished preview/app page exactly as before.
import { hasBody } from "../../modules/preview-deploy/backend.js";
import { publishedArtifact } from "../../modules/factories/deploy/publish.js";

// Publish-URL origin (M11): forwarded host/proto are honoured ONLY
// behind a known proxy (Vercel, or BEAST_TRUST_PROXY=1 — same rule as
// clientIpFor/secHeaders). On a bare bind any client could otherwise
// send x-forwarded-host: evil.example on a publish/restore request and
// bake an attacker host into the stored stable/live URLs. The Host
// header itself is syntax-validated (no userinfo/path/CRLF), the proto
// is allowlisted, BEAST_PUBLIC_ORIGIN pins the origin outright when
// set, and BEAST_ALLOWED_HOSTS (comma list) rejects foreign hosts.
const HOST_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/i;
const validHost = (h) => {
  if (!h || h.length > 253) return "";
  if (/^\[[0-9a-f:]+\](:\d{1,5})?$/i.test(h)) { // IPv6 literal (local dev)
    const p = h.match(/:(\d{1,5})$/)?.[1];
    return p && Number(p) > 65535 ? "" : h.toLowerCase();
  }
  if (!HOST_RE.test(h)) return "";
  const port = h.match(/:(\d{1,5})$/)?.[1];
  if (port && Number(port) > 65535) return "";
  return h.toLowerCase();
};
export const requestOrigin = (req, env = process.env) => {
  const pinned = String(env.BEAST_PUBLIC_ORIGIN || "").trim().replace(/\/+$/, "");
  if (pinned) {
    try {
      const u = new URL(pinned);
      if ((u.protocol === "https:" || u.protocol === "http:") && validHost(u.host)) return u.origin;
    } catch { /* invalid pin: fall through to request-derived origin */ }
  }
  const trustProxy = env.VERCEL === "1" || env.BEAST_TRUST_PROXY === "1";
  const fwdProto = trustProxy
    ? String(req.headers?.["x-forwarded-proto"] || "").split(",").pop().trim().toLowerCase() : "";
  const proto = fwdProto === "https" || fwdProto === "http"
    ? fwdProto : (req.socket?.encrypted ? "https" : "http");
  const rawHost = trustProxy && req.headers?.["x-forwarded-host"]
    ? String(req.headers["x-forwarded-host"]).split(",").pop().trim()
    : String(req.headers?.host || "").trim();
  const host = validHost(rawHost);
  if (!host) return "";
  const allowed = String(env.BEAST_ALLOWED_HOSTS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (allowed.length && !allowed.includes(host) && !allowed.includes(host.replace(/:\d+$/, ""))) return "";
  return `${proto}://${host}`;
};

export async function handlePublishedRoutes(ctx, req, res, url, path) {
  const m = path.match(/^\/app\/([a-f0-9]{16})(?:\/v\/(\d{1,9}))?\/?$/);
  if (!m || (req.method !== "GET" && req.method !== "HEAD")) return;
  const { store, json, storageUnavailableBody, refreshStore } = ctx;
  // Unauthenticated: reuse a just-completed refresh (M6) instead of
  // forcing a Postgres round-trip per hit; unpublish still lands
  // within the window + the store's own refresh TTL.
  try { await refreshStore({ maxAgeMs: 4000 }); } catch (e) { return json(res, 503, storageUnavailableBody(e)); }
  const a = publishedArtifact(store, m[1], m[2] ? Number(m[2]) : null);
  if (!a || !hasBody(a)) return; // not published -> auth gate decides
  const content = typeof a.content === "string" ? a.content : String(a.content ?? "");
  const isHtml = /\.html?$/i.test(String(a.name || "")) || /<html[\s>]/i.test(content.slice(0, 2000));
  res.writeHead(200, { "content-type": isHtml ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "sandbox allow-scripts allow-popups; default-src 'none'; script-src 'unsafe-inline' https:; style-src 'unsafe-inline' https:; img-src data: https:; font-src data: https:; connect-src https:",
    "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "x-wais-published": "1" });
  return res.end(req.method === "HEAD" ? undefined : content);
}
