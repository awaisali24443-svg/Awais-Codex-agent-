// Ecommerce recipe: detection, grid/PDP/cart/checkout, honesty, wiring.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ECOMMERCE, wantsEcommerce, ecommerceCss, ecommerceJs,
  formatEcommerceGuidance, selectDesign, formatDesignGuidance }
  from "../modules/templates/backend.js";

test("detection: shop/store/cart trigger, coffee/workshop do not", () => {
  for (const s of ["online store for shoes", "ecommerce boutique",
    "products with cart and checkout", "sell online handmade bags"])
    assert.equal(wantsEcommerce(s), true, s);
  assert.equal(wantsEcommerce("Noor Coffee shop menu"), false);
  assert.equal(wantsEcommerce("auto repair workshop"), false);
});

test("css/js: grid, drawer, checkout, guards", () => {
  const css = ecommerceCss(), js = ecommerceJs();
  for (const k of [".w-shop-grid", ".w-pdp", ".w-drawer-panel",
    ".w-checkout", "prefers-reduced-motion", "min-height:48px"])
    assert.match(css, new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), k);
  for (const k of ["localStorage", "data-add", "Escape",
    "/records/orders", "Cart is empty", "data-chip"])
    assert.ok(js.includes(k), k);
  assert.doesNotMatch(css + js, /https?:\/\//);
  new Function(js.replace(/^<script>|<\/script>$/g, "")); // syntax
});

test("guidance honesty + wiring", () => {
  const g = formatEcommerceGuidance();
  assert.match(g, /ECOMMERCE RECIPE/);
  assert.match(g, /no fake strikethrough/);
  assert.match(g, /ONLY from brief/);
  assert.ok(ECOMMERCE.sections.includes("product-grid"));
  const shop = selectDesign("online store selling shoes with cart checkout");
  assert.equal(shop.ecommerce, true);
  assert.match(formatDesignGuidance(shop), /ECOMMERCE RECIPE/);
  const cafe = selectDesign("Noor Coffee menu prices hours");
  assert.equal(cafe.ecommerce, false);
  assert.doesNotMatch(formatDesignGuidance(cafe), /ECOMMERCE RECIPE/);
});
