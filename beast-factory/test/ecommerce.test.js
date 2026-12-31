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

// --- persistence behaviour: run the generated JS with stubbed DOM/storage ---
function runShop({ pathname = "/app/shop1/", fetchImpl, failOrders = false, seed = {} } = {}) {
  const store = new Map(Object.entries(seed));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { if (failOrders && k.includes("orders-pending")) throw new Error("quota"); store.set(k, String(v)); },
  };
  const msg = { textContent: "" };
  let submit, resets = 0;
  const form = {
    querySelector: (sel) => (sel === "[data-checkout-msg]" ? msg : null),
    addEventListener: (ev, fn) => { if (ev === "submit") submit = fn; },
    reset: () => { resets++; },
  };
  const fields = { name: "Ali", phone: "03001234567", address: "Lahore", note: "" };
  class FormData { get(k) { return k in fields ? fields[k] : null; } }
  const calls = [], alerts = [];
  const fetch = (...a) => { calls.push(a); return fetchImpl(...a); };
  const inner = ecommerceJs().replace(/^<script>|<\/script>$/g, "");
  new Function("document", "localStorage", "location", "fetch", "FormData", "alert", inner)(
    { querySelector: (sel) => (sel === "[data-checkout]" ? form : null),
      querySelectorAll: () => [], addEventListener() {}, body: { style: {} } },
    localStorage, { pathname }, fetch, FormData, (t) => alerts.push(t));
  return { store, msg, calls, alerts, resets: () => resets, submit: () => submit({ preventDefault() {} }) };
}
const flush = async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };
const CART = { "wais-cart-v1:shop1": JSON.stringify([{ id: "a", name: "Shoes", price: 2000, qty: 2 }]) };
const ordersOf = (store) => JSON.parse(store.get("wais-orders-pending-v1:shop1") || "[]");

test("checkout fetch failure: order really persisted before cart clears", async () => {
  const r = runShop({ seed: { ...CART }, fetchImpl: async () => ({ ok: false }) });
  r.submit(); await flush();
  assert.match(r.msg.textContent, /Saved on this device — it has not been sent yet/);
  const orders = ordersOf(r.store);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].total, 4000);
  assert.deepEqual(orders[0].items, [{ id: "a", name: "Shoes", price: 2000, qty: 2 }]);
  assert.equal(r.store.get("wais-cart-v1:shop1"), "[]");
  const body = JSON.parse(r.calls[0][1].body);
  assert.equal(typeof body.items, "string", "app-data accepts scalar fields only");
  assert.equal(body.items, "Shoes x2");
});

test("checkout failure + storage failure: cart and form kept, honest copy", async () => {
  const r = runShop({ seed: { ...CART }, failOrders: true, fetchImpl: async () => { throw new Error("down"); } });
  r.submit(); await flush();
  assert.match(r.msg.textContent, /Could not save or send your order — your cart is still here/);
  assert.doesNotMatch(r.msg.textContent, /^Saved/);
  assert.match(r.store.get("wais-cart-v1:shop1"), /Shoes/);
  assert.equal(r.resets(), 0);
});

test("checkout success clears cart and pending; malformed stored cart is validated", async () => {
  const ok = runShop({ seed: { ...CART }, fetchImpl: async () => ({ ok: true }) });
  ok.submit(); await flush();
  assert.match(ok.msg.textContent, /Order received/);
  assert.equal(ok.store.get("wais-cart-v1:shop1"), "[]");
  assert.deepEqual(ordersOf(ok.store), []);

  const messy = runShop({
    seed: { "wais-cart-v1:shop1": JSON.stringify([null,
      { id: "x", name: "Bad", price: "NaN", qty: 1 },
      { id: "b", name: "B", price: 100, qty: 2.7 },
      { id: "c", name: "C", price: 50, qty: 0 }]) },
    fetchImpl: async () => ({ ok: true }),
  });
  messy.submit(); await flush();
  const body = JSON.parse(messy.calls[0][1].body);
  assert.equal(body.total, 200);
  assert.equal(body.items, "B x2");
});

test("cart key is per-shop (legacy shared key ignored) and pending orders retry on load", async () => {
  const legacy = runShop({
    seed: { "wais-cart-v1": JSON.stringify([{ id: "a", name: "Other shop", price: 1, qty: 1 }]) },
    fetchImpl: async () => ({ ok: true }),
  });
  legacy.submit(); await flush();
  assert.deepEqual(legacy.alerts, ["Cart is empty"]);
  assert.equal(legacy.calls.length, 0);

  const retry = runShop({
    seed: { "wais-orders-pending-v1:shop1": JSON.stringify([
      { cid: "o1", items: [{ id: "a", name: "Shoes", price: 10, qty: 1 }], total: 10, name: "Ali", phone: "0300", address: "Lahore" }]) },
    fetchImpl: async () => ({ ok: true }),
  });
  await flush();
  assert.equal(retry.calls.length, 1);
  assert.deepEqual(ordersOf(retry.store), []);
});
