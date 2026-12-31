// Awais Codex server — thin composition root over modules/* (Helium layout) — stateless HTTP, LOGIN REQUIRED (Step 1, 2026-12-30: server refuses every data request without login), SSE live log.
// Env: PORT, BEAST_ACCESS_KEY (owner login key; REQUIRED in production,
// fail-closed when unset), GEMINI_API_KEY
// (ONE global key), BEAST_VAULT_SECRET (encrypts key set via settings),
// BEAST_MOCK=1 (tests/demo only), BEAST_DATA (JSON store path),
// DATABASE_URL (Postgres: Neon HTTP for *.neon.tech, pg driver for
// Supabase/other hosts; persistent — preferred on Vercel).
// Implementation split into src/server/* (app factory, http helpers,
// auth gate, routes-*, planner, supervisor, boot). This file is the thin
// entry/shim: it re-exports everything it always exported and keeps the
// start-on-run behavior (`npm start` -> node src/server.js).
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startServer } from "./server/boot.js";

export { createApp } from "./server/app.js";
export { httpStatusForError, clientIpFor, isServerless, defaultDataPath } from "./server/http-helpers.js";

// Start-on-run check (L2): compare canonical file URLs, not a raw
// `file://${argv[1]}` string — the string form breaks on paths with
// spaces/percent-escapes and when invoked through a symlink.
const invokedAsMain = (() => {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(realpathSync(resolve(process.argv[1]))).href; }
  catch { return import.meta.url === pathToFileURL(resolve(process.argv[1])).href; }
})();
if (invokedAsMain) startServer();
