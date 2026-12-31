import test from "node:test"; import assert from "node:assert";
import { buildVariants, variantById } from "../modules/templates/variants.js";
import { applyEditor, listSections } from "../modules/templates/editor.js";
test("3 distinct variants", () => {
  const v = buildVariants("Noor Coffee website menu prices");
  assert.equal(v.length, 3); assert.equal(new Set(v.map((x) => x.id)).size, 3);
  assert.equal(new Set(v.map((x) => x.palette.accent)).size, 3);
  assert.ok(variantById("coffee", "", v[1].id));
});
test("editor transform idempotent, sections off, no injection", () => {
  const html = `<html><head></head><body><section id="menu">m</section><section data-section="reviews">r</section></body></html>`;
  const once = applyEditor(html, { palette: { accent: "#ff0000" }, font: "serif", density: "compact", sectionsOff: ["reviews", "x;evil"] });
  const twice = applyEditor(once, { palette: { accent: "red;}" }, sectionsOff: [] });
  assert.equal((twice.match(/wais-editor/g) || []).length, 1);
  assert.ok(once.includes("#reviews") && !once.includes("evil"));
  assert.deepEqual(listSections(html), ["menu", "reviews"]);
});
