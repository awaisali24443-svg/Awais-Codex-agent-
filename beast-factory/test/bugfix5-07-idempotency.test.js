// BUGFIX 5-07: double-click idempotency + API timeout (H13 + H5).
// Publish/unpublish/edit/restore/row-publish and variant/editor apply
// must not duplicate on double-click (in-flight scope guard + one
// pending idempotency key per logical action, reused on retry until
// success), and the api() timeout must cover the body read, not just
// response headers.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name) => readFileSync(new URL(`../public/app-js/${name}`, import.meta.url), "utf8");
const esc = (s) => String(s ?? "").replace(/[&<>\"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const safeUrl = (u) => /^https:\/\//i.test(String(u || "")) ? esc(u) : "#";
const tick = () => new Promise((r) => setImmediate(r));

// Load a browser module with imports stripped and deps injected
// (same harness style as bugfix5-04-races.test.js).
function loadModule(name, deps, returns) {
  const src = read(name)
    .replace(/^import[^;]+;$/gm, "")
    .replace(/^export function/gm, "function")
    .replace(/^export \{[^}]*\};$/gm, "");
  const names = Object.keys(deps);
  return new Function(...names, `${src}\nreturn { ${returns} };`)(...names.map((n) => deps[n]));
}
function loadApi(fetchImpl) {
  return loadModule("api.js", {
    $: () => null, state: null, setState() {}, load: async () => {},
    localStorage: { removeItem() {} }, fetch: fetchImpl,
    document: { body: { classList: { add() {}, remove() {} } } }, window: {},
  }, "api, act, withBusy, submitOnce, actionKey, clearActionKey");
}
const abortErr = () => { const e = new Error("aborted"); e.name = "AbortError"; return e; };
// Response whose headers arrive instantly but whose body stalls
// until the request signal aborts (the H5 hang).
const stalledBodyFetch = (seen) => async (path, opts) => {
  seen.push(opts);
  if (opts.signal.aborted) throw abortErr();
  return { status: 200, ok: true, headers: { get: () => null },
    json: () => new Promise((_, reject) =>
      opts.signal.addEventListener("abort", () => reject(abortErr()), { once: true })) };
};

test("api timeout covers body read: stalled body aborts as timeout, not hang/success", async () => {
  const seen = [];
  const { api } = loadApi(stalledBodyFetch(seen));
  const t0 = Date.now();
  await assert.rejects(api("/api/artifacts/a/edit", { method: "POST", body: "{}", timeoutMs: 40 }),
    (e) => e.code === "timeout" && e.status === 0);
  assert.ok(Date.now() - t0 < 2000, "aborted promptly at the budget");
  assert.equal(seen[0].timeoutMs, undefined, "timeoutMs not forwarded to fetch");
  assert.ok(seen[0].signal instanceof AbortSignal, "fetch got the composed signal");
});

test("api composes caller signal: caller abort during body is 'aborted', not timeout", async () => {
  const { api } = loadApi(stalledBodyFetch([]));
  const ctrl = new AbortController();
  const p = api("/api/state", { signal: ctrl.signal, timeoutMs: 60000 });
  await tick(); ctrl.abort();
  await assert.rejects(p, (e) => e.code === "aborted" && e.name === "AbortError");
  // Already-aborted caller signal also wins immediately.
  const pre = new AbortController(); pre.abort();
  await assert.rejects(api("/api/state", { signal: pre.signal }), (e) => e.code === "aborted");
});

test("api still: 304 passthrough, invalid JSON fallback, HTTP error shape", async () => {
  const { api } = loadApi(async (path) => path.includes("304")
    ? { status: 304, ok: false, headers: { get: () => null }, json: async () => { throw new Error("no body"); } }
    : path.includes("bad")
      ? { status: 500, ok: false, headers: { get: () => "req-1" }, json: async () => { throw new SyntaxError("x"); } }
      : { status: 200, ok: true, headers: { get: () => null }, json: async () => { throw new SyntaxError("x"); } });
  assert.deepEqual(await api("/x304"), { __notModified: true });
  assert.deepEqual(await api("/ok"), {});
  await assert.rejects(api("/bad"), (e) => e.status === 500 && e.requestId === "req-1");
});

test("submitOnce: one run per scope in flight, other scopes parallel, releases after settle/throw", async () => {
  const { submitOnce } = loadApi(async () => { throw new Error("unused"); });
  let release; const gate = new Promise((r) => { release = r; });
  let runs = 0;
  const first = submitOnce("edit:a", async () => { runs++; await gate; return "done"; });
  assert.equal(await submitOnce("edit:a", async () => { runs++; }), null, "concurrent same scope is a no-op");
  assert.equal(await submitOnce("edit:b", async () => "other"), "other", "different scope runs");
  release(); assert.equal(await first, "done"); assert.equal(runs, 1);
  assert.equal(await submitOnce("edit:a", async () => "again"), "again", "scope reusable after settle");
  await assert.rejects(submitOnce("edit:a", async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await submitOnce("edit:a", async () => "recovered"), "recovered", "throw releases the scope");
});

test("actionKey: reused until cleared on success, then fresh", () => {
  const { actionKey, clearActionKey } = loadApi(async () => { throw new Error("unused"); });
  const k1 = actionKey("publish:a");
  assert.equal(actionKey("publish:a"), k1, "retry reuses the pending key");
  assert.notEqual(actionKey("publish:b"), k1);
  clearActionKey("publish:a");
  assert.notEqual(actionKey("publish:a"), k1, "after success a new logical action gets a new key");
});

test("withBusy: disables in flight, restores prior disabled state, double-call ignored", async () => {
  const { withBusy } = loadApi(async () => { throw new Error("unused"); });
  const mkBtn = (disabled) => ({ tagName: "BUTTON", dataset: {}, disabled, attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } });
  const btn = mkBtn(false);
  let release; const gate = new Promise((r) => { release = r; });
  const p = withBusy(btn, async () => { await gate; return 1; });
  assert.equal(btn.disabled, true); assert.equal(btn.attrs["aria-busy"], "true");
  assert.equal(await withBusy(btn, async () => 2), null, "second tap while busy ignored");
  release(); assert.equal(await p, 1);
  assert.equal(btn.disabled, false); assert.equal(btn.attrs["aria-busy"], undefined);
  const dead = mkBtn(true); // e.g. summary-only Restore: must stay disabled
  await withBusy(dead, async () => {});
  assert.equal(dead.disabled, true, "previously-disabled control is not re-enabled (M6)");
});

// ---- publish/edit paths through the real publish.js + submitOnce ----
function publishHarness() {
  const { submitOnce, actionKey, clearActionKey } = loadApi(async () => { throw new Error("unused"); });
  const els = {};
  const mk = (sel) => {
    let html = "";
    const el = { id: sel.slice(1), className: "", onclick: null, dataset: {}, value: "",
      querySelectorAll: () => [], setAttribute() {}, after() {} };
    Object.defineProperty(el, "innerHTML", { get: () => html, set: (v) => { html = v; } });
    return el;
  };
  const $ = (s) => els[s] ??= mk(s);
  let rowClick = null;
  const document = { createElement: () => mk("#created"),
    addEventListener: (ev, fn) => { if (ev === "click") rowClick = fn; } };
  const calls = [];
  const api = (url, opts) => new Promise((resolve, reject) => calls.push({ url, opts, resolve, reject }));
  const mod = loadModule("publish.js", { $, esc, safeUrl, document,
    act: async (fn) => { try { return await fn(); } catch { return null; } }, api, submitOnce, actionKey, clearActionKey, toast: () => {},
    navigator: { clipboard: { writeText: async () => {} } }, confirm: () => true },
    "renderPublish");
  const bodyOf = (i) => JSON.parse(calls[i].opts.body);
  const rowPublish = (id) => rowClick({ target: { closest: () => ({ dataset: { artPublish: id } }) } });
  return { els, $, calls, bodyOf, rowPublish, ...mod };
}

test("edit: double-click + prompt-change mid-flight = one request; retry reuses key until success", async () => {
  const h = publishHarness();
  h.renderPublish("A", { published: false });
  h.$("#pubEditPrompt").value = "make the hero green";
  const click = () => h.els["#pubEdit"].onclick({ currentTarget: h.els["#pubEdit"] });
  const p1 = click(); click(); // double-click
  h.$("#pubEditPrompt").value = "completely different edit";
  click(); // changed prompt while in flight: still guarded
  await tick();
  assert.equal(h.calls.length, 1, "exactly one edit request sent");
  const key1 = h.bodyOf(0).idempotencyKey;
  assert.ok(key1.startsWith("edit:A:"));
  h.calls[0].reject(new Error("timed out")); await p1; await tick();
  h.$("#pubEditPrompt").value = "make the hero green";
  const p2 = click(); await tick();
  assert.equal(h.calls.length, 2, "retry after failure sends again");
  assert.equal(h.bodyOf(1).idempotencyKey, key1, "same logical edit reuses its key (server dedupes)");
  h.calls[1].resolve({}); await p2; await tick();
  const p3 = click(); await tick();
  assert.equal(h.calls.length, 3);
  assert.notEqual(h.bodyOf(2).idempotencyKey, key1, "after success the next edit is a new logical action");
  h.calls[2].resolve({}); await p3;
});

test("publish: modal + row buttons mutually exclude; failure keeps key, success clears it", async () => {
  const h = publishHarness();
  h.renderPublish("A", { published: false });
  const p1 = h.els["#pubPublish"].onclick({ currentTarget: h.els["#pubPublish"] });
  h.rowPublish("A"); // row Publish while modal Publish in flight
  await tick();
  assert.equal(h.calls.length, 1, "one publish request across both buttons");
  const key1 = h.bodyOf(0).idempotencyKey;
  h.calls[0].reject(new Error("network")); await p1; await tick();
  const p2 = h.rowPublish("A"); await tick();
  assert.equal(h.calls.length, 2);
  assert.equal(h.bodyOf(1).idempotencyKey, key1, "retry from the other button reuses the key");
  h.calls[1].resolve({ publish: { published: true, version: 1, stableUrl: "https://x.example/a" } });
  await p2; await tick();
  const p3 = h.rowPublish("A"); await tick();
  assert.equal(h.calls.length, 3);
  assert.notEqual(h.bodyOf(2).idempotencyKey, key1, "fresh key after success");
  h.calls[2].resolve({ publish: { published: true, version: 1, stableUrl: "https://x.example/a" } });
  await p3;
});

test("variants/editor apply: tapping two variant buttons sends one editor request", async () => {
  const { submitOnce, actionKey, clearActionKey } = loadApi(async () => { throw new Error("unused"); });
  const els = {};
  const variantBtns = [{ dataset: { variant: "v1" } }, { dataset: { variant: "v2" } }];
  const mk = (sel) => {
    let html = "";
    const el = { id: sel.slice(1), className: "", onclick: null, dataset: {}, value: "",
      querySelectorAll: (q) => q === "[data-variant]" ? variantBtns : [],
      setAttribute() {}, after() {} };
    Object.defineProperty(el, "innerHTML", { get: () => html, set: (v) => { html = v; } });
    return el;
  };
  const $ = (s) => els[s] ??= mk(s);
  const calls = [];
  const api = (url, opts) => new Promise((resolve, reject) => calls.push({ url, opts, resolve, reject }));
  const mod = loadModule("variants-editor.js", { $, esc, document: { createElement: () => mk("#c") },
    act: async (fn) => { try { return await fn(); } catch { return null; } }, api, submitOnce, actionKey, clearActionKey, toast: () => {}, invalidatePublish() {} },
    "renderVariantsEditor");
  mod.renderVariantsEditor("A");
  const loaded = els["#veLoad"].onclick({ currentTarget: els["#veLoad"] });
  await tick();
  calls[0].resolve({ variants: [
    { id: "v1", name: "One", note: "", font: "sans", density: "comfortable", palette: { accent: "#a3e635" } },
    { id: "v2", name: "Two", note: "", font: "serif", density: "compact", palette: { accent: "#38bdf8" } }],
    sections: [] });
  await loaded; await tick();
  const p1 = variantBtns[0].onclick(); variantBtns[1].onclick(); // second tap, different button
  await tick();
  const editorCalls = calls.filter((c) => c.url.endsWith("/editor"));
  assert.equal(editorCalls.length, 1, "one editor apply in flight per artifact");
  editorCalls[0].resolve({}); await p1;
});

test("source: publish/restore/records/variants all route through submitOnce guards", () => {
  const pub = read("publish.js"), ve = read("variants-editor.js"), api = read("api.js");
  for (const scope of ["publish-state:${id}", "edit:${id}", "record:${id}:"])
    assert.ok(pub.includes(`submitOnce(`) && pub.includes(scope), `publish guard ${scope}`);
  assert.ok(ve.includes("submitOnce(`editor:${id}`"), "editor guard");
  assert.ok(!pub.includes("key(`${sub}:${id}`)"), "no fresh-key-per-click helper left");
  assert.match(api, /clearTimeout\(timer\)[\s\S]{0,200}finally|finally \{[^}]*clearTimeout\(timer\)/,
    "timeout timer cleared in finally, after body read");
});
