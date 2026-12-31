// Accessibility + performance gate: token contrast, focus, keyboard,
// tap targets, image weight/CLS, motion safety, wired into fullQaGate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { a11yPerfGate, contrastRatio } from "../modules/orchestration/a11y-perf-gate.js";
import { fullQaGate } from "../modules/orchestration/qa-gate.js";
import { componentCss, selectDesign } from "../modules/templates/backend.js";

const page = (css, body) => [{ name: "index.html", owner: "code", content:
  `<!DOCTYPE html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>${body}</body></html>` }];
const blockers = (r) => r.findings.filter((f) => f.severity === "blocker").map((f) => f.check);

test("contrastRatio matches WCAG reference values", () => {
  assert.ok(Math.abs(contrastRatio("#000000", "#ffffff") - 21) < 0.1);
  assert.ok(Math.abs(contrastRatio("#777777", "#ffffff") - 4.48) < 0.05);
});

test("token contrast: unreadable --ink/--bg blocked, AA pair passes", () => {
  const bad = a11yPerfGate(page(":root{--ink:#bbbbbb;--bg:#ffffff}body{color:var(--ink);background:var(--bg)}", "<h1>Shop</h1>"));
  assert.equal(bad.ok, false); assert.ok(blockers(bad).includes("a11y:contrast-tokens"));
  const good = a11yPerfGate(page(":root{--ink:#1a1a1a;--bg:#ffffff}body{color:var(--ink);background:var(--bg)}a:focus-visible{outline:2px solid #1a1a1a}", "<h1>Shop</h1><a href=\"tel:+920000000000\">Call</a>"));
  assert.deepEqual(blockers(good), []);
});

test("focus removal, positive tabindex, click-div, nameless button blocked", () => {
  const r = a11yPerfGate(page("a:focus{outline:none}", `<h1>x</h1><a href="#a" tabindex="3">go</a><div onclick="go()">Tap</div><button></button>`));
  for (const c of ["a11y:focus-visible", "a11y:tab-order", "a11y:keyboard-access", "a11y:button-name"])
    assert.ok(blockers(r).includes(c), c);
  // outline:none WITH replacement (WAIS .w-input pattern) is fine
  const ok = a11yPerfGate(page(".i:focus{outline:none;box-shadow:0 0 0 4px #999}", `<h1>x</h1><label for="n">Name</label><input class="i" id="n">`));
  assert.deepEqual(blockers(ok), []);
});

test("tap target under 40px both sides blocked; image alt/weight enforced", () => {
  const r = a11yPerfGate(page(".b{width:24px;height:24px;cursor:pointer}", `<h1>x</h1><button class="b">Go</button><img src="a.jpg">`));
  assert.ok(blockers(r).includes("a11y:tap-target"));
  assert.ok(blockers(r).includes("a11y:img-alt"));
  const heavy = a11yPerfGate(page("", `<h1>x</h1><img alt="shop" width="800" height="600" src="data:image/jpeg;base64,${"A".repeat(600000)}">`));
  assert.ok(blockers(heavy).includes("a11y:image-weight"));
});

test("infinite motion without reduced-motion blocked; with fallback passes", () => {
  const bad = a11yPerfGate(page(".x{animation:spin 2s infinite}@keyframes spin{to{transform:rotate(1turn)}}", "<h1>x</h1>"));
  assert.ok(blockers(bad).includes("a11y:motion-safety"));
  const good = a11yPerfGate(page(".x{animation:spin 2s infinite}@media (prefers-reduced-motion:reduce){.x{animation:none}}", "<h1>x</h1>"));
  assert.deepEqual(blockers(good), []);
});

test("WAIS component page passes; qa-report exempt; fullQaGate carries a11y findings", () => {
  const sel = selectDesign("Noor Coffee landing page");
  const good = page(componentCss(sel.tokens),
    `<header><nav><a href="#top">Noor</a></nav></header><main id="top"><section><h1>Warm coffee</h1><a class="w-btn" href="tel:+920000000000">Call</a></section><section><h2>Menu</h2><p>Espresso Rs 350, cappuccino Rs 450, fresh beans daily.</p></section><section><h2>Visit</h2><form><label for="n">Name</label><input class="w-input" id="n"><button class="w-btn" type="submit">Book</button></form></section><section><h2>Hours</h2><p>8am-10pm every day, Shabqadar bazaar.</p></section></main><footer>Noor Coffee</footer>`);
  assert.deepEqual(blockers(a11yPerfGate(good, "landing page website")), []);
  assert.equal(a11yPerfGate([{ name: "qa-report.html", owner: "qa", content: "<img src=x>" }]).artifactsChecked, 0);
  const bad = page(":root{--ink:#cccccc;--bg:#ffffff}body{color:var(--ink);background:var(--bg)}",
    `<main><section><h1>Shop</h1><p>${"Fresh goods daily. ".repeat(60)}</p></section></main>`);
  const r = fullQaGate(bad, "landing page website");
  assert.equal(r.ok, false);
  assert.ok(r.a11yPerf && r.findings.some((f) => f.check === "a11y:contrast-tokens"));
});
