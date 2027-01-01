// Usage: node scripts/db-cleanup.mjs [--confirm] [--keep-days=14]
// Dry-run default. Exports backup JSON first; only --confirm writes DB.
import { writeFileSync } from "node:fs";
import { planCleanup } from "../modules/storage/cleanup.js";
const confirm = process.argv.includes("--confirm");
const keepDays = Number((process.argv.find(a=>a.startsWith("--keep-days="))||"").split("=")[1]) || 14;
if (!process.env.DATABASE_URL) { console.error("DATABASE_URL missing — nothing done"); process.exit(2); }
const pg = (await import("pg")).default;
const client = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
await client.connect();
const { rows } = await client.query("SELECT value FROM beast_store LIMIT 1");
if (!rows.length) { console.log("empty store"); process.exit(0); }
const backup = `beast-backup-${new Date().toISOString().replace(/[:.]/g,"-")}.json`;
writeFileSync(backup, JSON.stringify(rows[0].value));
const { data, counts } = planCleanup(rows[0].value, { keepDays });
console.log("backup:", backup); console.table(counts);
if (!confirm) { console.log("DRY-RUN — rerun with --confirm to apply"); await client.end(); process.exit(0); }
await client.query("UPDATE beast_store SET value=$1::jsonb", [JSON.stringify(data)]);
console.log("APPLIED"); await client.end();
