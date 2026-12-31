// UI supremacy system: tokens, component CSS recipe, QA ui-gate blockers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TOKEN_SETS, cssVariables, componentCss, componentRecipe, selectDesign, formatDesignGuidance } from "../modules/templates/backend.js";
import { uiQualityGate } from "../modules/orchestration/ui-gate.js";

test("every vertical has dark palette + accent2; variables swap for dark", () => {
  for (const [k, t] of Object.entries(TOKEN_SETS)) {
    assert.ok(t.dark?.bg && t.dark?.accent, k);
    assert.match(t.accent2, /^#/);
  }
  const v = cssVariables(TOKEN_SETS.food);
  assert.match(v, /prefers-color-scheme:dark/);
  assert.match(v, /data-theme="dark"/);
  assert.ok(v.includes(TOKEN_SETS.food.dark.bg));
});
test("component CSS covers nav/hero/cards/menu/gallery/form/footer/dashboard + states + mobile", () => {
  const css = componentCss(TOKEN_SETS.food);
  for (const cls of [".w-nav", ".w-hero", ".w-card", ".w-menu", ".w-gallery", ".w-form", ".w-footer", ".w-table", ".w-stat", ".w-btn"])
    assert.ok(css.includes(cls), cls);
  assert.match(css, /:hover/); assert.match(css, /:focus-visible/);
  assert.match(css, /@media\(max-width:640px\)/);
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /min-height:50px/); // tap targets
  assert.ok(!/https?:\/\//.test(css), "no external assets");
});
test("guidance injects supremacy contract + component CSS, still self-contained", () => {
  const g = formatDesignGuidance(selectDesign("Noor Coffee landing page menu prices"));
  assert.match(g, /UI SUPREMACY CONTRACT/);
  assert.match(g, /w-\* classes/);
  assert.match(g, /\.w-hero\{/);
  assert.ok(!g.includes("http"));
  assert.match(componentRecipe(selectDesign("Canal Dental Clinic")), /label on every input/);
});
const weak = { name: "index.html", owner: "code", content:
  `<html><head><title>x</title><style>body{font-family:Arial}.btn{height:24px;color:#bbbbbb;background:#ffffff}</style></head>
   <body><h1>Shop</h1><p>Lorem ipsum dolor sit amet</p><a class="btn" href="#">Buy</a>${"<p>text</p>".repeat(80)}</body></html>` };
test("weak UI is blocked: meta, lorem, states, sections, tap target, contrast, depth", () => {
  const r = uiQualityGate([weak], "landing page website");
  assert.equal(r.ok, false);
  const checks = r.findings.filter((f) => f.severity === "blocker").map((f) => f.check);
  for (const c of ["ui:responsive-meta", "ui:placeholder-copy", "ui:interaction-states",
    "ui:section-depth", "ui:tap-target", "ui:contrast", "ui:responsive-css"])
    assert.ok(checks.includes(c), `${c} in ${checks}`);
});
test("WAIS component page passes ui gate", () => {
  const sel = selectDesign("Noor Coffee landing page");
  const page = { name: "index.html", owner: "code", content:
    `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
     <style>${componentCss(sel.tokens)}</style></head><body>
     <header class="w-nav"><div class="w-wrap w-nav-in"><a class="w-logo" href="#">Noor</a></div></header>
     <main><section class="w-hero"><div class="w-wrap"><h1 class="w-h1">Warm coffee</h1>
     <a class="w-btn" href="tel:+920000000000">Call</a></div></section>
     <section class="w-section"><div class="w-wrap"><h2 class="w-h2">Menu</h2>
     <ul class="w-menu"><li><span>Espresso</span><span class="dots"></span><b>Rs 350</b></li></ul></div></section>
     <section class="w-section w-section--alt"><div class="w-wrap"><h2 class="w-h2">Visit</h2>
     <form class="w-form"><div class="w-field"><label for="n">Name</label><input class="w-input" id="n"></div>
     <button class="w-btn" type="submit">Book</button></form></div></section>
     <section class="w-section"><div class="w-wrap"><h2 class="w-h2">Hours</h2><p>8am-10pm</p></div></section></main>
     <footer class="w-footer"><div class="w-wrap">Noor Coffee</div></footer></body></html>` };
  const r = uiQualityGate([page], "landing page website");
  assert.deepEqual(r.findings.filter((f) => f.severity === "blocker"), []);
  assert.equal(r.ok, true);
});
test("qa-report artifacts are exempt from ui gate", () => {
  const r = uiQualityGate([{ name: "qa-report.html", owner: "qa", content: weak.content }], "landing page");
  assert.equal(r.ok, true); assert.equal(r.artifactsChecked, 0);
});
test("single w-price leaf is not a menu container blocker", async () => {
  const { fullQaGate } = await import("../modules/orchestration/qa-gate.js");
  const sel = selectDesign("corner shop landing page");
  const page = { name: "index.html", owner: "code", content:
    `<!DOCTYPE html><html lang="en"><head><title>Shop</title><meta name="viewport" content="width=device-width, initial-scale=1"><style>${componentCss(sel.tokens)}</style></head><body><header class="w-nav"><div class="w-wrap w-nav-in"><a class="w-logo" href="#top">Shop</a></div></header><main id="top"><section class="w-hero"><div class="w-wrap"><h1 class="w-h1">Fresh goods daily</h1><p class="w-lead">Baked and packed every morning for the whole town.</p><a class="w-btn" href="tel:+920000000000">Order</a></div></section><section class="w-section"><div class="w-wrap"><h2 class="w-h2">Products</h2><article class="w-card"><h3 class="w-h3">Bread</h3><p class="w-price">Rs 120</p></article></div></section><section class="w-section w-section--alt"><div class="w-wrap"><h2 class="w-h2">About</h2><p>Family run.</p></div></section><section class="w-section"><div class="w-wrap"><h2 class="w-h2">Contact</h2><p>Open 9am-9pm.</p></div></section></main><footer class="w-footer"><div class="w-wrap">Shop</div></footer></body></html>` };
  const r = fullQaGate([page], "landing page website");
  assert.ok(!r.findings.some((f) => /menu container renders empty/.test(f.detail)), JSON.stringify(r.findings));
});
