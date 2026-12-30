#!/usr/bin/env node
// Real browser gate CLI (Step 3): node scripts/browser-gate.mjs <file.html>
// Exit 0 pass, 1 blocker findings, 2 playwright/Chromium unavailable.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { playwrightGate } from "../modules/orchestration/browser-gate.js";
const file = process.argv[2];
if (!file) { console.error("usage: node scripts/browser-gate.mjs <file.html>"); process.exit(2); }
const content = await readFile(file, "utf8");
const r = await playwrightGate([{ name: basename(file), content }]);
console.log(JSON.stringify({ ...r, screenshots: r.screenshots.map(({ dataUrl, ...s }) => ({ ...s, hasScreenshot: Boolean(dataUrl) })) }, null, 2));
if (!r.available) process.exit(2);
process.exit(r.ok ? 0 : 1);
