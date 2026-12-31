// WAIS Studio server — thin composition root over modules/* (Helium layout) — stateless HTTP, LOGIN REQUIRED (Step 1, 2026-12-30: server refuses every data request without login), SSE live log.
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
import { startServer } from "./server/boot.js";

export { createApp } from "./server/app.js";
export { httpStatusForError, clientIpFor, isServerless, defaultDataPath } from "./server/http-helpers.js";

if (import.meta.url === `file://${process.argv[1]}`) startServer();
