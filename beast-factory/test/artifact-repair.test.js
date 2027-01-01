import test from "node:test"; import assert from "node:assert";
import { repairArtifactHtml, menuFromObjective } from "../modules/orchestration/artifact-repair.js";
import { uiQualityGate } from "../modules/orchestration/ui-gate.js";
import { renderedDomGate } from "../modules/orchestration/rendered-dom-gate.js";
const objective="chai dhaba landing page menu Doodh Patti Rs 150, Kashmiri Chai Rs 250, Bun Kebab Rs 200 WhatsApp order button";
const weak=`<html><head><style>:root{--bg:#fff;--accent:#a50;--ink:#111}body{font-family:sans-serif}${"p{margin:8px}".repeat(80)}</style></head><body><header><nav>Chai</nav></header><section><h1>☕ Chai Dhaba</h1><button>🍵</button><a href="https://wa.me/123">💬</a></section><section><h2>Our Menu</h2><div id="menu"></div></section><section><h2>About</h2><p>Hot chai.</p></section><footer>Chai</footer><script>const items=[{n:"Doodh Patti",p:150}];document.getElementById("menuItems").innerHTML=items.map(i=>i.n).join("")</script></body></html>`;
test("menu parsed from objective only",()=>assert.deepEqual(menuFromObjective(objective).map(i=>i.name),["Doodh Patti","Kashmiri Chai","Bun Kebab"]));
test("empty menu/3 sections/emoji repaired, gates pass those checks",()=>{
  const {html,changed}=repairArtifactHtml(weak,objective); assert.ok(changed);
  assert.ok((html.match(/<section\b/gi)||[]).length>=4);
  for(const t of ["Doodh Patti — Rs 150","Kashmiri Chai — Rs 250","Bun Kebab — Rs 200","Order on WhatsApp"])assert.ok(html.includes(t),t);
  assert.ok(!/☕|🍵|💬/.test(html)); assert.ok(/@media \(max-width/.test(html));
  const ui=uiQualityGate([{name:"index.html",owner:"code",content:html}],objective);
  assert.ok(!ui.findings.some(f=>["ui:section-depth","ui:responsive-css","ui:responsive-meta"].includes(f.check)),JSON.stringify(ui.findings));
  const dom=renderedDomGate([{name:"index.html",owner:"code",content:html}],objective);
  assert.ok(dom.ok,JSON.stringify(dom.findings));
});
test("good page unchanged menu not duplicated",()=>{
  const good=weak.replace('<div id="menu"></div>',"<ul><li>Doodh Patti Rs 150</li><li>Kashmiri Chai Rs 250</li><li>Bun Kebab Rs 200</li></ul>");
  const {html}=repairArtifactHtml(good,objective);
  assert.equal((html.match(/Kashmiri Chai/g)||[]).length,1);
});
