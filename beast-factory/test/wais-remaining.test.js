// Remaining WAIS audit items (database cleanup parked, not touched):
// template innerHTML escaping, new Function safety, idempotency, lime brand.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
import { showcaseJs, showcaseCss } from "../modules/templates/showcase.js";
import { WAIS_BRAND, waisLogoSvg } from "../modules/templates/brand.js";
import { executableChecks } from "../modules/orchestration/evidence-checks.js";

test("showcase name: markup escaped, only bare <em> (lime accent) survives", () => {
  const name = { innerHTML: "" };
  const item = { dataset: { name: '<img src=x onerror="pwn()">MODEL <em>LIME</em> <em class="x">no</em>', meta: "m", specs: "a|b" }, setAttribute() {}, addEventListener() {} };
  const specs = { innerHTML: "x", appendChild() {} };
  const root = {
    querySelectorAll: (s) => (s.includes("item") ? [item] : []),
    querySelector: (s) => (s.includes("name") ? name : s.includes("specs") ? specs : { textContent: "", setAttribute() {}, addEventListener() {} }),
  };
  const document = { querySelectorAll: () => [root], createElement: () => ({ textContent: "", append() {}, appendChild() {} }) };
  vm.runInNewContext(showcaseJs().replace(/<\/?script>/g, ""), { document });
  assert.ok(!name.innerHTML.includes("<img"), name.innerHTML);
  assert.ok(name.innerHTML.includes("&lt;img"), name.innerHTML);
  assert.ok(name.innerHTML.includes("<em>LIME</em>"), name.innerHTML);
  assert.ok(!name.innerHTML.includes('<em class='), name.innerHTML);
});

test("syntax check compiles only: artifact code never executes", () => {
  delete globalThis.__waisPwned;
  const r = executableChecks([{ name: "a.js", content: "globalThis.__waisPwned = 1;" }]);
  assert.equal(r.ok, true);
  assert.equal(globalThis.__waisPwned, undefined);
  const src = fs.readFileSync(new URL("../modules/orchestration/evidence-checks.js", import.meta.url), "utf8");
  assert.ok(!src.includes("new Function"), "no new Function in evidence checks");
});

test("syntax check: module imports/exports and top-level await parse; errors block", () => {
  const good = "import {\n  a,\n  b\n} from './x.js';\nexport const c = a + b;\nconst d = await Promise.resolve(c);\nexport default d;";
  assert.equal(executableChecks([{ name: "m.js", content: good }]).ok, true);
  assert.equal(executableChecks([{ name: "m.js", content: "const = ;" }]).ok, false);
  const huge = "x".repeat(512001);
  const r = executableChecks([{ name: "big.js", content: huge }]);
  assert.equal(r.ok, false);
  assert.match(r.findings[0].detail, /too large/);
});

test("WAIS lime branding preserved", () => {
  assert.equal(WAIS_BRAND.dark.accent, "#A3E635"); assert.match(waisLogoSvg(), /#A3E635/);
  assert.match(showcaseCss(), /\.w-show-name em\{[^}]*color:var\(--accent\)/);
});

test("idempotency: failed submitOnce releases scope; concurrent dup joins", async () => {
  const src = fs.readFileSync(new URL("../public/app-js/api.js", import.meta.url), "utf8")
    .replace(/^import[^;]+;$/gm, "").replace(/^export function/gm, "function")
    .replace(/^export \{[^}]*\};?$/gm, "");
  const deps = { $: () => null, state: null, setState() {}, load: async () => {},
    localStorage: { removeItem() {} }, fetch: async () => { throw new Error("unused"); },
    document: { body: { classList: { add() {}, remove() {} } } }, window: {} };
  const names = Object.keys(deps);
  const { submitOnce } = new Function(...names, src + "\nreturn { submitOnce };")(...names.map((n) => deps[n]));
  let calls = 0;
  await assert.rejects(submitOnce("k", async () => { calls++; throw new Error("boom"); }));
  assert.equal(await submitOnce("k", async () => { calls++; return 42; }), 42);
  assert.equal(calls, 2, "retry after failure runs exactly once more");
  let runs = 0; const gate = new Promise((r) => setImmediate(r));
  const [a, b] = await Promise.all([
    submitOnce("c", async () => { runs++; await gate; return 7; }),
    submitOnce("c", async () => { runs++; return 9; }),
  ]);
  assert.equal(runs, 1); assert.equal(a, 7); assert.equal(b, null);
});
