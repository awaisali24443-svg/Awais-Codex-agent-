// HTTP helpers for Awais Codex server (split from src/server.js, mechanical).
import { redactDbError } from "../../modules/storage/backend.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

// BF-05: proper HTTP error classes — client errors 4xx, storage/provider
// 503, unexpected 500 (never masquerade as 400), every error a request id.
export function httpStatusForError(e) {
  if (Number.isInteger(e?.statusCode)) return e.statusCode;
  const m = String(e?.message || "");
  if (/not found/.test(m)) return 404;
  if (/tenancy violation|not allowlisted|forbidden/.test(m)) return 403;
  if (/illegal transition|not in verify|not running|nothing to poll|no Antigravity interaction|already|conflict|lease|claim/.test(m)) return 409;
  if (/quota cap|request cap|rate limit|too many/.test(m)) return 429;
  if (/Postgres|storage|unreachable|not configured|key not configured/.test(m)) return 503;
  if (/required|must be|unknown|bad |too long|too large|invalid|looks too|cannot run a text mission/.test(m)) return 400;
  return 500;
}

// BF-17: x-forwarded-for is only trustworthy behind a known proxy
// (Vercel sets it; BEAST_TRUST_PROXY=1 opts in elsewhere). On a bare
// bind any client could spoof it to dodge/frame the auth lockout, so
// the socket address is used there. Behind the proxy the LAST hop is
// the one the platform appended — earlier hops are client-supplied and
// spoofable, so they must never key the lockout.
export function clientIpFor(req, env = process.env) {
  const trustProxy = env.VERCEL === "1" || env.BEAST_TRUST_PROXY === "1";
  const raw = trustProxy ? (req.headers["x-forwarded-for"] || req.socket?.remoteAddress) : req.socket?.remoteAddress;
  const hops = String(raw || "unknown").split(",").map((x) => x.trim()).filter(Boolean);
  return hops[hops.length - 1] || "unknown";
}

// CSRF defense for cookie-authenticated mutations (bug #19): SameSite=Lax
// stops most cross-site POSTs, but same-site subdomain pages can still
// send the cookie with a simple (no-preflight) request. Browsers always
// attach Origin to POST/PATCH/DELETE fetches and form posts, so when an
// Origin (or, failing that, a Referer) is present its host must be ours.
// Requests with neither header are non-browser API clients (x-access-key
// / curl / tests) — a browser attacker cannot suppress Origin on a
// mutation, so allowing headerless requests preserves the API contract.
// Sec-Fetch-Site, when present, must be same-origin/none: same-site
// means a sibling subdomain, which is exactly the residual attacker.
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
export function csrfOriginOk(req, env = process.env) {
  if (!MUTATING_METHODS.has(req?.method)) return true;
  const headers = req.headers || {};
  const fetchSite = String(headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return false;
  const trustProxy = env.VERCEL === "1" || env.BEAST_TRUST_PROXY === "1";
  const ownHosts = new Set();
  if (headers.host) ownHosts.add(String(headers.host).trim().toLowerCase());
  if (trustProxy && headers["x-forwarded-host"])
    ownHosts.add(String(headers["x-forwarded-host"]).split(",").pop().trim().toLowerCase());
  const check = (value) => {
    let u; try { u = new URL(String(value)); } catch { return false; } // incl. Origin: null (sandboxed/opaque)
    if (!ownHosts.has(u.host.toLowerCase())) return false;
    // Behind a known proxy the scheme is known too: an http Origin for an
    // https deployment is a different (downgraded) origin.
    if (trustProxy && headers["x-forwarded-proto"]) {
      const proto = String(headers["x-forwarded-proto"]).split(",").pop().trim().toLowerCase();
      if (proto && u.protocol !== `${proto}:`) return false;
    }
    return true;
  };
  if (headers.origin) return check(headers.origin);
  if (headers.referer) return check(headers.referer);
  return true;
}

// Only application/json (optionally +json suffix / charset params) may
// carry a JSON body: a cross-site form can only send text/plain,
// urlencoded or multipart without a CORS preflight, so this alone
// closes the simple-request CSRF vector even where Origin is absent.
export function isJsonContentType(req) {
  const ct = String(req?.headers?.["content-type"] || "").split(";")[0].trim().toLowerCase();
  return ct === "application/json" || /^application\/[\w.+-]+\+json$/.test(ct);
}

// beast-factory root (this file lives in src/server/).
export const rootDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// Storage: DATABASE_URL set -> Postgres (Neon HTTP / Supabase pg; persistent across
// Vercel cold starts). Unset -> JSON file: /tmp on serverless (EPHEMERAL,
// resets on cold start), data/store.json locally. BEAST_DATA overrides path.
export const isServerless = (env = process.env) => env.VERCEL === "1" || env.BEAST_SERVERLESS === "1";
export const defaultDataPath = (env = process.env) =>
  env.BEAST_DATA || (isServerless(env) ? "/tmp/beast-factory-store.json" : join(rootDir, "data/store.json"));

// Per-app HTTP plumbing: security headers, request context, JSON/body
// parsing and the static-file cache. Bodies moved verbatim from createApp.
export function createHttpHelpers(ctx) {
  const { store, env, isProd } = ctx;
  // Security headers (hardening 2 adds Permissions-Policy, COOP/CORP,
  // and HSTS on https/prod only — HSTS over plain-http localhost would
  // pin a dev origin to https and break local testing).
  const secHeaders = (req) => {
    const trustProxy = env.VERCEL === "1" || env.BEAST_TRUST_PROXY === "1";
    const https = isProd || (trustProxy && String(req?.headers?.["x-forwarded-proto"] || "").split(",").pop().trim() === "https");
    return { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
      "permissions-policy": "microphone=(self), camera=(), geolocation=(), payment=()",
      "cross-origin-opener-policy": "same-origin", "cross-origin-resource-policy": "same-origin",
      ...(https ? { "strict-transport-security": "max-age=31536000; includeSubDomains" } : {}),
      // CSP (Helium defect): same-origin only; inline styles allowed for the
      // control room's style attributes, no inline/eval scripts, no framing.
      "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" };
  };
  // Mutating responses wait for the Postgres write to land — success means
  // persisted. A failed flush is an honest 500, never a fake success.
  const reqCtx = new AsyncLocalStorage(); // declared before onTransition uses it at runtime
  const jsonGzCache = new Map(); // etag -> gzipped JSON body (bounded in json())
  const json = async (res, code, obj, extraHeaders = {}) => {
    if (reqCtx.getStore()) reqCtx.getStore().responseStarted = true; // route dispatch: response claimed
    const pending = reqCtx.getStore()?.pendingWhatsApp;
    // Ack-fast (WhatsApp webhook): never await pending work here — that
    // defeated the 202 ack and made Meta retry/timeout.
    if (reqCtx.getStore() && !reqCtx.getStore().ackFast && reqCtx.getStore().method !== "GET" && pending?.size)
      await Promise.allSettled([...pending]);
    if (reqCtx.getStore() && reqCtx.getStore().method !== "GET" && code < 400) {
      try { await store.flush(); }
      catch (e) { code = 500; obj = { error: `storage write failed: ${redactDbError(e, env.DATABASE_URL)}` }; }
    }
    const payload = Buffer.from(JSON.stringify(obj));
    const req0 = reqCtx.getStore()?.req;
    // Poll speed (mobile data): GET 200 gets a content ETag; an unchanged
    // /api/state poll answers 304 with no body instead of re-sending the
    // whole board every 2s.
    const etag = reqCtx.getStore()?.method === "GET" && code === 200
      ? '"' + createHash("sha256").update(payload).digest("hex").slice(0, 20) + '"' : null;
    // Authed JSON is never shared-cacheable (bug #31): default
    // private/no-store, and a caller-supplied cache-control may only
    // narrow that (e.g. catalogue private/max-age) — "public" is
    // rewritten to "private", s-maxage dropped. Extra headers also may
    // not override the security/content-type headers below.
    const { "cache-control": extraCache, ...restExtra } = extraHeaders;
    let cacheControl = extraCache
      ? String(extraCache).replace(/\bpublic\b/gi, "private").replace(/,?\s*s-maxage=[^,]*/gi, "")
      : "private, no-store";
    if (!/\b(private|no-store|no-cache)\b/i.test(cacheControl)) cacheControl = `private, ${cacheControl}`;
    if (etag && req0?.headers?.["if-none-match"] === etag) {
      res.writeHead(304, { ...restExtra, etag, "cache-control": cacheControl, ...secHeaders(req0) });
      return res.end();
    }
    const gz = payload.length > 4096 && /\bgzip\b/.test(req0?.headers?.["accept-encoding"] || "");
    res.writeHead(code, { ...restExtra, "content-type": "application/json", "cache-control": cacheControl, "x-request-id": reqCtx.getStore()?.requestId || randomUUID(), ...secHeaders(req0), ...(etag ? { etag } : {}), ...(gz ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}) });
    if (!gz) return res.end(payload);
    // Gzip cache keyed by content ETag: identical poll payloads (the
    // common case between changes) skip re-compressing ~100KB+ on
    // serverless CPU every few seconds. Bounded, oldest evicted.
    let gzBuf = etag ? jsonGzCache.get(etag) : null;
    if (!gzBuf) {
      gzBuf = gzipSync(payload);
      if (etag) { jsonGzCache.set(etag, gzBuf); if (jsonGzCache.size > 8) jsonGzCache.delete(jsonGzCache.keys().next().value); }
    }
    res.end(gzBuf);
  };
  const body = (req) => new Promise((resolve, reject) => {
    // Collect Buffers and decode ONCE: string-concatenating chunks corrupts
    // multi-byte UTF-8 (Urdu objectives) split across a chunk boundary into
    // U+FFFD replacement characters — silent data damage on exactly the
    // text this app is used with.
    const chunks = []; let size = 0, settled = false, tooLarge = false;
    const fail = (e) => { if (!settled) { settled = true; reject(e); } };
    req.on("data", (c) => {
      size += c.length;
      // Drain-and-discard past the cap, then answer 413 on end: destroying
      // the socket gave clients ECONNRESET instead of the honest error.
      if (size > 4_500_000) { tooLarge = true; chunks.length = 0; return; }
      if (!tooLarge) chunks.push(c);
    });
    req.on("end", () => {
      if (settled) return;
      if (tooLarge) { const e = new Error("request body too large"); e.statusCode = 413; return fail(e); }
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text) { settled = true; return resolve({}); } // bodyless POSTs (logout, clear-key) stay valid
      // Content-Type enforcement (bug #19): a non-empty body must be
      // declared JSON. Checked after draining so the client gets the
      // honest 415 instead of a reset socket.
      if (!isJsonContentType(req)) { const e = new Error("request body must be sent as application/json"); e.statusCode = 415; return fail(e); }
      let parsed; try { parsed = JSON.parse(text); } catch { const e = new Error("request body must be valid JSON"); e.statusCode = 400; return fail(e); }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { const e = new Error("request body must be a JSON object"); e.statusCode = 400; return fail(e); }
      settled = true; resolve(parsed);
    });
    req.on("error", fail);
  });
  // Raw body for the WhatsApp webhook: Meta's HMAC signature is over the
  // exact bytes, so JSON parsing happens after verification.
  const rawBody = (req) => new Promise((resolve, reject) => {
    const chunks = []; let size = 0, tooLarge = false;
    req.on("data", (c) => { size += c.length; if (size > 1_000_000) { tooLarge = true; chunks.length = 0; return; } if (!tooLarge) chunks.push(c); });
    req.on("end", () => { if (tooLarge) { const e = new Error("request body too large"); e.statusCode = 413; return reject(e); } resolve(Buffer.concat(chunks)); });
    req.on("error", reject);
  });

  // Static speed (mobile data): in-memory cache + ETag/304 + gzip.
  // Was readFileSync + no-cache full body every load (app.js ~104KB).
  const staticCache = new Map();
  const serveStatic = (req, res, file, ctype) => {
    if (reqCtx.getStore()) reqCtx.getStore().responseStarted = true; // route dispatch: response claimed
    let ent = staticCache.get(file);
    if (!ent) { const buf = readFileSync(file); ent = { buf, gz: gzipSync(buf), etag: '"' + createHash("sha256").update(buf).digest("hex").slice(0, 16) + '"' }; staticCache.set(file, ent); }
    const headers = { "content-type": ctype, "cache-control": "no-cache", etag: ent.etag, vary: "accept-encoding", ...secHeaders(req) };
    if (req.headers["if-none-match"] === ent.etag) { res.writeHead(304, headers); return res.end(); }
    if (/\bgzip\b/.test(req.headers["accept-encoding"] || "")) { res.writeHead(200, { ...headers, "content-encoding": "gzip" }); return res.end(ent.gz); }
    res.writeHead(200, headers); return res.end(ent.buf);
  };
  return { secHeaders, reqCtx, json, body, rawBody, serveStatic, csrfOriginOk, isJsonContentType };
}
