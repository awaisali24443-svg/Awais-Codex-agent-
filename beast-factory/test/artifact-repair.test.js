import test from "node:test"; import assert from "node:assert";
import { repairArtifactHtml, repairDeadLinks, menuFromObjective } from "../modules/orchestration/artifact-repair.js";
import { antiSlopGate } from "../modules/orchestration/anti-slop-gate.js";
import { uiQualityGate } from "../modules/orchestration/ui-gate.js";
import { renderedDomGate } from "../modules/orchestration/rendered-dom-gate.js";
import { a11yPerfGate } from "../modules/orchestration/a11y-perf-gate.js";
import { repairStepArtifacts } from "../modules/orchestration/artifact-repair.js";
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

const barberObjective="barber shop landing page services prices book appointment WhatsApp 0333 9810267 open 9am to 9pm";
const barber=`<!DOCTYPE html><html lang="en"><head><title>Sharp Cuts Barber</title><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{font-family:sans-serif}a:hover{opacity:.8}a:focus{outline:2px solid}@media (max-width:640px){h1{font-size:32px}}${"p{margin:8px}".repeat(60)}</style></head><body>
<header><a class="logo" href="#">Sharp Cuts</a><nav><a href="#">Services</a><a href="#">Prices</a><a href="#">About</a><a href="#">Contact</a></nav><a class="btn" href="#">Book Appointment</a></header>
<main><section class="hero"><h1>Sharp cuts, honest prices</h1><p>Walk-ins welcome, open 9am to 9pm.</p><a class="btn" href="#booking">Book now</a> <a href="#Services">See services</a> <a href="">Gallery</a> <a href="javascript:void(0)">Reviews</a></section>
<section><h2>Our Services</h2><p>Haircut, beard trim and shave by experienced barbers.</p></section>
<section id="rates"><h2>Price List</h2><p>Haircut Rs 500, beard Rs 300.</p></section>
<section><h2>About Us</h2><p>Family run barber shop in the bazaar since 2010.</p></section>
<section><h2>Contact</h2><p>Visit the shop or message us to book your chair.</p><a href="tel:+923339810267">Call us</a> <a href="#rates">Rates again</a></section></main>
<footer>Sharp Cuts <a href="#">Back to top</a> <a href="https://example.com">Partner</a></footer></body></html>`;
test("barber dead href=# links retargeted, QA dead-link blocker cleared",()=>{
  const {html,changed}=repairArtifactHtml(barber,barberObjective); assert.ok(changed);
  assert.ok(!/href\s*=\s*["']#["']|href\s*=\s*["']["']|javascript:/i.test(html),html.match(/href[^>]{0,40}/g)?.join(" "));
  const links=Object.fromEntries([...html.matchAll(/<a\b([^>]*)>([^<]+)<\/a>/g)]
    .map(m=>[m[2],(m[1].match(/href="([^"]*)"/)||[])[1]||null]));
  assert.equal(links["Sharp Cuts"],"#top"); assert.equal(links["Services"],"#services");
  assert.equal(links["Prices"],"#rates"); // Price List section, not hero/#services
  assert.equal(links["About"],"#about"); assert.equal(links["Contact"],"#contact");
  assert.equal(links["Book Appointment"],"https://wa.me/923339810267"); // supplied WhatsApp
  assert.equal(links["Book now"],"https://wa.me/923339810267"); // #booking missing-id
  assert.equal(links["See services"],"#services"); // case-mismatched anchor
  assert.equal(links["Gallery"],null); assert.equal(links["Reviews"],null); // no such section: inert, not fake
  assert.equal(links["Call us"],"tel:+923339810267"); assert.equal(links["Rates again"],"#rates");
  assert.equal(links["Partner"],"https://example.com"); assert.equal(links["Back to top"],"#top");
  const ids=[...html.matchAll(/ id="([^"]+)"/g)].map(m=>m[1]);
  assert.equal(new Set(ids).size,ids.length,"duplicate ids: "+ids.join(","));
  for(const id of ["top","services","rates","about","contact"])assert.ok(ids.includes(id),id);
  const slop=antiSlopGate([{name:"index.html",owner:"code",content:html}],barberObjective);
  assert.ok(!slop.findings.some(f=>f.check==="slop:dead-link"),JSON.stringify(slop.findings));
  assert.equal(repairArtifactHtml(html,barberObjective).html,html,"repair not idempotent");
});
test("dead book CTA without supplied phone lands on contact, invents nothing",()=>{
  const html=repairDeadLinks(`<html><body><header><a class="btn" href="#">Book Appointment</a></header><section><h2>Services</h2><p>Cuts and shaves for everyone in town.</p></section></body></html>`,"barber landing page");
  assert.ok(html.includes('href="#contact"')&&html.includes('id="contact"'),html);
  assert.ok(!/tel:|wa\.me/.test(html),"invented a phone/WhatsApp link");
});
test("dynamic JS href and data-href are not rewritten",()=>{
  const js=`<html><body><a data-href="#" href="#top">x</a><script>el.href="#"+id;</script><main id="top"></main></body></html>`;
  assert.equal(repairDeadLinks(js,""),js);
});
test("repaired chai page has unique ids (menu container not duplicated)",()=>{
  const {html}=repairArtifactHtml(weak,objective);
  const ids=[...html.matchAll(/ id="([^"]+)"/g)].map(m=>m[1]);
  assert.equal(new Set(ids).size,ids.length,"duplicate ids: "+ids.join(","));
});
test("tutor empty menu filled in place, tap targets, WhatsApp label, leaked price removed",()=>{
  const obj="tutor landing page fees Math Class Rs 3,000/month, English Class Rs 2,500/month contact WhatsApp order";
  const page=`<html><head><style>body{font-family:sans-serif}</style></head><body><section><h1>Tutor</h1><a href="https://wa.me/923001234567">Chat</a></section><section class="menu" id="menu"><h2>Fees</h2><ul><li>sickn Rs 33</li></ul></section><section><h2>About</h2><p>Classes.</p></section><section><h2>Contact</h2><p>Message.</p></section></body></html>`;
  const {html}=repairArtifactHtml(page,obj);
  assert.ok(html.includes("Math Class — Rs 3,000")&&html.includes("English Class — Rs 2,500"),html);
  assert.ok(!html.includes("sickn")&&!html.includes("Rs 33"),"leaked price row kept");
  assert.ok(html.includes("Order on WhatsApp"),"WhatsApp CTA label");
  assert.ok(/min-height:48px/.test(html),"tap target CSS");
  assert.equal((html.match(/id="menu"/g)||[]).length,1);
});

test("tel gate + bakery name/evidence: supplied phone gets tel sticky bar, exact title",()=>{
  const obj="Build a landing page for a bakery, menu Sourdough Rs 600, Croissant Rs 350, Cake Slice Rs 450, WhatsApp order, call 0300 1234567";
  const page=`<html><head><title>Golden Crust Bakery</title><style>body{font-family:sans-serif}${"p{margin:8px}".repeat(60)}</style></head><body><section><h1>Fresh bread</h1></section><section id="menu"><h2>Menu</h2><ul><li>Sourdough Rs 600</li><li>Croissant Rs 350</li><li>Cake Slice Rs 450</li></ul></section><section><h2>About</h2><p>Baked daily.</p></section><section><h2>Visit</h2><p>Walk in.</p></section></body></html>`;
  const {html}=repairArtifactHtml(page,obj);
  assert.ok(html.includes("<title>Bakery</title>"),html.slice(0,200));
  assert.ok(/w-actionbar[\s\S]{0,300}href="tel:03001234567"/.test(html),"tel in sticky bar");
  assert.ok(/\.w-actionbar[^{]*\{[^}]*position:fixed/.test(html),"sticky CSS");
  const slop=antiSlopGate([{name:"index.html",owner:"code",content:html}],obj);
  assert.ok(!slop.findings.some(f=>f.severity==="blocker"&&/tel|action-bar/.test(f.check)),JSON.stringify(slop.findings));
  assert.equal(repairArtifactHtml(html,obj).html,html,"idempotent");
});
test("salon contrast + sticky repaired, no invented phone",()=>{
  const obj="Build a landing page for a salon, Haircut Rs 500, Beard Trim Rs 300, Facial Rs 1,500, booking button";
  const page=`<html><head><title>Salon</title><style>:root{--bg:#f3ebfe;--ink:#c9a7eb;--accent:#8e34b3;--on-accent:#e9d5ff}body{background:#f3ebfe;color:#c9a7eb;font-family:sans-serif}.btn{background:#8e34b3;color:#e9d5ff}${"p{margin:8px}".repeat(60)}</style></head><body><section><h1>Salon</h1><a class="btn" href="#contact">Book</a></section><section id="menu"><h2>Services</h2><ul><li>Haircut Rs 500</li><li>Beard Trim Rs 300</li><li>Facial Rs 1,500</li></ul></section><section><h2>About</h2><p>Clean tools.</p></section><section id="contact"><h2>Contact</h2><p>Book a chair.</p></section><nav class="w-actionbar"><a href="#contact">Book</a></nav></body></html>`;
  const {html}=repairArtifactHtml(page,obj);
  assert.ok(!html.includes("#c9a7eb")||/--ink:#000000/.test(html),html.slice(0,400));
  assert.ok(/\.w-actionbar[^{]*\{[^}]*position:fixed/.test(html),"sticky pinned");
  assert.ok(!/tel:/.test(html),"invented phone");
  const a11y=a11yPerfGate([{name:"index.html",owner:"code",content:html}],obj);
  assert.ok(!a11y.findings.some(f=>f.severity==="blocker"&&/contrast/.test(f.check)),JSON.stringify(a11y.findings));
  assert.equal(repairArtifactHtml(html,obj).html,html,"idempotent");
});

test("tutor empty div menu filled, gate passes; evidence summary exact",()=>{
  const obj="Build a landing page for a tutor, fees Math Class Rs 3,000/month, English Class Rs 2,500/month, contact button";
  const page=`<html><head><title>Tutor</title><style>body{font-family:sans-serif}${"p{margin:8px}".repeat(60)}</style></head><body><section><h1>Tutor</h1></section><div class="menu"><h2>Fees</h2></div><section><h2>About</h2><p>Classes.</p></section><section id="contact"><h2>Contact</h2><p>Message.</p></section></body></html>`;
  const steps=[{owner:"code",summary:"Our Business page built",artifactBodies:[{name:"index.html",owner:"code",summary:"Our Business page",content:page}]}];
  assert.equal(repairStepArtifacts(steps,obj),1);
  const html=steps[0].artifactBodies[0].content;
  assert.ok(html.includes("Math Class — Rs 3,000")&&html.includes("English Class — Rs 2,500"),html);
  assert.ok(renderedDomGate([{name:"index.html",owner:"code",content:html}],obj).ok);
  assert.ok(steps[0].artifactBodies[0].summary.includes('exact name "Tutor"'),steps[0].artifactBodies[0].summary);
  assert.ok(!steps[0].summary.includes("Our Business"));
});
