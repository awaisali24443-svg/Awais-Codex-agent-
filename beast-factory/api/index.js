// Vercel serverless entry — exports the exact same handler as local/Render
// (`npm start` -> src/server.js). vercel.json rewrites /, /api/*, /healthz
// and static assets here, passing the original path as ?__path= so the
// handler sees the real URL. One global GEMINI_API_KEY from env; per-factory
// key UI stays inactive. Data store defaults to /tmp on Vercel (ephemeral —
// resets on cold start until Postgres via schema.sql is wired).
import { createApp } from "../src/server.js";

// One app per warm function instance; state lives in the store file.
const { handler } = createApp();

export function normalizeUrl(rawUrl) {
  const url = new URL(rawUrl || "/", "http://x");
  const original = url.searchParams.get("__path");
  if (!original) return rawUrl;
  url.searchParams.delete("__path");
  const qs = url.searchParams.toString();
  return original + (qs ? `?${qs}` : "");
}

export default function vercelHandler(req, res) {
  req.url = normalizeUrl(req.url);
  return handler(req, res);
}

// A mission is one model request; give it room beyond the default timeout.
export const config = { maxDuration: 60 };
