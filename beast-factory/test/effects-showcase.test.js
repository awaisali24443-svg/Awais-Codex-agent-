// Premium effects + showcase stage: detection, max-2 guard, wiring, safety.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EFFECTS, wantsEffects, pickEffects, effectsCss, effectsJs,
  formatEffectsGuidance, SHOWCASE, wantsShowcase, showcaseCss, showcaseJs,
  formatShowcaseGuidance, selectDesign, formatDesignGuidance }
  from "../modules/templates/backend.js";
import { uiQualityGate } from "../modules/orchestration/ui-gate.js";
import { antiSlopGate } from "../modules/orchestration/anti-slop-gate.js";

test("effects: premium/creative trigger, plain local do not, max 2 always", () => {
  assert.equal(EFFECTS.length, 7);
  for (const s of ["premium creative agency", "awwwards immersive 3d site",
    "animated UI components tunnel fluid cursor text pressure carousel ring"])
    assert.equal(wantsEffects(s), true, s);
  assert.equal(wantsEffects("Noor Coffee menu prices hours"), false);
  assert.deepEqual(pickEffects("Noor Coffee menu"), []);
  const many = pickEffects("premium tunnel fluid cursor text pressure carousel ring image trail cloth flag metaball lava");
  assert.equal(many.length, 2);
  assert.equal(pickEffects("premium creative portfolio", 1).length, 1);
  assert.ok(pickEffects("premium cloth flag banner").includes("cloth-flag"));
  assert.ok(pickEffects("creative metaball lava background").includes("metaball-lava"));
});

test("effects css/js: reduced-motion, pointer guards, no canvas/library", () => {
  const ids = EFFECTS.map((e) => e.id);
  for (const id of ids) { // each effect ships css + a guidance block
    assert.match(effectsCss([id]), /prefers-reduced-motion/, id);
    assert.match(formatEffectsGuidance(`premium ${id.replace(/-/g, " ")}`), /PREMIUM EFFECTS/);
  }
  const all = ids.map((id) => effectsCss([id]) + effectsJs([id])).join("\n");
  // SVG namespace URI is an identifier, not a network fetch — allow only it.
  assert.doesNotMatch(all.replaceAll("http://www.w3.org/2000/svg", ""),
    /canvas|three\.js|purple|violet|indigo|https?:\/\//i);
  assert.match(effectsJs(["fluid-cursor"]), /pointer: fine/);
  assert.match(effectsJs(["image-trail"]), /live>=10/); // node cap
  assert.match(effectsJs(["carousel-ring"]), /ArrowRight/);
  assert.match(effectsJs(["cloth-flag"]), /feDisplacementMap/);
  assert.match(effectsJs(["metaball-lava"]), /feGaussianBlur/);
  assert.match(effectsJs(["text-pressure"]), /aria-label/);
  assert.equal(effectsCss([]), ""); assert.equal(effectsJs([]), "");
});

test("showcase: car/luxury collection triggers, auto repair does not", () => {
  for (const s of ["luxury car collection showroom", "premium cars showcase",
    "hypercar gallery", "luxury collection stage"])
    assert.equal(wantsShowcase(s), true, s);
  assert.equal(wantsShowcase("auto repair workshop mechanic"), false);
  assert.equal(wantsShowcase("Noor Coffee landing page"), false);
  const css = showcaseCss(), js = showcaseJs();
  assert.match(css, /data-pos="-1"/); assert.match(css, /box-reflect/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(js, /ArrowRight/); assert.match(js, /pointerup/); // keyboard + swipe
  assert.match(formatShowcaseGuidance(), /never invent horsepower/);
  assert.equal(SHOWCASE.palette.bg, "#0a0b0d");
});

test("wiring: showcase stands alone, hero/light get ≤1 effect, plain none", () => {
  const car = selectDesign("luxury car collection showroom premium 3d");
  assert.equal(car.showcase, true); assert.deepEqual(car.effects, []);
  const carGuide = formatDesignGuidance(car);
  assert.match(carGuide, /SHOWCASE STAGE RECIPE/);
  assert.doesNotMatch(carGuide, /PREMIUM EFFECTS|HERO-OBJECT|LIGHT-STREAM/);
  const fashion = selectDesign("premium fashion apparel launch");
  assert.ok(fashion.effects.length <= 1);
  assert.match(formatDesignGuidance(fashion), /HERO-OBJECT SCENE RECIPE/);
  const creative = selectDesign("creative interactive portfolio animated components");
  assert.ok(creative.effects.length >= 1 && creative.effects.length <= 2);
  assert.match(formatDesignGuidance(creative), /PREMIUM EFFECTS/);
  const plain = formatDesignGuidance(selectDesign("Noor Coffee landing page menu"));
  assert.doesNotMatch(plain, /PREMIUM EFFECTS|SHOWCASE STAGE/);
});

test("sample showcase page passes UI + anti-slop gates", () => {
  const item = (n, name, specs) => `<figure class="w-show-item" data-show-item data-name="${name}" data-meta="2026 · Lahore" data-specs="${specs}"><svg viewBox="0 0 200 80" role="img" aria-label="${name} silhouette"><rect x="14" y="42" width="172" height="22" rx="11" fill="#e8c15a"/><circle cx="52" cy="66" r="12" fill="#f4f1ea"/><circle cx="148" cy="66" r="12" fill="#f4f1ea"/></svg></figure>`;
  const page = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<style>body{font-family:system-ui;margin:0}h1{font-size:3rem}
a:focus-visible,button:focus-visible{outline:3px solid #e8c15a}.w-show-cta:hover{filter:brightness(1.06)}
section{transition:opacity .6s ease}@media(max-width:760px){h1{font-size:2.2rem}}
${showcaseCss()}</style></head><body id="top"><main>
<section class="w-showcase"><p class="w-show-mono"><b data-show-count>01 / 03</b> — THE COLLECTION</p>
<div class="w-show-stage">${item(1, "AURUM <em>GT</em>", "Power:640 hp|Price:Rs 9.5 crore")}${item(2, "VELA <em>S</em>", "Power:510 hp|Price:Rs 6.2 crore")}${item(3, "ORO <em>X</em>", "Power:720 hp|Price:Rs 11 crore")}</div>
<div class="w-show-floor" aria-hidden="true"></div>
<div class="w-show-split"><div><h1 class="w-show-name" data-show-name aria-live="polite">AURUM <em>GT</em></h1>
<p data-show-meta>2026 · Lahore</p><ul class="w-show-specs" data-show-specs><li><b>640 hp</b><span>Power</span></li></ul></div>
<div class="w-show-nav"><button class="w-show-btn" type="button" data-show-btn="-1" aria-label="Previous">←</button>
<button class="w-show-btn" type="button" data-show-btn="1" aria-label="Next">→</button>
<a class="w-show-cta" href="#book">Book a viewing</a></div></div></section>
<section id="book"><h2>Visit</h2><p>Open Mon–Sat 10am–9pm, Main Boulevard, Lahore. Call 0300-1234567.</p></section>
<section><h2>Collection</h2><p>Three cars, real prices, viewing by appointment.</p></section>
<section><h2>Proof</h2><p>Family showroom since 2012.</p></section>
</main><footer><p>Aurum Motors — Lahore</p></footer>${showcaseJs()}</body></html>`;
  const artifacts = [{ name: "index.html", owner: "code", content: page }];
  const ui = uiQualityGate(artifacts, "luxury car collection showroom");
  assert.equal(ui.ok, true, JSON.stringify(ui.findings));
  const slop = antiSlopGate(artifacts, "luxury car collection showroom");
  assert.equal(slop.ok, true, JSON.stringify(slop.findings));
});
