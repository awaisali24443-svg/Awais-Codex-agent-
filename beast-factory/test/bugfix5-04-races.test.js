// BUGFIX 5-04: async races in publish/records/variants/preview modal.
// A response fetched for artifact A must never render into artifact
// B's modal (H8), publish state must not flash "unpublished" before
// metadata or be overwritten by a stale metadata reply (M17).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL(`../public/app-js/${name}`, import.meta.url), "utf8");
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const safeUrl = (u) => /^https:\/\//i.test(String(u || "")) ? esc(u) : "#";

// Minimal fake DOM: one persistent stub per selector; rewriting the
// publish/variants box innerHTML clears child list stubs, like a real
// innerHTML rewrite recreating #pubRecordsList/#veBody empty.
function makeDom() {
  const els = {};
  const mk = (sel) => {
    let html = "";
    const el = { id: sel.slice(1), className: "", onclick: null, dataset: {}, value: "",
      querySelectorAll: () => [], setAttribute() {}, after() {} };
    Object.defineProperty(el, "innerHTML", {
      get: () => html,
      set: (v) => { html = v;
        if (sel === "#previewPublishBox") { if (els["#pubRecordsList"]) els["#pubRecordsList"].innerHTML = ""; if (els["#pubVersionsList"]) els["#pubVersionsList"].innerHTML = ""; }
        if (sel === "#previewVariantsBox" && $("#veBody")) $("#veBody").innerHTML = "";
      } });
    return el;
  };
  const $ = (s) => els[s] ??= mk(s);
  const document = { createElement: () => mk("#created"), addEventListener() {} };
  return { els, $, document };
}
function deferredApi() {
  const calls = [];
  const api = (url, opts) => new Promise((resolve, reject) => calls.push({ url, opts, resolve, reject }));
  return { api, calls };
}
function loadModule(name, deps) {
  const src = read(name)
    .replace(/^import[^;]+;$/gm, "")
    .replace(/^export function/gm, "function");
  const names = Object.keys(deps);
  return new Function(...names, `${src}\nreturn { renderPublish: typeof renderPublish !== "undefined" ? renderPublish : null,
    invalidatePublish: typeof invalidatePublish !== "undefined" ? invalidatePublish : null,
    renderVariantsEditor: typeof renderVariantsEditor !== "undefined" ? renderVariantsEditor : null };`)(
    ...names.map((n) => deps[n]));
}
const submitOnce = (() => { const busy = new Set(); return async (scope, fn) => {
  if (busy.has(scope)) return null; busy.add(scope);
  try { return await fn(); } finally { busy.delete(scope); } }; })();
function publishHarness() {
  const { els, $, document } = makeDom();
  const { api, calls } = deferredApi();
  const toasts = [];
  const mod = loadModule("publish.js", { $, esc, safeUrl, document,
    act: async (fn) => fn(), api, submitOnce, toast: (m) => toasts.push(m), submitOnce: (scope, fn) => fn(),
    actionKey: (scope) => `${scope}:k`, clearActionKey: () => {},
    navigator: { clipboard: { writeText: async () => {} } }, confirm: () => true });
  return { els, $, calls, toasts, ...mod };
}
const tick = () => new Promise((r) => setImmediate(r));

test("records fetched for A resolving after switch to B are dropped", async () => {
  const h = publishHarness();
  h.renderPublish("A", { published: false });
  const p = h.els["#pubRecords"].onclick(); await tick();
  assert.match(h.calls[0].url, /\/A\/records/);
  h.renderPublish("B", { published: false }); // user switches artifact
  h.calls[0].resolve({ records: [{ id: "r1", collection: "orders", status: "new", data: { phone: "A-SECRET" } }] });
  await p;
  assert.ok(!h.$("#pubRecordsList").innerHTML.includes("A-SECRET"), "A's records not in B's modal");
});

test("versions fetched for A resolving after switch to B are dropped", async () => {
  const h = publishHarness();
  h.renderPublish("A", { published: true, version: 1, stableUrl: "https://x.example/a" });
  const p = h.els["#pubVersions"].onclick(); await tick();
  h.renderPublish("B", { published: false });
  h.calls[0].resolve({ versions: [{ id: "vA", version: 9, summary: "A-ONLY" }] });
  await p;
  assert.ok(!h.$("#pubVersionsList").innerHTML.includes("A-ONLY"), "A's versions not in B's modal");
});

test("publish completion after switch does not overwrite B's modal (toast still reports)", async () => {
  const h = publishHarness();
  h.renderPublish("A", { published: false });
  const p = h.els["#pubPublish"].onclick({ currentTarget: h.els["#pubPublish"] }); await tick();
  h.renderPublish("B", { published: false });
  h.calls[0].resolve({ publish: { published: true, version: 1, stableUrl: "https://x.example/a" } });
  await p;
  assert.ok(!h.els["#previewPublishBox"].innerHTML.includes("x.example/a"), "A's publish state not in B's modal");
  assert.ok(h.toasts.some((t) => /Published/.test(t)));
});

test("loading state has no publish action; stale metadata cannot overwrite a mutation", () => {
  const h = publishHarness();
  h.renderPublish("A", null); // metadata in flight
  assert.ok(!h.els["#previewPublishBox"].innerHTML.includes('id="pubPublish"'), "no premature Publish button");
  assert.match(h.els["#previewPublishBox"].innerHTML, /Checking publish status/);
  // Row-publish lands while metadata is still in flight…
  h.renderPublish("A", { published: true, version: 2, stableUrl: "https://x.example/a" }, { mutation: true });
  // …then the older metadata snapshot arrives saying unpublished.
  h.renderPublish("A", { published: false }, { metadata: true });
  assert.match(h.els["#previewPublishBox"].innerHTML, /Published · v2/, "mutation state kept");
  // Metadata error state also exposes no actions.
  h.renderPublish("C", null, { error: true });
  assert.ok(!h.els["#previewPublishBox"].innerHTML.includes('id="pubPublish"'));
  // Close (null) clears the box so records leave the hidden DOM.
  h.renderPublish(null);
  assert.equal(h.els["#previewPublishBox"].innerHTML, "");
});

test("variants fetched for A resolving after switch to B are dropped; accent is sanitised", async () => {
  const { els, $, document } = makeDom();
  const { api, calls } = deferredApi();
  const invalidated = [];
  const mod = loadModule("variants-editor.js", { $, esc, document,
    act: async (fn) => fn(), api, submitOnce, toast: () => {}, submitOnce: (scope, fn) => fn(),
    actionKey: (scope) => `${scope}:k`, clearActionKey: () => {},
    invalidatePublish: (id, msg) => invalidated.push([id, msg]) });
  mod.renderVariantsEditor("A");
  const p = els["#veLoad"].onclick({ currentTarget: els["#veLoad"] }); await tick();
  mod.renderVariantsEditor("B");
  calls[0].resolve({ variants: [{ id: "v1", name: "A-VARIANT", palette: { accent: "red;position:fixed" } }], sections: [] });
  await p;
  assert.ok(!$("#veBody").innerHTML.includes("A-VARIANT"), "A's variants not in B's modal");
  // Current-artifact load renders, with CSS-injection accent replaced.
  mod.renderVariantsEditor("B");
  const p2 = els["#veLoad"].onclick({ currentTarget: els["#veLoad"] }); await tick();
  calls[1].resolve({ variants: [{ id: "v1", name: "B-VARIANT", palette: { accent: "red;position:fixed" } }], sections: [] });
  await p2;
  assert.ok($("#veBody").innerHTML.includes("B-VARIANT"));
  assert.ok(!$("#veBody").innerHTML.includes("position:fixed"), "accent CSS injection blocked");
});

test("preview: body renders before metadata fetch; close invalidates publish/variants", () => {
  const js = read("preview.js");
  const open = js.slice(js.indexOf("async function openPreview"), js.indexOf("function closePreview"));
  assert.ok(open.indexOf("renderBodyAndButtons();") < open.indexOf("await api("),
    "body rendered before awaiting metadata (M17)");
  assert.match(open, /renderPublish\(id, r\.artifact\.publish \|\| \{ published: false \}, \{ metadata: true \}\)/);
  assert.match(open, /renderPublish\(id, null, \{ error: true \}\)/);
  const close = js.slice(js.indexOf("function closePreview"), js.indexOf("async function deployWithApproval"));
  assert.match(close, /renderPublish\(null\)/);
  assert.match(close, /renderVariantsEditor\(null\)/);
});
