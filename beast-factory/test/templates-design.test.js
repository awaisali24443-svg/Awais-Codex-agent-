// Templates/design-system integration: metadata index + selection recipe.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TEMPLATE_INDEX, CATALOG_TOTAL, detectCategory, selectDesign, formatDesignGuidance } from "../modules/templates/backend.js";

test("index is curated metadata only, no unverified source, no URLs/code", () => {
  assert.ok(TEMPLATE_INDEX.length >= 200 && TEMPLATE_INDEX.length <= 400);
  assert.equal(CATALOG_TOTAL, 2028); // 2,068 catalog - 40 license-unverified
  for (const row of TEMPLATE_INDEX) {
    assert.equal(row.length, 6);
    assert.notEqual(row[3], "uiuxlabz");
    assert.ok(!JSON.stringify(row).includes("http"), row[0]);
  }
});
test("business type detection", () => {
  assert.equal(detectCategory("Noor Coffee landing page"), "restaurant-cafe");
  assert.equal(detectCategory("Canal Dental Clinic appointment form"), "clinic");
  assert.equal(detectCategory("Dawn Brew Bakery products"), "bakery");
  assert.equal(detectCategory("bakery orders dashboard add edit delete"), "dashboard-crud");
  assert.equal(detectCategory("something unrelated"), "landing-saas");
});
test("selection is deterministic with tokens and sections", () => {
  const a = selectDesign("Mehran Biryani menu deals delivery");
  const b = selectDesign("Mehran Biryani menu deals delivery");
  assert.deepEqual(a, b);
  assert.equal(a.category, "restaurant-cafe");
  assert.ok(a.refs.length >= 1 && a.sections.length > 0);
  assert.match(a.tokens.palette.accent, /^#/);
});
test("guidance preserves self-contained original-code contract", () => {
  const g = formatDesignGuidance(selectDesign("Chinar Tea House menu gallery WhatsApp order"));
  assert.match(g, /ORIGINAL code, do not copy/);
  assert.match(g, /--accent:/);
  assert.match(g, /no CDN, no external fonts\/images/);
  assert.ok(!g.includes("http"));
});
