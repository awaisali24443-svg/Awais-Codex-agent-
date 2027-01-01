// Sandbox isolation/timeouts (bugfix: node:vm host-object escape + untimed
// artifact handlers). Artifact scripts are untrusted: they must not reach
// the host process (env/fs), and infinite loops in scripts, lifecycle
// handlers, click/inline handlers, timers, or microtasks must return a
// blocker promptly instead of hanging the gate.
import test from "node:test";
import assert from "node:assert/strict";
import { executionGate } from "../modules/orchestration/sandbox.js";
import { renderedDomGate } from "../modules/orchestration/rendered-dom-gate.js";
import { interactionGate } from "../modules/orchestration/interaction-gate.js";

const page = (inner, script = "") => [{ name: "index.html", content:
  `<!doctype html><html lang="en"><head><title>Test</title></head><body>${inner}`
  + (script ? `<script>${script}</script>` : "") + `</body></html>` }];

test("isolation: constructor escapes via injected stubs are blocked, no env leak", () => {
  process.env.GATE_TEST_SECRET = "gate-secret-marker-12345";
  try {
    // Every classic vm escape route, each in try/catch: if any reaches the
    // host process, the script throws ESCAPED with the secret and the gate
    // detail would carry it.
    const r = executionGate(page(`<h1>Shop</h1>`, `
      const attempts = [
        () => fetch.constructor("return process")(),
        () => document.querySelector.constructor("return process")(),
        () => document.constructor.constructor("return process")(),
        () => URL.constructor("return process")(),
        () => Promise.constructor("return process")(),
        () => this.constructor.constructor("return process")(),
        () => globalThis.constructor.constructor("return process")(),
        () => ({}).constructor.constructor("return process")(),
        () => (async function () {}).constructor("return process")(),
        () => (function* () {}).constructor("return process")(),
        () => localStorage.getItem.constructor("return process")(),
        () => setTimeout.constructor("return process")(),
        () => new IntersectionObserver(() => {}).constructor.constructor("return process")(),
      ];
      for (const attempt of attempts) {
        try {
          const p = attempt();
          if (p && p.env) throw new Error("ESCAPED:" + p.env.GATE_TEST_SECRET);
        } catch (e) {
          if (String(e && e.message).startsWith("ESCAPED")) throw e;
        }
      }
      if (typeof process !== "undefined" || typeof require !== "undefined"
        || typeof Buffer !== "undefined")
        throw new Error("ESCAPED:host-global");
      document.querySelector("h1").textContent = "still fine";
    `));
    assert.equal(r.ok, true, JSON.stringify(r.findings));
    assert.equal(r.isolation, "process");
    assert.ok(!JSON.stringify(r).includes("gate-secret-marker-12345"));
  } finally {
    delete process.env.GATE_TEST_SECRET;
  }
});

test("isolation: uncaught escape attempt is a blocker, not RCE", () => {
  const r = executionGate(page("", `fetch.constructor("return process")().exit(1);`));
  assert.equal(r.ok, false);
  assert.match(r.findings[0].detail, /Code generation from strings disallowed/);
});

test("isolation: dynamic import and prototype pollution cannot reach host", () => {
  const r = executionGate(page(`<h1>x</h1>`, `
    import("node:fs").then(() => { throw new Error("ESCAPED import"); });
    Object.prototype.gatePolluted = "yes";
    Array.prototype.gatePolluted = "yes";
  `));
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.equal({}.gatePolluted, undefined);
  assert.equal([].gatePolluted, undefined);
});

test("timeout: infinite top-level script and microtask bomb return blockers", () => {
  for (const script of [
    `while (true) {}`,
    `(function f() { Promise.resolve().then(f); })();`,
    `(async () => { await null; while (true) {} })();`,
  ]) {
    const t = Date.now();
    const r = executionGate(page("", script));
    assert.equal(r.ok, false, script);
    assert.match(r.findings[0].detail, /timed out|exceeded isolated/);
    assert.ok(Date.now() - t < 15000, `gate hung on: ${script}`);
  }
});

test("timeout: infinite DOMContentLoaded and click handlers are interrupted", () => {
  const lifecycle = executionGate(page(`<h1>x</h1>`,
    `document.addEventListener("DOMContentLoaded", () => { while (true) {} });`));
  assert.equal(lifecycle.ok, false);
  assert.match(lifecycle.findings[0].detail, /timed out|exceeded isolated/);

  const t = Date.now();
  const click = executionGate(page(`<button id="b">Go</button>`,
    `document.getElementById("b").addEventListener("click", () => { while (true) {} });`));
  assert.equal(click.ok, false);
  assert.equal(click.clicksSimulated, 1);
  assert.match(click.findings[0].detail, /timed out|exceeded isolated/);
  assert.ok(Date.now() - t < 15000);
});

test("resource limits: memory bomb and ArrayBuffer allocation are contained", () => {
  const t = Date.now();
  // Filled arrays materialize real heap per iteration; a repeated
  // string + i is a cons-string sharing one chunk, so on a fast
  // runner it finished within the script timeout and never hit
  // the child heap limit (nondeterministic pass/fail by CPU speed).
  const bomb = executionGate(page("",
    `const a = []; for (let i = 0; i < 100000; i++) a.push(new Array(20000).fill(i));`));
  assert.equal(bomb.ok, false, JSON.stringify(bomb.findings));
  assert.ok(Date.now() - t < 20000);

  const ab = executionGate(page("", `const b = new ArrayBuffer(1000000000);`));
  assert.equal(ab.ok, false);
  assert.match(ab.findings[0].detail, /ArrayBuffer is not defined/);
});

test("isolation: hostile thrown values (Proxy traps, getter message) cannot hang host", () => {
  for (const script of [
    `throw new Proxy({}, { getOwnPropertyDescriptor() { while (true) {} },
       getPrototypeOf() { while (true) {} } });`,
    `throw { get message() { while (true) {} } };`,
  ]) {
    const t = Date.now();
    const r = executionGate(page("", script));
    assert.equal(r.ok, false, script);
    assert.ok(Date.now() - t < 20000, `gate hung describing thrown value: ${script}`);
  }
});

test("isolation: stray unhandled rejection does not crash the gate", () => {
  const r = executionGate(page(`<h1>x</h1>`,
    `Promise.reject(new Error("stray")); document.querySelector("h1").textContent = "ok";`));
  assert.equal(r.ok, true, JSON.stringify(r.findings));
});

test("rendered gate: escape attempt cannot fake rendering; timer loop times out", () => {
  const inner = `<section id="menu"><div id="menuList"></div></section>`
    + `<section id="hours"><p>Open 7 am to 11 pm</p></section>`;
  const live = renderedDomGate(page(inner, `
    try { fetch.constructor("return process")(); } catch (e) { /* blocked */ }
    document.getElementById("menuList").innerHTML =
      "<p>Chai Rs 80</p><p>Paratha Rs 60</p><p>Anda Rs 50</p>";
  `), "menu prices hours");
  assert.equal(live.ok, true, JSON.stringify(live.findings));
  assert.equal(live.isolation, "process");

  const t = Date.now();
  const loop = renderedDomGate(page(inner,
    `setTimeout(() => { while (true) {} }, 0);`), "menu prices hours");
  assert.equal(loop.ok, false);
  assert.ok(Date.now() - t < 20000);
});

test("interaction gate: inline-handler and listener loops are interrupted", () => {
  const obj = "add to cart order";
  const inner = (attrs) => `<button class="add" ${attrs}>+ Add</button>`
    + `<div>Total Rs <span id="total">0</span></div>`;
  const t = Date.now();
  const inline = interactionGate(page(inner(`onclick="while(true){}"`)), obj);
  assert.equal(inline.ok, false);
  assert.ok(inline.findings.some((f) => /handler-timeout|add-to-cart/.test(f.check)),
    JSON.stringify(inline.findings));
  assert.ok(Date.now() - t < 20000);

  const listener = interactionGate(page(inner(""),
    `document.querySelector(".add").addEventListener("click", () => { while (true) {} });`), obj);
  assert.equal(listener.ok, false);
  assert.ok(listener.findings.some((f) => /handler-timeout|add-to-cart/.test(f.check)),
    JSON.stringify(listener.findings));
});

test("interaction gate: working control still passes in isolated process", () => {
  const r = interactionGate(page(
    `<button class="add" data-price="80">+ Add</button><div>Total Rs <span id="total">0</span></div>`,
    `let t = 0;
     document.querySelector(".add").addEventListener("click", (e) => {
       try { e.target.constructor.constructor("return process")(); } catch (err) { /* blocked */ }
       t += +e.target.dataset.price;
       document.getElementById("total").textContent = t;
     });`),
    "add to cart order");
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.equal(r.isolation, "process");
});

test("isolation: no-script pages skip the child process", () => {
  const r = executionGate(page(`<h1>Static</h1>`));
  assert.equal(r.ok, true);
  assert.equal(r.scriptsRan, 0);
  assert.equal(r.isolation, "in-process");
  const rendered = renderedDomGate(page(
    `<section id="menu"><ul><li>Chai Rs 80</li><li>Paratha Rs 60</li><li>Anda Rs 50</li></ul></section>`
    + `<section id="hours"><p>Open 7 am to 11 pm</p></section>`), "menu prices hours");
  assert.equal(rendered.ok, true, JSON.stringify(rendered.findings));
  assert.equal(rendered.isolation, "in-process");
});
