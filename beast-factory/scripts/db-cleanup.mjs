// Usage: node scripts/db-cleanup.mjs [--confirm] [--hard-cap] [--keep-days=14] [--keep-missions=50]
// Dry-run default. Exports backup JSON first; only --confirm writes DB.
// Writer warning: a running app rewrites its in-memory document and
// can overwrite SQL-side cleanup. Pause the app first, or rely on the
// in-app trimState caps (load/persist/merge) to keep it trimmed.
// --hard-cap: latest N missions + active/published only (recency
// alone keeps nothing) — Awais 2027-01-01 latest-50 choice.
import { writeFileSync } from "node:fs";
import { planCleanup } from "../modules/storage/cleanup.js";
const confirm = process.argv.includes("--confirm");
const hardCap = process.argv.includes("--hard-cap");
const arg = (n, d) => Number((process.argv.find(a=>a.startsWith(`--${n}=`))||"").split("=")[1]) || d;
const keepDays = arg("keep-days", 14), keepMissions = arg("keep-missions", 50);
if (!process.env.DATABASE_URL) { console.error("DATABASE_URL missing — nothing done"); process.exit(2); }
const pg = (await import("pg")).default;
const client = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
await client.connect();
const { rows } = await client.query("SELECT value, version FROM beast_store WHERE key='state'");
if (!rows.length) { console.log("empty store"); await client.end(); process.exit(0); }
const backup = `beast-backup-${new Date().toISOString().replace(/[:.]/g,"-")}.json`;
writeFileSync(backup, JSON.stringify(rows[0].value));
const { data, counts } = planCleanup(rows[0].value, { keepDays, keepMissions, hardCap });
console.log("backup:", backup, "version:", rows[0].version, "hardCap:", hardCap); console.table(counts);
if (!confirm) { console.log("DRY-RUN — pause the app writer, then rerun with --confirm to apply"); await client.end(); process.exit(0); }
// Version-guarded: if the app wrote since our read, abort instead of
// clobbering its newer state.
const res = await client.query(
  "UPDATE beast_store SET value=$1::jsonb, version=version+1, updated_at=now() WHERE key='state' AND version=$2 RETURNING version",
  [JSON.stringify(data), rows[0].version]);
if (!res.rows.length) { console.error("ABORTED — state version changed (app still writing?). Pause writer and retry."); await client.end(); process.exit(3); }
console.log("APPLIED version:", res.rows[0].version); await client.end();
