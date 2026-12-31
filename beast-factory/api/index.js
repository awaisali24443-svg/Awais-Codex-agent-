// Vercel serverless entry — exports the exact same handler as local/Render
// (`npm start` -> src/server.js). vercel.json rewrites /, /api/*, /healthz
// and static assets here, passing the original path as ?__path= so the
// handler sees the real URL. One global GEMINI_API_KEY from env; per-factory
// key UI stays inactive. DATABASE_URL set -> Postgres (persistent);
// unset -> /tmp JSON store (ephemeral, resets on cold start).
import { createApp } from "../src/server.js";

// One app per warm function instance; state lives in the store file.
const { handler } = createApp();

export function normalizeUrl(rawUrl) {
  let url;
  try { url = new URL(rawUrl || "/", "http://x"); }
  catch { return "/"; } // malformed rawUrl: shell, never a throw (L1)
  const original = url.searchParams.get("__path");
  if (!original) return rawUrl || "/";
  url.searchParams.delete("__path");
  // __path is rewrite-supplied, not trusted input: it must be a plain
  // absolute path. Absolute URLs, protocol-relative //host, backslashes
  // and control chars are routing-poisoning attempts — drop to shell.
  // An embedded ?query in __path is split out and merged (outer params
  // win) instead of producing a duplicate-? URL for the router.
  if (original.length > 2048 || !original.startsWith("/") || original.startsWith("//")
    || /[\\\s\x00-\x1f\x7f]/.test(original)) return "/";
  const [pathOnly, embeddedQs] = original.split("?", 2);
  if (!pathOnly.startsWith("/") || pathOnly.startsWith("//")) return "/";
  if (embeddedQs) for (const [k, v] of new URLSearchParams(embeddedQs))
    if (!url.searchParams.has(k)) url.searchParams.set(k, v);
  const qs = url.searchParams.toString();
  return pathOnly + (qs ? `?${qs}` : "");
}

export default function vercelHandler(req, res) {
  req.url = normalizeUrl(req.url);
  return handler(req, res);
}

// A mission is one model request; give it room beyond the default timeout.
export const config = { maxDuration: 60 };
