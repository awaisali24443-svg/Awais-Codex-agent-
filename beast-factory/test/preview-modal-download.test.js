import test from "node:test"; import assert from "node:assert"; import fs from "node:fs";
const app=fs.readFileSync(new URL("../public/app.js",import.meta.url),"utf8");
const css=fs.readFileSync(new URL("../public/styles.css",import.meta.url),"utf8");
test("preview modal shows immediately before version fetch",()=>{const fn=app.slice(app.indexOf("async function openPreview"));const i=fn.indexOf('modal.classList.remove("hidden")');const j=fn.indexOf('/api/artifacts/${encodeURIComponent(id)}');assert.ok(i>0&&j>i);});
test("toast above modal + download confirmation",()=>{assert.match(css,/\.toast\{[^}]*z-index:95/);assert.match(app,/✓ Downloaded/);assert.match(css,/\.preview-modal\{[^}]*z-index:80/);});
