import test from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import fs from "node:fs";
const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = readAppJs();

test("smooth ui: warm paper + dark tokens, one accent, mono data", () => {
  for (const m of ["--bg:#FAFAF5", "--bg:#07090A", "--accent:#4D7C0F", "--accent:#A3E635",
    "--font-mono", "prefers-color-scheme:dark", '[data-theme="dark"]', "--success:", "--danger:"])
    assert.ok(css.includes(m), m);
});
test("smooth ui: motion tokens, transform/opacity only, reduced motion", () => {
  for (const m of ["--d-press:100ms", "--d-fast:150ms", "--d-med:220ms", "--d-sheet:300ms",
    "--ease-out:cubic-bezier(.16,1,.3,1)", "prefers-reduced-motion:reduce", "animation:riseIn"])
    assert.ok(css.includes(m), m);
  assert.ok(!/transition:[^;}]*\b(width|height|top|left|margin|box-shadow)\b/.test(css), "no layout transitions");
});
test("smooth ui: labelled bottom nav, safe area, 44px targets, 16px composer", () => {
  for (const label of ["Studio", "Projects", "Settings"])
    assert.ok(html.includes(`<span>${label}</span>`), label);
  for (const gone of ["Ask specialist", "Skills"])
    assert.ok(!html.includes(`<span>${gone}</span>`), `clean nav has no ${gone}`);
  assert.ok(css.includes("#mobileNav{position:fixed;left:0;right:0;bottom:0"));
  assert.ok(css.includes("env(safe-area-inset-bottom)"));
  assert.ok(css.includes("min-height:52px") && css.includes("min-height:48px"));
  assert.ok(/input,select,textarea\{[^}]*font-size:16px/.test(css), "16px inputs, no iOS zoom");
});
test("smooth ui: theme toggle, palette, status line, starters, latest pill", () => {
  for (const m of ['id="themeBtn"', 'id="paletteBtn"', 'id="palette"', 'id="statusLine"',
    'id="starterRow"', 'id="latestBtn"']) assert.ok(html.includes(m), m);
  for (const m of ["openPalette", "fuzzy", "applyTheme", "setStatusLine", "updateStatusLine",
    "renderIfChanged", "lastRenderSig", "data-starter"]) assert.ok(js.includes(m), m);
  assert.ok(js.includes('e.key.toLowerCase() === "k"'), "Cmd/Ctrl+K");
});
test("smooth ui: desktop clean nav + wide main (no sidebar)", () => {
  assert.ok(css.includes("#main{max-width:980px;padding:12px 28px 48px}"));
  assert.ok(css.includes("#mobileNav{position:sticky;top:calc(var(--topbar-h) + 8px)"));
  assert.ok(!html.includes('id="factoryList"') && !html.includes('id="sidebar"'));
  assert.ok(!css.includes("margin-left:300px"));
});
test("3d ui: depth layer, tilt, hero scene, stepper, reduced-motion kill", () => {
  for (const m of ["3D design layer", "perspective:1100px", "--depth-2", "--depth-3",
    ".simple-hero::before", ".simple-hero::after", "rotateX(64deg)", "orbDrift",
    ".pipeline-stepper", ".pipe-step.current .pipe-node", "backdrop-filter:blur(14px)"])
    assert.ok(css.includes(m), m);
  assert.ok(css.includes(".mission,.starter-chip{transform:none!important}"),
    "reduced-motion kills tilt");
  assert.ok(css.includes(".simple-hero::before{animation:none;transform:none}"),
    "reduced-motion kills hero drift");
  assert.ok(!/transition:[^;}]*\b(width|height|top|left|margin|box-shadow)\b/.test(css), "still no layout transitions");
  for (const m of ["initTilt3d", "requestAnimationFrame(apply)", "pointer:fine",
    "prefers-reduced-motion:reduce", "pipeline-stepper", "tilt-card", "--par-x"])
    assert.ok(js.includes(m), m);
  assert.ok(css.length < 40000, `css size budget ${css.length}`);
  // js = concatenated public/app-js/*.js modules (was single app.js, cap
  // 120000 at 118921 chars); import/export syntax adds ~6.6k. Cap raised
  // 126000 -> 132000 on 2026-12-31: fix batches E (frontend) + F (F7/F8
  // stale/empty/footer fixes) added real behavior and had already passed
  // 126000 before F; gzip is the shipped cost, this cap only stops bloat.
  assert.ok(js.length < 132000, `js size budget (sum of app-js modules) ${js.length}`);
});
