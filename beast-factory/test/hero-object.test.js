// Hero-object scene recipe: detection, world pick, wiring, safety.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HERO_OBJECT, wantsHeroObject, heroWorldFor, heroObjectCss,
  heroObjectJs, formatHeroObjectGuidance, selectDesign,
  formatDesignGuidance } from "../modules/templates/backend.js";
import { uiQualityGate } from "../modules/orchestration/ui-gate.js";
import { antiSlopGate } from "../modules/orchestration/anti-slop-gate.js";

test("premium/product/fashion/hospitality briefs trigger, plain local do not", () => {
  for (const s of ["premium sneaker product launch", "fashion apparel poster style",
    "luxury hotel resort cabin", "arena ticketing seat view", "beverage drink can page"])
    assert.equal(wantsHeroObject(s), true, s);
  assert.equal(wantsHeroObject("Noor Coffee menu prices hours"), false);
  assert.equal(wantsHeroObject("bakery orders dashboard"), false);
  assert.equal(heroWorldFor("mountain cabin resort"), "forest");
  assert.equal(heroWorldFor("tailoring heritage craft"), "sand");
  assert.equal(heroWorldFor("sneaker launch"), "cobalt");
});
test("guidance wired; dark agency keeps light-stream; css/js safe", () => {
  const fashion = formatDesignGuidance(selectDesign("premium fashion apparel launch"));
  assert.match(fashion, /HERO-OBJECT SCENE RECIPE/);
  assert.match(fashion, /w-scene-object/);
  assert.match(fashion, /prefers-reduced-motion/);
  const dark = formatDesignGuidance(selectDesign("premium dark agency landing page"));
  assert.match(dark, /LIGHT-STREAM/);
  assert.doesNotMatch(dark, /HERO-OBJECT/);
  const plain = formatDesignGuidance(selectDesign("Noor Coffee landing page menu"));
  assert.doesNotMatch(plain, /HERO-OBJECT|LIGHT-STREAM/);
  const css = heroObjectCss("cobalt"), js = heroObjectJs();
  assert.match(css, /--cam/);
  assert.match(css, /@media\(prefers-reduced-motion:reduce\)/);
  assert.doesNotMatch(css + js, /canvas|three|purple|violet|indigo/i);
  assert.match(js, /IntersectionObserver/);
  assert.equal(HERO_OBJECT.worlds.cobalt.bg, "#1226c9");
  assert.match(formatHeroObjectGuidance("hotel cabin"), /world=forest/);
});
test("sample hero-object page passes UI + anti-slop gates", () => {
  const page = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui;margin:0}h1{font-size:3rem}
a:focus-visible{outline:3px solid #d8ff3d}.w-scene-cta:hover{filter:brightness(1.05)}
section{transition:opacity .7s ease}@media(max-width:760px){h1{font-size:2.2rem}}
${heroObjectCss("cobalt")}</style></head><body id="top"><main>
<section class="w-scene"><p class="w-mono" data-scene><b>01</b> / INTRO — LAHORE, 2026</p>
<h1 class="w-scene-type" data-scene>STRIDE <em>ONE</em></h1>
<div class="w-scene-object" aria-hidden="true"><svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="38" fill="#d8ff3d"/><rect x="24" y="62" width="52" height="10" rx="5" fill="#f4f6ff"/></svg></div>
<p class="w-scene-copy" data-scene>One shoe, one world. Built for daily miles.</p>
<a class="w-scene-cta" href="#book" data-scene>Shop the drop</a></section>
<section class="w-scene" id="book"><p class="w-mono" data-scene><b>02</b> / DETAIL</p><h2 data-scene>Craft</h2><p class="w-scene-copy" data-scene>Stitched upper, real sizes, real price Rs 12,500.</p></section>
<section class="w-scene"><p class="w-mono" data-scene><b>03</b> / PROOF</p><h2 data-scene>Proof</h2><p class="w-scene-copy" data-scene>Open Mon–Sat 10am–9pm, Main Boulevard.</p></section>
<section class="w-scene"><p class="w-mono" data-scene><b>04</b> / START</p><h2 data-scene>Start</h2><p class="w-scene-copy" data-scene>Order today.</p><a class="w-scene-cta" href="#top">Back to top</a></section>
</main><footer><p>Stride — Lahore</p></footer>${heroObjectJs()}</body></html>`;
  const artifacts = [{ name: "index.html", owner: "code", content: page }];
  const ui = uiQualityGate(artifacts, "premium fashion apparel launch");
  assert.equal(ui.ok, true, JSON.stringify(ui.findings));
  const slop = antiSlopGate(artifacts, "premium fashion apparel launch");
  assert.equal(slop.ok, true, JSON.stringify(slop.findings));
});
