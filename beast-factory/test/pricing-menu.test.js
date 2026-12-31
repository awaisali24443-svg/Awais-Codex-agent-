// Pricing/menu: detection, dietary tags, tiers toggle, honesty, wiring.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PRICING_MENU, DIETARY_TAGS, dietaryTag, wantsMenu,
  wantsPricingTiers, wantsPricingMenu, annualSavings, pricingMenuCss,
  pricingMenuJs, formatPricingMenuGuidance, selectDesign,
  formatDesignGuidance } from "../modules/templates/backend.js";

test("detection: menu categories + tier words, plain briefs no", () => {
  assert.equal(wantsMenu("anything", "restaurant-cafe"), true);
  assert.equal(wantsMenu("show our menu", "landing-saas"), true);
  assert.equal(wantsMenu("landing page hero", "landing-saas"), false);
  assert.equal(wantsPricingTiers("gym membership monthly yearly plans", "fitness"), true);
  assert.equal(wantsPricingTiers("gym landing page", "fitness"), false);
  assert.equal(wantsPricingMenu("salon packages rates", "salon"), true);
  assert.equal(wantsPricingMenu("law firm about us", "legal"), false);
});

test("dietary tags + real savings math only", () => {
  assert.equal(dietaryTag("halal").label, "Halal");
  assert.equal(dietaryTag("GLUTEN-FREE").mark, "GF");
  assert.equal(dietaryTag("keto"), null);
  assert.ok(DIETARY_TAGS.length >= 8);
  assert.equal(annualSavings(1000, 10000), 17);
  assert.equal(annualSavings(1000, 12000), null);
  assert.equal(annualSavings(1000, 13000), null);
  assert.equal(annualSavings(0, 100), null);
  assert.ok(PRICING_MENU.menuSections["restaurant-cafe"].includes("Mains"));
});

test("css/js: sections, tags, toggle, guards", () => {
  const css = pricingMenuCss(), js = pricingMenuJs();
  for (const k of [".w-menu-nav", ".w-menu-grid", ".w-diet-tag",
    ".w-billing-toggle", ".w-tiers", ".w-tier[data-popular",
    "prefers-reduced-motion", "min-height:44px", "tabular-nums"])
    assert.ok(css.includes(k), k);
  for (const k of ["data-billing", "priceYearly", "data-period",
    "data-diet-filter", "data-menu-item", "aria-pressed"])
    assert.ok(js.includes(k), k);
  assert.doesNotMatch(css + js, /https?:\/\//);
  new Function(js.replace(/^<script>|<\/script>$/g, ""));
});

test("guidance honesty + wiring", () => {
  const g = formatPricingMenuGuidance("restaurant-cafe");
  assert.match(g, /PRICING \+ MENU SYSTEM/);
  assert.match(g, /never guess from the dish name/);
  assert.match(g, /ONLY when yearly is really cheaper/);
  assert.match(g, /no invented dishes/);
  const cafe = selectDesign("Noor Coffee menu prices hours");
  assert.equal(cafe.pricingMenu, true);
  assert.match(formatDesignGuidance(cafe), /PRICING \+ MENU SYSTEM/);
  const gym = selectDesign("gym membership pricing monthly yearly");
  assert.equal(gym.pricingMenu, true);
  const dash = selectDesign("orders dashboard crud menu");
  assert.equal(dash.pricingMenu, false);
});
