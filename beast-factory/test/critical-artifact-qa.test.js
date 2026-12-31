import test from "node:test"; import assert from "node:assert/strict";
import { readAppJs } from "./app-js-source.js";
import { selectPrimaryArtifact } from "../modules/orchestration/backend.js";
import { fullQaGate } from "../modules/orchestration/better.js";
import fs from "node:fs";
// Fixture meets the UI-supremacy bar (tokens, hover/focus, media query,
// 4 sections, semantic nav/footer) — weak pages are QA blockers now.
const page = (n) => `<!doctype html><html lang="en"><head><title>Shop</title><meta name="viewport" content="width=device-width, initial-scale=1"><style>:root{--bg:#fff;--ink:#1c1c1e;--accent:#14532d}body{font-family:system-ui;background:var(--bg);color:var(--ink)}section{padding:56px 20px}.btn{display:inline-flex;min-height:50px;padding:13px 26px;background:var(--accent);color:#fff;border-radius:999px;transition:transform .16s ease}.btn:hover{transform:translateY(-2px)}:focus-visible{outline:3px solid var(--accent)}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(270px,100%),1fr));gap:22px}.card{background:#fff;border-radius:16px;padding:28px;box-shadow:0 10px 30px rgba(0,0,0,.12);transition:transform .28s ease}.card:hover{transform:translateY(-5px)}nav{display:flex;gap:24px;padding:16px 20px}footer{background:#1c1c1e;color:#fff;padding:40px 20px}h1{font-size:clamp(2.4rem,7vw,4rem);line-height:1.05}h2{font-size:clamp(1.8rem,4vw,2.6rem)}@media(max-width:640px){.btn{width:100%}nav{gap:12px}}</style></head><body id="top"><header><nav><a href="#top">Shop</a></nav><h1>Shop</h1><a class="btn" href="tel:+920000000000">Call</a></header><main><section>${"menu item ".repeat(n)}</section><section><h2>About</h2><p>Fresh daily.</p></section><section><h2>Gallery</h2><p>Photos</p></section><section><h2>Contact</h2><p>Open 9-9</p></section></main><footer>Shop</footer></body></html>`;
test("primary is 45KB code page, not 6KB QA report same name", () => {
  const bodies=[{name:"index.html",owner:"code",step:2,content:page(4500)},{name:"index.html",owner:"qa",gate:"qa",step:4,content:page(600)}];
  assert.equal(selectPrimaryArtifact(bodies).owner,"code");
  assert.ok(selectPrimaryArtifact(bodies).content.length>40000);
});
test("QA gate blocks test-report-as-landing and stub", () => {
  const report={name:"index.html",content:`<!doctype html><html><head><title>Test Report</title></head><body><h1>Test Report</h1>${"pass ".repeat(600)}</body></html>`};
  assert.equal(fullQaGate([report],"Build a landing page website").ok,false);
  assert.equal(fullQaGate([{name:"index.html",content:"<!doctype html><html><body><h1>Hi</h1></body></html>"}],"Build a landing page").ok,false); // stub
  assert.equal(fullQaGate([{name:"index.html",content:page(500)}],"Build a landing page").ok,true);
});
test("UI pins refs, auto-runs queued, elapsed persists, download toast", () => {
  const app=readAppJs();
  assert.match(app,/refIds\.has\(x\.id\)/); assert.match(app,/m\.status === "queued" && m\.plan/);
  assert.match(app,/o\.finishedAt/); assert.match(app,/Downloaded \$\{fileName\} \(\$\{body\.length\} bytes\)/);
  assert.match(app,/liveThinking\?\.live\) \? 2000/);
  const orch=fs.readFileSync(new URL("../modules/orchestration/step-runner.js",import.meta.url),"utf8")+fs.readFileSync(new URL("../modules/orchestration/supervisor.js",import.meta.url),"utf8");
  assert.match(orch,/qa.*-report\.html|report\.html/); assert.match(orch,/gateFailed/);
  assert.match(orch,/prior\?\.startedAt/);
});
