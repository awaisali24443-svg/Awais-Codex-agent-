import test from "node:test"; import assert from "node:assert/strict";
import { readAppJs } from "./app-js-source.js";
import { readFileSync } from "node:fs";
import { previewAssert, fullQaGate, previewPerRun, GOLDEN_EVALS_V2, scoreGoldenV2, approvalView } from "../modules/orchestration/better.js";
import { changedRecords, parityReport, perTableMode } from "../modules/storage/per-table.js";
import { emptyState } from "../modules/storage/backend.js";
import { componentCss, TOKEN_SETS } from "../modules/templates/backend.js";
const good={name:"index.html",content:`<!doctype html><html lang="en"><head><title>Shop</title><meta name="viewport" content="width=device-width, initial-scale=1"><style>${componentCss(TOKEN_SETS.commerce)}</style></head><body id="top"><header class="w-nav"><div class="w-wrap w-nav-in"><a class="w-logo" href="#top">Shop</a></div></header><main><section class="w-hero"><div class="w-wrap"><h1 class="w-h1">Welcome to our shop</h1><p class="w-lead">Fresh goods every day for everyone in town, baked and packed each morning.</p><button class="w-btn">Order now</button></div></section><section class="w-section"><div class="w-wrap"><h2 class="w-h2">Products</h2><div class="w-grid"><article class="w-card"><h3 class="w-h3">Daily bread</h3><p class="w-muted">Fresh from the oven.</p><p class="w-price">Rs 120</p></article></div></div></section><section class="w-section w-section--alt"><div class="w-wrap"><h2 class="w-h2">About</h2><p>Family run since 2010.</p></div></section><section class="w-section"><div class="w-wrap"><h2 class="w-h2">Contact</h2><p>Open 9am-9pm daily.</p></div></section></main><footer class="w-footer"><div class="w-wrap">Shop</div></footer></body></html>`};
test("better: preview assert passes good page, blocks blank page",()=>{
  assert.equal(previewAssert([good]).ok,true);
  assert.ok(previewAssert([good]).passed>=8);
  const blank=previewAssert([{name:"index.html",content:"<html><body></body></html>"}]);
  assert.equal(blank.ok,false); assert.equal(blank.browserRun,false);
  assert.equal(fullQaGate([good]).ok,true);
});
test("better: preview-per-run hash-bound, no fake URL without registry",()=>{
  const orch={checkpoints:[{afterStep:2,at:"t",artifactHashes:[{name:"index.html",hash:"abc"}]}]};
  const [r]=previewPerRun(orch,[]); assert.equal(r.previewPath,null); assert.match(r.note,/no public URL/);
  const [r2]=previewPerRun(orch,[{id:"a1",sha256:"abc123",content:"x"}]); assert.equal(r2.previewPath,"/preview/a1");
});
test("better: golden evals expanded to 20, score checks",()=>{
  assert.equal(GOLDEN_EVALS_V2.length,20);
  const s=scoreGoldenV2({steps:[{owner:"code",status:"done"},{owner:"qa",status:"done"}],spans:[{}],checkpoints:[{}],modelCalls:2,budget:{maxModelCalls:25}},{artifacts:[good]});
  assert.equal(s.score,100);
});
test("better: approval view + frontend button + timeline wired",()=>{
  const v=approvalView({steps:[{n:3,owner:"deploy",title:"Deploy site",detail:"publish",requiresApproval:true,approved:false,status:"pending"}]});
  assert.equal(v.length,1); assert.match(v[0].why,/approval/);
  const app=readAppJs();
  const srv=readFileSync(new URL("../src/server/routes-mission-actions.js",import.meta.url),"utf8");
  const css=readFileSync(new URL("../public/styles.css",import.meta.url),"utf8");
  assert.match(app,/data-orch-approve/); assert.match(app,/missionTimeline/);
  assert.match(app,/Approval needed/); assert.match(srv,/orchestration\\\/approve/);
  assert.match(css,/\.approval-box/); assert.match(css,/prefers-reduced-motion/);
});
test("better: per-table strangler shadow diff + parity, off by default",()=>{
  assert.equal(perTableMode({}),"off"); assert.equal(perTableMode({BEAST_PER_TABLE:"shadow"}),"shadow");
  const base=emptyState(), data=emptyState();
  data.missions.push({id:"m1",title:"t"});
  assert.deepEqual(changedRecords(base,data).map(r=>r.id),["m1"]);
  assert.equal(parityReport(data,[{collection:"missions",id:"m1",value:{id:"m1",title:"t"}}]).ok,true);
  assert.equal(parityReport(data,[]).missing,1);
});
