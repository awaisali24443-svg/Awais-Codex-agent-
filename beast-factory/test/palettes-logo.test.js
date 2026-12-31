// Fruit palettes + logo wordmark: category mapping, contrast rule,
// cue selection, SVG generation safety.
import { test } from "node:test";
import assert from "node:assert/strict";
import { FRUIT_PALETTES, paletteForCategory, contrastRatio, formatPaletteGuidance,
  LOGO_CUES, logoCueFor, wordmarkSvg, faviconSvg, formatLogoGuidance,
  selectDesign, formatDesignGuidance, intakeGuidance, TRADE_PALETTES, tradePaletteFor, DESIGN_FUNDAMENTALS, formatFundamentalsGuidance } from "../modules/templates/backend.js";

test("palettes: 5 fruit sets, hero+tint+near-white+dark, body contrast AA", () => {
  assert.equal(FRUIT_PALETTES.length, 5);
  for (const p of FRUIT_PALETTES) {
    for (const k of ["hero", "tint", "nearWhite", "dark"]) assert.match(p[k], /^#[0-9A-F]{6}$/i, `${p.id}.${k}`);
    assert.ok(contrastRatio(p.dark, p.nearWhite) >= 4.5, `${p.id} body text contrast`);
  }
  assert.equal(paletteForCategory("bakery").id, "strawberry");
  assert.equal(paletteForCategory("restaurant-cafe").id, "peach");
  assert.equal(paletteForCategory("salon").id, "grapes");
  assert.equal(paletteForCategory("fitness").id, "lemon");
  assert.equal(paletteForCategory("ecommerce").id, "passion");
  for (const c of ["clinic", "legal", "dashboard-crud"])
    assert.equal(paletteForCategory(c), null, `${c} no fruit palette`);
  assert.equal(paletteForCategory("bakery", "lemon drizzle cake").id, "lemon"); // named fruit wins
  assert.match(formatPaletteGuidance(paletteForCategory("fitness")), /--accent-ink:#33691E/); // dark label on lemon
  assert.equal(formatPaletteGuidance(null), "");
});

test("logo cues: trade mapping, no pun for law/finance/clinic", () => {
  assert.deepEqual(LOGO_CUES, ["bean", "wheel", "leaf", "wave", "chopstick"]);
  assert.equal(logoCueFor("coffee cafe"), "bean");
  assert.equal(logoCueFor("sushi noodle bar"), "chopstick");
  assert.equal(logoCueFor("beach resort travel"), "wave");
  assert.equal(logoCueFor("organic spa beauty"), "leaf");
  assert.equal(logoCueFor("bike repair sport"), "wheel");
  for (const s of ["law firm", "finance bank", "dental clinic"]) assert.equal(logoCueFor(s), null, s);
  assert.match(formatLogoGuidance("law firm"), /no visual pun/);
  assert.match(formatLogoGuidance("coffee cafe"), /bean cue/);
});

test("wordmark/favicon SVG: one-letter cue, single-colour, escaped", () => {
  for (const cue of LOGO_CUES) {
    const svg = wordmarkSvg("Noor Coffee", { cue });
    assert.match(svg, /^<svg /, cue); assert.match(svg, /aria-label="Noor Coffee logo"/);
    assert.match(svg, /currentColor/); // single-colour first
    assert.doesNotMatch(svg.replaceAll("http://www.w3.org/2000/svg", ""), /https?:\/\//);
  }
  assert.match(wordmarkSvg("XYZ", { cue: "leaf" }), /<g transform=/); // no round letter -> appended mark
  assert.doesNotMatch(wordmarkSvg('<script>"x"', { cue: "bean" }), /<script>/);
  const fav = faviconSvg("Noor", { cue: "bean" });
  assert.match(fav, /viewBox="0 0 64 64"/); assert.match(fav, />N</);
});

test("wiring: selectDesign palette + guidance, intake logo contract", () => {
  const cafe = selectDesign("Noor Coffee cafe menu prices");
  assert.equal(cafe.palette.id, "peach");
  assert.match(formatDesignGuidance(cafe), /COLOUR PALETTE — Peach/);
  assert.equal(selectDesign("Canal Dental clinic appointments").palette, null);
  assert.doesNotMatch(formatDesignGuidance(selectDesign("dental clinic")), /COLOUR PALETTE/);
  assert.match(intakeGuidance("coffee cafe menu"), /LOGO WORDMARK/);
  assert.match(intakeGuidance("coffee cafe menu"), /supplied logo\/colors win/);
});

test("trade palettes + fundamentals wiring", () => {
  assert.equal(TRADE_PALETTES.length, 4);
  for (const p of TRADE_PALETTES) assert.ok(contrastRatio(p.dark, p.nearWhite) >= 4.5, p.id);
  assert.equal(tradePaletteFor("landscaping company").id, "landscaping");
  assert.equal(tradePaletteFor("home builders").id, "home-builders");
  assert.equal(tradePaletteFor("car detailing").id, "car-detailing");
  assert.equal(selectDesign("pilates studio classes").palette.id, "pilates"); // beats fitness lemon
  assert.equal(DESIGN_FUNDAMENTALS.length, 8);
  assert.match(formatFundamentalsGuidance(), /Critique your own work/);
  assert.match(formatDesignGuidance(selectDesign("coffee cafe")), /DESIGN FUNDAMENTALS/);
});
