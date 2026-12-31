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

// --- persistence behaviour: run the generated JS with stubbed DOM/storage ---
function runForms({ pathname = "/", fetchImpl, failStorage = false, seed = {}, choicesStep = false } = {}) {
  const store = new Map(Object.entries(seed));
  const localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { if (failStorage) throw new Error("quota"); store.set(k, String(v)); },
  };
  const msg = { textContent: "" }, errBox = { hidden: true, textContent: "" };
  const steps = Array.from({ length: 4 }, () => ({
    dataset: {},
    querySelector: (sel) => (sel === "h3" ? { focus() {} } : choicesStep && sel === "[data-choices]" ? {} : null),
    querySelectorAll: () => [],
  }));
  let submit;
  const form = {
    dataset: { collection: "appointments" },
    querySelector: (sel) => (sel === "[data-form-msg]" ? msg : sel === "[data-form-errors]" ? errBox : null),
    querySelectorAll: (sel) => (sel === ".w-form-step" ? steps : []),
    addEventListener: (ev, fn) => { if (ev === "submit") submit = fn; },
  };
  const fields = { name: "Ali", phone: "03001234567", email: "", note: "" };
  class FormData { get(k) { return k in fields ? fields[k] : null; } }
  const calls = [];
  const fetch = (...a) => { calls.push(a); return fetchImpl(...a); };
  const inner = formsJs().replace(/^<script>|<\/script>$/g, "");
  new Function("document", "localStorage", "location", "fetch", "FormData", "CSS", inner)(
    { querySelector: () => form }, localStorage, { pathname }, fetch, FormData, { escape: (x) => x });
  return { store, msg, errBox, calls, submit: () => submit({ preventDefault() {} }) };
}
const flush = async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };
const pendingOf = (store) => JSON.parse(store.get([...store.keys()].find((k) => k.includes("pending"))) || "[]");

test("forms offline: 'saved on this device' really persists the request", async () => {
  const r = runForms({ fetchImpl: async () => { throw new Error("no"); } });
  r.submit(); await flush();
  assert.match(r.msg.textContent, /Saved on this device — it has not been sent yet/);
  const pending = pendingOf(r.store);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].name, "Ali");
  assert.equal(r.calls.length, 0);
});

test("forms offline + storage failure: honest copy, no false save claim", async () => {
  const r = runForms({ failStorage: true, fetchImpl: async () => ({ ok: true }) });
  r.submit(); await flush();
  assert.match(r.msg.textContent, /Could not save or send/);
  assert.doesNotMatch(r.msg.textContent, /^Saved/);
});

test("forms published: fetch failure keeps pending, success clears it", async () => {
  const bad = runForms({ pathname: "/app/clinic1/", fetchImpl: async () => ({ ok: false }) });
  bad.submit(); await flush();
  assert.match(bad.msg.textContent, /Saved on this device — it has not been sent yet/);
  assert.equal(pendingOf(bad.store).length, 1);

  const good = runForms({ pathname: "/app/clinic1/", fetchImpl: async () => ({ ok: true }) });
  good.submit(); await flush();
  assert.match(good.msg.textContent, /Request received/);
  assert.equal(pendingOf(good.store).length, 0);
  const body = JSON.parse(good.calls[0][1].body);
  assert.ok(body.cid && !("_cid" in body), "cid must pass app-data field validation");
});

test("forms submit validates all steps (no service bypass) and retries pending on load", async () => {
  const r = runForms({ pathname: "/app/clinic1/", choicesStep: true, fetchImpl: async () => ({ ok: true }) });
  r.submit(); await flush();
  assert.equal(r.calls.length, 0);
  assert.match(r.errBox.textContent, /choose a service/);

  const key = "wais-form-pending-v1:clinic1:appointments";
  const retry = runForms({
    pathname: "/app/clinic1/", fetchImpl: async () => ({ ok: true }),
    seed: { [key]: JSON.stringify([{ cid: "f1", name: "Ali", phone: "0300" }]) },
  });
  await flush();
  assert.equal(retry.calls.length, 1);
  assert.deepEqual(JSON.parse(retry.store.get(key)), []);
});

test("forms closed-days parse + guidance do not hardcode Sunday closed", () => {
  assert.doesNotMatch(formsJs(), /\.split\(','\)\.map\(Number\)/);
  assert.doesNotMatch(formatFormsGuidance("clinic"), /data-closed="0"/);
});
