// Light-stream premium dark recipe: detection, contract wiring,
// contrast + reduced-motion safety, QA gates still pass.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LIGHT_STREAM, wantsLightStream, lightStreamCss, lightStreamJs,
  formatLightStreamGuidance, selectDesign, formatDesignGuidance } from "../modules/templates/backend.js";
import { uiQualityGate } from "../modules/orchestration/ui-gate.js";
import { antiSlopGate } from "../modules/orchestration/anti-slop-gate.js";

test("premium/dark/3D briefs trigger light-stream, plain local briefs do not", () => {
  for (const s of ["premium dark agency site", "3D immersive landing", "awwwards style portfolio",
    "cinematic neon product page", "light stream hero"])
    assert.equal(wantsLightStream(s), true, s);
  assert.equal(wantsLightStream("Noor Coffee menu prices hours"), false);
  assert.equal(wantsLightStream("bakery orders dashboard"), false);
});
test("guidance wired only when requested; CSS/JS canvas-free + reduced-motion", () => {
  const premium = formatDesignGuidance(selectDesign("premium dark agency landing page"));
  assert.match(premium, /LIGHT-STREAM PREMIUM DARK RECIPE/);
  assert.match(premium, /w-stream-intro/);
  assert.match(premium, /prefers-reduced-motion/);
  const plain = formatDesignGuidance(selectDesign("Noor Coffee landing page menu"));
  assert.doesNotMatch(plain, /LIGHT-STREAM/);
  const css = lightStreamCss(), js = lightStreamJs();
  assert.match(css, /stroke-dashoffset:calc\(100 - var\(--stream\)\*100\)/);
  assert.match(css, /@media\(prefers-reduced-motion:reduce\)\{\.w-stream-intro\{display:none\}/);
  assert.doesNotMatch(css + js, /canvas|three|purple|violet|indigo/i);
  assert.match(js, /IntersectionObserver/);
  assert.match(js, /passive:true/);
  assert.equal(LIGHT_STREAM.palette.accent, "#a3e635");
});
test("sample light-stream page passes UI + anti-slop gates", () => {
  const page = `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<style>:root{--bg:#07090a;--surface:#0e1210;--ink:#f2f5e9;--accent:#a3e635}
body{background:#07090a;color:#f2f5e9;font-family:system-ui}h1{font-size:3rem}
a.btn{display:inline-flex;min-height:50px;padding:13px 26px;background:#a3e635;color:#131a05;border-radius:999px}
a.btn:hover{filter:brightness(1.06)}a:focus-visible{outline:3px solid #a3e635}
section{padding:80px 20px;transition:opacity .7s ease}@media(max-width:760px){h1{font-size:2.2rem}}
${lightStreamCss()}</style></head><body id="top">
<div class="w-stream-intro"><span class="w-stream-count">0</span></div>
<div class="w-stream" aria-hidden="true"><svg viewBox="0 0 100 100" preserveAspectRatio="none"><path class="track" pathLength="100" d="M50 0 C 78 18, 22 34, 50 50 C 78 66, 22 82, 50 100"/><path class="flow" pathLength="100" d="M50 0 C 78 18, 22 34, 50 50 C 78 66, 22 82, 50 100"/><circle class="head" r="1.1" cx="50" cy="0"/></svg></div>
<header><nav><a class="w-stream-logo" href="#top"><span class="fold"><i></i></span>Studio</a></nav></header>
<main><section data-stream><h1>We build brands that move</h1><p>Agency work, process and proof.</p><a class="btn" href="#work">See work</a></section>
<section id="work" data-stream><h2>Work</h2><p>Selected projects with real outcomes.</p></section>
<section data-stream><h2>Process</h2><p>Discover, design, build, launch.</p></section>
<section data-stream><h2>Start</h2><p>Tell us about the project.</p><a class="btn" href="#top">Back to top</a></section></main>
<footer><p>Studio — Lahore</p></footer>${lightStreamJs()}</body></html>`;
  const artifacts = [{ name: "index.html", owner: "code", content: page }];
  const ui = uiQualityGate(artifacts, "premium dark agency landing page");
  assert.equal(ui.ok, true, JSON.stringify(ui.findings));
  const slop = antiSlopGate(artifacts, "premium dark agency landing page");
  assert.equal(slop.ok, true, JSON.stringify(slop.findings));
});
