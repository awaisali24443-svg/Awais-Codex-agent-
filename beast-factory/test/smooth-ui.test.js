import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const css = fs.readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = fs.readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

test("smooth ui: warm paper + dark tokens, one accent, mono data", () => {
  for (const m of ["--bg:#FAF9F7", "--bg:#131211", "--accent:#5B3DF0", "--accent:#A78BFA",
    "--font-mono", "prefers-color-scheme:dark", '[data-theme="dark"]', "--success:", "--danger:"])
    assert.ok(css.includes(m), m);
});
test("smooth ui: motion tokens, transform/opacity only, reduced motion", () => {
  for (const m of ["--d-press:100ms", "--d-fast:150ms", "--d-med:220ms", "--d-sheet:300ms",
    "--ease-out:cubic-bezier(.16,1,.3,1)", "prefers-reduced-motion:reduce", "content-visibility:auto"])
    assert.ok(css.includes(m), m);
  assert.ok(!/transition:[^;}]*\b(width|height|top|left|margin|box-shadow)\b/.test(css), "no layout transitions");
});
test("smooth ui: labelled bottom nav, safe area, 44px targets, 16px composer", () => {
  for (const label of ["Studio", "Help", "Projects", "Skills", "Settings"])
    assert.ok(html.includes(`<span>${label}</span>`), label);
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
test("smooth ui: desktop sidebar flow + wide main preserved", () => {
  assert.ok(css.includes("#main{margin-left:300px;margin-right:0;max-width:1180px;width:calc(100% - 300px)"));
  assert.ok(css.includes("#sidebar #mobileNav{position:static"));
  assert.ok(html.includes('id="factoryList" data-specialists="scroll-region"'));
});
test("3d ui: depth layer, tilt, hero scene, stepper, reduced-motion kill", () => {
  for (const m of ["3D design layer", "perspective:1100px", "--depth-2", "--depth-3",
    ".simple-hero::before", ".simple-hero::after", "rotateX(64deg)", "orbDrift",
    ".pipeline-stepper", ".pipe-step.current .pipe-node", "backdrop-filter:blur(14px)"])
    assert.ok(css.includes(m), m);
  assert.ok(css.includes(".mission,.skill,.team-node,.factory-btn,.starter-chip{transform:none!important}"),
    "reduced-motion kills tilt");
  assert.ok(!/transition:[^;}]*\b(width|height|top|left|margin|box-shadow)\b/.test(css), "still no layout transitions");
  for (const m of ["initTilt3d", "requestAnimationFrame(apply)", "pointer:fine",
    "prefers-reduced-motion:reduce", "pipeline-stepper", "tilt-card", "--par-x"])
    assert.ok(js.includes(m), m);
  assert.ok(css.length < 40000, `css size budget ${css.length}`);
  assert.ok(js.length < 120000, `js size budget ${js.length}`);
});
