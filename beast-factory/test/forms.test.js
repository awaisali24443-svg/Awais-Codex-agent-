import test from "node:test";
import assert from "node:assert/strict";
import { wantsForms, collectionForCategory, formsCss, formsJs, formatFormsGuidance } from "../modules/templates/forms.js";
import { selectDesign, formatDesignGuidance } from "../modules/templates/select.js";

test("forms detection + collection mapping", () => {
  assert.equal(wantsForms("book an appointment"), true);
  assert.equal(wantsForms("get a quote for plumbing"), true);
  assert.equal(wantsForms("coffee menu page"), false);
  assert.equal(collectionForCategory("clinic"), "appointments");
  assert.equal(collectionForCategory("booking"), "bookings");
  assert.equal(collectionForCategory("education"), "leads");
  assert.equal(collectionForCategory("agency"), "messages");
});
test("forms css/js guards", () => {
  const css = formsCss(), js = formsJs();
  assert.match(css, /prefers-reduced-motion/);
  assert.match(css, /min-height:48px|min-height:52px/);
  assert.match(js, /data-booking-form/);
  assert.match(js, /wa\.me/);
  assert.match(js, /aria-invalid/);
  assert.doesNotMatch(js, /https?:\/\/(?!wa\.me)/);
  const inner = js.replace(/^<script>|<\/script>$/g, "");
  assert.doesNotThrow(() => new Function(inner));
});
test("forms guidance honesty + wiring", () => {
  const g = formatFormsGuidance("clinic");
  assert.match(g, /data-collection="appointments"/);
  assert.match(g, /never invented|ONLY from supplied/);
  assert.match(g, /WhatsApp fallback/);
  const sel = selectDesign("dental clinic appointment booking", "");
  assert.equal(sel.forms, true);
  assert.match(formatDesignGuidance(sel), /FORMS\/BOOKING UX/);
  const dash = selectDesign("admin dashboard crud", "");
  assert.equal(dash.forms, false);
});
