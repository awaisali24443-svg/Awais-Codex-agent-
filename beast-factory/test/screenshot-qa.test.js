import test from "node:test"; import assert from "node:assert/strict";
import { screenshotQaLoop, parseCritique, critiquePrompt, MAX_FIX_ITERATIONS } from "../modules/orchestration/screenshot-qa.js";
const page = (extra="") => [{ name:"index.html", owner:"code", step:1, content:`<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>body{font-family:sans-serif;color:#111;background:#fff}h1{font-size:48px}a:hover{color:red}a:focus{outline:2px solid}@media(max-width:600px){h1{font-size:32px}}.b{min-height:44px;padding:12px;display:inline-block;background:#5b3413;color:#fff;border-radius:12px}section{padding:48px 20px;max-width:900px;margin:auto}nav{display:flex;justify-content:space-between;padding:16px 20px}header{padding:64px 20px;text-align:center}h2{font-size:32px}p{line-height:1.6;font-size:18px}.w-actionbar{position:fixed;bottom:0;left:0;right:0;display:flex;background:#111}.w-actionbar a{flex:1;color:#fff;text-align:center;padding:14px;min-height:44px}footer{padding:32px;text-align:center}.card{background:#faf6f0;border:1px solid #e8dcc8;border-radius:16px;padding:24px;box-shadow:0 8px 24px rgba(0,0,0,.08);transition:transform .2s}.card:hover{transform:translateY(-3px)}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:16px}.price{font-weight:700;color:#5b3413}input,button{font:inherit;padding:12px;border-radius:10px}button{background:#5b3413;color:#fff;border:0;min-height:44px}</style></head><body><nav><a href="tel:+923001234567">Call</a></nav><header><h1>Noor Coffee</h1><p>Fresh coffee daily in Lahore, open 8am to 10pm.</p><a class="b" href="#menu">Menu</a></header><section id="menu"><h2>Menu</h2><p>Espresso Rs 300 Latte Rs 450 Cappuccino Rs 500</p></section><section><h2>Hours</h2><p>8am-10pm</p></section><section><h2>Visit</h2><p>Main Boulevard Lahore</p></section><section><h2>About</h2><p>Family run coffee house serving Lahore since 2015 with fresh beans roasted weekly.</p></section><footer>Call us</footer><div class="w-actionbar"><a href="tel:+923001234567">Call</a><a href="#menu">Directions</a><a href="https://wa.me/923001234567">WhatsApp</a></div>${extra}</body></html>` }];
const shots = async () => ({ screenshots:[{viewport:"mobile"},{viewport:"desktop"}] });
test("clean pass, critique defects-only contract", async () => {
  assert.match(critiquePrompt({objective:"coffee"}), /defects list only/);
  const r = await screenshotQaLoop({ artifacts:page(), objective:"coffee landing page menu hours", capture:shots, critique:async()=>({defects:[]}), fix:async()=>page() });
  assert.equal(r.stop,"clean"); assert.equal(r.ok,true);
});
test("fix loop max 3 then stop, best kept", async () => {
  let n=0; const r = await screenshotQaLoop({ artifacts:page(), objective:"coffee", capture:shots,
    critique:async()=>({defects:[{kind:"spacing",severity:"blocker",viewport:"mobile",where:"hero"+(++n),detail:"cramped",fix:"add padding"}]}),
    fix:async({artifacts})=>page("<!--"+Math.random()+"-->") });
  assert.equal(r.stop,"max-iterations"); assert.equal(r.iterations,MAX_FIX_ITERATIONS);
});
test("screenshot unavailable honest null, parse guards", async () => {
  const r = await screenshotQaLoop({ artifacts:page(), objective:"coffee", capture:async()=>({screenshots:[]}), critique:async()=>({defects:[]}), fix:async()=>page() });
  assert.equal(r.stop,"screenshot-unavailable"); assert.equal(r.ok,null);
  assert.equal(parseCritique("nope").ok,false);
  assert.equal(parseCritique({defects:[{kind:"bogus",severity:"blocker",detail:"x",fix:"y"}]}).defects.length,0);
});
test("repeated defect stops early", async () => {
  const d={kind:"overlap",severity:"blocker",viewport:"mobile",where:"hero title",detail:"overlaps",fix:"reduce size"};
  const r = await screenshotQaLoop({ artifacts:page(), objective:"coffee", capture:shots, critique:async()=>({defects:[d]}), fix:async()=>page("<!--x"+Math.random()+"-->") });
  assert.equal(r.stop,"defect-repeat");
});
