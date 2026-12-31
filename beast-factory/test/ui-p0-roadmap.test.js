// P0 UI research roadmap: vertical recipes, anti-slop linter, sticky
// action bar, intake checklist contract.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { VERTICAL_RECIPES, recipeForCategory, formatRecipe, selectDesign, formatDesignGuidance,
  componentCss, TOKEN_SETS, INTAKE_CHECKLIST, intakeGuidance, intakeTemplate } from "../modules/templates/backend.js";
import { antiSlopGate } from "../modules/orchestration/anti-slop-gate.js";

test("4 vertical recipes explicit: 3 palettes, font pair, hero, sections, CTA, proof, must-have", () => {
  assert.deepEqual(Object.keys(VERTICAL_RECIPES).sort(), ["bakery", "clinic", "coffee", "dashboard"]);
  for (const r of Object.values(VERTICAL_RECIPES)) {
    assert.equal(r.palettes.length, 3, r.id);
    assert.ok(r.fontPair.display && r.fontPair.body && r.hero && r.cta && r.proof && r.imagery, r.id);
    assert.ok(r.sections.split(",").length >= 5, r.id);
    assert.ok(r.mustHave.length >= 4, r.id);
  }
  assert.equal(recipeForCategory("restaurant-cafe").id, "coffee");
  assert.equal(recipeForCategory("bakery").id, "bakery");
  assert.equal(recipeForCategory("clinic").id, "clinic");
  assert.equal(recipeForCategory("dashboard-crud").id, "dashboard");
  assert.match(formatRecipe(VERTICAL_RECIPES.clinic, "Canal Dental"), /VERTICAL RECIPE — clinic/);
  assert.match(formatRecipe(VERTICAL_RECIPES.coffee, "Noor"), /sticky Call\/Directions\/WhatsApp/);
});
test("guidance carries recipe + action bar + anti-slop bans; dashboard skips action bar", () => {
  const g = formatDesignGuidance(selectDesign("Noor Coffee landing page menu prices"));
  assert.match(g, /VERTICAL RECIPE — coffee/);
  assert.match(g, /w-actionbar/);
  assert.match(g, /Anti-slop bans/);
  assert.match(g, /\.w-actionbar\{display:none\}/);
  assert.match(g, /@media\(max-width:760px\)\{\.w-actionbar\{display:grid/);
  const d = formatDesignGuidance(selectDesign("bakery orders CRUD dashboard"));
  assert.match(d, /VERTICAL RECIPE — dashboard/);
  assert.match(componentCss(TOKEN_SETS.food), /safe-area-inset-bottom/);
});
const slopPage = { name: "index.html", owner: "code", content:
  `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
   <style>.hero{background:linear-gradient(135deg,#7c3aed,#2563eb)}.card{background:rgba(255,255,255,.12);backdrop-filter:blur(12px)}.blob{background:radial-gradient(circle,#fff,transparent)}</style></head>
   <body><h1>☕ Best Coffee</h1><h1>Second headline</h1>
   <section class="card"><h3>🚀 Fast</h3><p>Elevate and unlock a seamless experience.</p></section>
   <section><h2>What customers say</h2><blockquote>"Amazing!" — John Doe</blockquote></section>
   <img src="shop.jpg"><a href="#">Order</a><a href="#nowhere">Menu</a></body></html>` };
test("anti-slop linter blocks purple gradient, glass-blob, emoji, fake review, dead links, alt, h1, tel/hours/bar", () => {
  const r = antiSlopGate([slopPage], "coffee shop landing page website, call 0300 1234567, open 8am to 10pm daily"); // supplied phone/hours omitted = blocker (Phase0 supplied-facts rule)
  assert.equal(r.ok, false);
  const checks = r.findings.filter((f) => f.severity === "blocker").map((f) => f.check);
  for (const c of ["slop:purple-gradient", "slop:glass-blob", "slop:emoji-cards", "slop:fake-testimonial",
    "slop:dead-link", "slop:img-alt", "slop:h1-count", "slop:tel-link", "slop:hours", "slop:action-bar"])
    assert.ok(checks.includes(c), `${c} in ${checks}`);
  assert.ok(r.findings.some((f) => f.check === "slop:vague-copy" && f.severity === "warning"));
});
test("clean local page with action bar passes anti-slop; qa report exempt", () => {
  const sel = selectDesign("Noor Coffee landing page");
  const page = { name: "index.html", owner: "code", content:
    `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${componentCss(sel.tokens)}</style></head>
     <body id="top"><header class="w-nav"><div class="w-wrap w-nav-in"><a class="w-logo" href="#top">Noor</a></div></header>
     <main><section class="w-hero"><div class="w-wrap"><h1 class="w-h1">Warm coffee, honest prices</h1>
     <a class="w-btn" href="tel:+923001234567">Call</a></div></section>
     <section class="w-section" id="menu"><div class="w-wrap"><h2 class="w-h2">Menu</h2>
     <ul class="w-menu"><li><span>Espresso</span><span class="dots"></span><b>Rs 350</b></li></ul></div></section>
     <section class="w-section w-section--alt"><div class="w-wrap"><h2 class="w-h2">Reviews</h2>
     <figure class="w-review"><blockquote>Best chai in the bazaar.</blockquote><figcaption>Ahmed R. <span class="src">via Google</span></figcaption></figure></div></section>
     <section class="w-section"><div class="w-wrap"><h2 class="w-h2">Visit</h2><p>Open 8am-10pm daily, Main Bazaar.</p></div></section></main>
     <footer class="w-footer"><div class="w-wrap">Noor Coffee</div></footer>
     <nav class="w-actionbar" aria-label="Quick actions"><a class="w-ab-call" href="tel:+923001234567">Call</a><a href="https://maps.google.com/?q=Noor+Coffee">Directions</a><a href="https://wa.me/923001234567">WhatsApp</a></nav>
     </body></html>` };
  const r = antiSlopGate([page], "coffee shop landing page website");
  assert.deepEqual(r.findings.filter((f) => f.severity === "blocker"), []);
  assert.equal(antiSlopGate([{ name: "qa-report.html", owner: "qa", content: slopPage.content }], "coffee landing").ok, true);
});
test("intake checklist: 7 ranked items, guidance only for local, template block", () => {
  assert.deepEqual(INTAKE_CHECKLIST.map((i) => i.id),
    ["photos", "menu", "hours", "phone", "reviews", "brand", "reference"]);
  assert.match(intakeGuidance("dental clinic website"), /NEVER invent/);
  assert.equal(intakeGuidance("research budget phones"), "");
  assert.match(intakeTemplate(), /Business intake/);
  const panel = readFileSync(new URL("../public/app-js/intake.js", import.meta.url), "utf8");
  assert.match(panel, /Add intake block to task/);
  assert.match(readFileSync(new URL("../public/app-js/main.js", import.meta.url), "utf8"), /intake\.js/);
});
