// Typography system: pairing per category, scale, mono, Urdu/Arabic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FONT_PAIRINGS, typographyForCategory, typeScale, detectScript,
  typographyCss, formatTypographyGuidance, selectDesign, formatDesignGuidance }
  from "../modules/templates/backend.js";

test("pairing per category: serif food/legal, condensed fitness/agency, compact dashboard", () => {
  for (const c of ["restaurant-cafe", "bakery", "clinic", "legal", "salon", "fitness",
    "ecommerce", "real-estate", "education", "agency", "home-services",
    "landing-saas", "dashboard-crud", "booking"])
    assert.ok(FONT_PAIRINGS[c]?.display && FONT_PAIRINGS[c]?.body, c);
  assert.match(typographyForCategory("bakery").display, /Georgia/);
  assert.match(typographyForCategory("fitness").display, /Arial Narrow/);
  assert.equal(typographyForCategory("fitness").upper, true);
  assert.equal(typographyForCategory("dashboard-crud").compact, true);
  assert.equal(typographyForCategory("bogus"), FONT_PAIRINGS["landing-saas"]);
  // System stacks only — no external font URLs anywhere.
  assert.doesNotMatch(JSON.stringify(FONT_PAIRINGS), /https?:|url\(/);
});

test("scale: fluid display, dashboard capped, measure + line-heights", () => {
  assert.match(typeScale("agency").display, /clamp\(2\.4rem,7vw,4\.5rem\)/);
  assert.match(typeScale("dashboard-crud").display, /2\.25rem\)$/);
  assert.equal(typeScale("clinic").measure, "65ch");
  assert.ok(typeScale("clinic").lhUrdu >= 2);
});

test("script detection: Urdu/Pashto/Arabic chars vs Latin", () => {
  assert.deepEqual(detectScript("bakery website"), { script: "latin", rtl: false, lang: "en" });
  assert.equal(detectScript("Urdu menu website").lang, "ur");
  assert.equal(detectScript("Pashto school site").lang, "ps");
  assert.equal(detectScript("ویب سائٹ بناؤ").rtl, true);
});

test("css: vars, mono labels, tabular nums, Arabic no-tracking overrides", () => {
  const css = typographyCss("agency", "cinematic agency");
  for (const v of ["--font-display:", "--font-mono:ui-monospace", ".w-eyebrow",
    "letter-spacing:.14em", "tabular-nums", "text-wrap:balance", "Noto Nastaliq Urdu"])
    assert.ok(css.includes(v), v);
  assert.match(css, /\[lang="ur"\][^{]*\{[^}]*letter-spacing:0/);
  assert.match(css, /\[dir="rtl"\] \.w-mono\{[^}]*text-transform:none/);
  assert.doesNotMatch(css, /https?:|@import|url\(/);
});

test("guidance wired into selectDesign; Urdu brief gets RTL rules", () => {
  const sel = selectDesign("premium agency website");
  assert.match(sel.typography.pairing.display, /Arial Narrow/);
  const g = formatDesignGuidance(sel);
  assert.match(g, /TYPOGRAPHY \(agency\)/);
  assert.match(g, /Mono micro-labels/);
  const urdu = formatDesignGuidance(selectDesign("bakery website in Urdu"));
  assert.match(urdu, /URDU\/ARABIC SCRIPT \(lang="ur" dir="rtl"/);
  assert.match(urdu, /Nastaliq/);
  assert.match(urdu, /Never letter-space/);
  assert.match(formatTypographyGuidance("clinic", ""), /no external font CDN/);
});
