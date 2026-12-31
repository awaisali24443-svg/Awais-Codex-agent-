import test from "node:test"; import assert from "node:assert/strict";
import { readAppJs } from "./app-js-source.js";
import { selectPrimaryArtifact } from "../modules/orchestration/backend.js";
import { fullQaGate } from "../modules/orchestration/better.js";
import fs from "node:fs";
const page = (n) => `<!doctype html><html lang="en"><head><title>Shop</title><meta name="viewport" content="width=device-width"></head><body><header><h1>Shop</h1></header><section>${"menu item ".repeat(n)}</section></body></html>`;
test("primary is 45KB code page, not 6KB QA report same name", () => {
  const bodies=[{name:"index.html",owner:"code",step:2,content:page(4500)},{name:"index.html",owner:"qa",gate:"qa",step:4,content:page(600)}];
  assert.equal(selectPrimaryArtifact(bodies).owner,"code");
  assert.ok(selectPrimaryArtifact(bodies).content.length>40000);
});
test("QA gate blocks test-report-as-landing and stub", () => {
  const report={name:"index.html",content:`<!doctype html><html><head><title>Test Report</title></head><body><h1>Test Report</h1>${"pass ".repeat(600)}</body></html>`};
  assert.equal(fullQaGate([report],"Build a landing page website").ok,false);
  assert.equal(fullQaGate([{name:"index.html",content:page(10)}],"Build a landing page").ok,false);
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
