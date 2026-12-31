// Fix-agent F (F7/F8 UX + docs) regressions, 2026-12-31.
// F7 root causes: (1) .voice-row{display:flex} beat the UA [hidden] rule,
// so Confirm/Cancel showed with no voice command pending; (2) BUTTON/
// SUMMARY focus deferred every poll + the waiting note was asserted
// without fetching, so the footer warning stuck on a healthy connection;
// (3) the mobile .toast offset sat BEFORE the base .toast rule (equal
// specificity, later wins) so the toast covered the bottom nav, and the
// centred Latest pill sat on card text. F8: bare "Empty" columns and
// 380m-old tasks with no stale warning. Behavior tests extract the real
// shipped functions; CSS/DOM wiring is source-asserted (no browser here).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readAppJs } from "./app-js-source.js";

const js = readAppJs();
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

function extractFn(name) {
  const start = js.search(new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`));
  assert.ok(start >= 0, `function ${name} found`);
  let i = js.indexOf("(", start), parens = 0;
  for (; i < js.length; i++) {
    if (js[i] === "(") parens++;
    else if (js[i] === ")" && --parens === 0) { i++; break; }
  }
  i = js.indexOf("{", i);
  let depth = 0, mode = "code";
  const tplStack = [];
  for (; i < js.length; i++) {
    const c = js[i], n = js[i + 1];
    if (mode === "line") { if (c === "\n") mode = "code"; continue; }
    if (mode === "block") { if (c === "*" && n === "/") { mode = "code"; i++; } continue; }
    if (mode === "sq" || mode === "dq") {
      if (c === "\\") i++;
      else if (c === (mode === "sq" ? "'" : '"')) mode = "code";
      continue;
    }
    if (mode === "tpl") {
      if (c === "\\") i++;
      else if (c === "`") mode = "code";
      else if (c === "$" && n === "{") { depth++; tplStack.push(depth); mode = "code"; i++; }
      continue;
    }
    if (c === "/" && n === "/") { mode = "line"; i++; continue; }
    if (c === "/" && n === "*") { mode = "block"; i++; continue; }
    if (c === "'") { mode = "sq"; continue; }
    if (c === '"') { mode = "dq"; continue; }
    if (c === "`") { mode = "tpl"; continue; }
    if (c === "{") { depth++; continue; }
    if (c === "}") {
      if (tplStack.length && depth === tplStack[tplStack.length - 1]) {
        tplStack.pop(); depth--; mode = "tpl"; continue;
      }
      if (--depth === 0) return js.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced ${name}`);
}
const escLine = js.split("\n").find((l) => l.startsWith("function esc("));
assert.ok(escLine, "esc found");
const leaseLine = js.split("\n").find((l) => l.startsWith("const leaseExpired"));
assert.ok(leaseLine, "leaseExpired found");
// leaseExpired spans 3 lines in missions.js; take until the closing ");"
const leaseSrc = js.slice(js.indexOf("const leaseExpired"));
const leaseFn = leaseSrc.slice(0, leaseSrc.indexOf(";\n") + 1);

// ---- F7: voice Confirm/Cancel only while a command is pending ----------
test("F7 voice: [hidden] beats .voice-row display, row starts hidden", () => {
  assert.match(css, /\[hidden\]\{display:none!important\}/,
    "author [hidden] rule must override .voice-row{display:flex}");
  assert.match(html, /id="voiceConfirmRow" hidden/,
    "confirm row starts hidden in markup");
  // Shown only for a non-empty final transcript; cleared on init/cancel.
  assert.match(js, /isFinal && text\.trim\(\) && !fired/);
  assert.match(js, /pendingVoiceCommand = text\.trim\(\); \$\("#voiceConfirmRow"\)\.hidden = false/);
  assert.match(js, /clearVoiceConfirm\(\); \/\/ Confirm\/Cancel exist only while a command is pending/);
});

// ---- F7: footer refresh warning clears when connection is healthy ------
test("F7 footer: button focus never defers; note only on real fresh data", () => {
  assert.doesNotMatch(js, /"BUTTON", "SUMMARY"/,
    "tap focus on a button must not freeze the board/warning");
  assert.match(js, /\["INPUT", "TEXTAREA", "SELECT"\]\.includes\(ae\.tagName\) \|\| ae\.isContentEditable/);
  assert.match(js, /setRenderDeferredForFocus\(Boolean\(editing\)\)/);
  const poll = read("public/app-js/poll.js");
  assert.doesNotMatch(poll, /setStaleNote\(/,
    "poll must not assert 'new data waiting' without fetching");
  assert.match(poll, /addEventListener\("focusout"/,
    "leaving the edited card refreshes promptly, warning clears");
  const load = read("public/app-js/load.js");
  assert.match(load, /__notModified[\s\S]{0,400}renderDeferredForFocus \? "New updates are ready[\s\S]{0,200}: ""\)/,
    "healthy 304 clears the warning unless a render is really deferred");
});

// ---- F7: toast/pill never cover bottom nav or card text -----------------
test("F7 toast/pill: mobile offset wins cascade, pill off the text column", () => {
  const baseToast = css.indexOf(".toast{position:fixed");
  const mobileToast = css.lastIndexOf(".toast{bottom:calc(84px + env(safe-area-inset-bottom))}");
  assert.ok(baseToast >= 0 && mobileToast > baseToast,
    "mobile toast offset must come AFTER base .toast or it loses the cascade and covers the nav");
  assert.match(css, /@media \(max-width:859px\)\{\s*\.toast\{bottom:calc\(84px/,
    "toast sits above the 64px+safe-area mobile bottom nav");
  const pill = css.match(/\.latest-pill\{[^}]*\}/)[0];
  assert.doesNotMatch(pill, /left:50%/, "centred pill covered card text");
  assert.match(pill, /right:16px/);
  assert.match(css, /\.latest-pill\{right:14px;bottom:calc\(84px \+ env\(safe-area-inset-bottom\)\)\}/,
    "mobile pill also clears the bottom nav");
  assert.match(css, /body\.toast-open \.latest-pill\{opacity:0/,
    "pill yields while a toast is open instead of stacking under it");
  assert.match(js, /classList\.add\("toast-open"\)/);
  assert.match(js, /classList\.remove\("toast-open"\)/);
});

// ---- F8: stale tasks warn with age ---------------------------------------
const { missionStaleLine, formatAge } = new Function(
  `${escLine}\n${leaseFn}\nconst STALE_AFTER_MS = 60 * 60000;\n${extractFn("formatAge")}\n${extractFn("missionStaleLine")}\nreturn { missionStaleLine, formatAge };`)();

test("F8 stale: 380m-old task warns with age and next action", () => {
  const now = Date.now();
  const old = { status: "running", createdAt: new Date(now - 380 * 60000).toISOString(),
    lease: { heartbeatAt: now, expiresAt: now + 60000 } };
  const line = missionStaleLine(old, now);
  assert.match(line, /Stale — 6h 20m old \(over the 1h stale threshold\)/);
  assert.match(line, /timeline progress/);
  assert.equal(formatAge(380 * 60000), "6h 20m");
  assert.equal(formatAge(45 * 60000), "45m");
});

test("F8 stale: lease-expired warns at any age, with heartbeat silence", () => {
  const now = Date.now();
  const dead = { status: "running", createdAt: new Date(now - 10 * 60000).toISOString(),
    lease: { heartbeatAt: now - 5 * 60000, claimedAt: now - 10 * 60000, expiresAt: now - 60000 } };
  const line = missionStaleLine(dead, now);
  assert.match(line, /Stale — lease expired, task is 10m old, no runner heartbeat for 5m/);
  assert.match(line, /Reclaim &amp; resume/);
});

test("F8 stale: fresh and done tasks show no warning; verify/queued explain", () => {
  const now = Date.now();
  assert.equal(missionStaleLine({ status: "running",
    createdAt: new Date(now - 5 * 60000).toISOString(),
    lease: { heartbeatAt: now, expiresAt: now + 60000 } }, now), "");
  assert.equal(missionStaleLine({ status: "done",
    createdAt: new Date(now - 5000 * 60000).toISOString() }, now), "");
  assert.match(missionStaleLine({ status: "verify",
    createdAt: new Date(now - 180 * 60000).toISOString() }, now),
    /waiting on you: Verify &amp; close/);
  assert.match(missionStaleLine({ status: "queued",
    createdAt: new Date(now - 180 * 60000).toISOString() }, now), /has not started: tap Run/);
  assert.equal(missionStaleLine({ status: "queued" }, now), "",
    "no timestamps = no invented age");
});

// ---- F8: empty columns explain why + next action -------------------------
const { columnEmptyHtml } = new Function(
  `${escLine}\n${extractFn("columnEmptyHtml")}\nreturn { columnEmptyHtml };`)();

test("F8 empty: Done explains Verify gate, counts waiting results", () => {
  assert.match(columnEmptyHtml("done", { verify: 6 }),
    /Nothing closed yet — 6 finished results are waiting in Verify/);
  assert.match(columnEmptyHtml("done", { verify: 0 }),
    /Finished work lands in Verify first/);
  assert.doesNotMatch(columnEmptyHtml("done", { verify: 1 }), />Empty</);
});

test("F8 empty: other columns + search filter explain themselves", () => {
  assert.match(columnEmptyHtml("verify", { running: 2 }), /still in Working\/Queued/);
  assert.match(columnEmptyHtml("running", { queued: 0 }), /tap Send/);
  assert.match(columnEmptyHtml("queued", {}), /Queue is empty/);
  assert.match(columnEmptyHtml("done", { verify: 3 }, true), /matches your search/);
  const render = read("public/app-js/render.js");
  assert.doesNotMatch(render, />Empty</, "bare Empty is gone from the board");
  assert.match(render, /columnEmptyHtml\(s, boardCounts\(\), bfActive\)/);
  assert.match(render, /\$\{missionStaleLine\(m\)\}/, "stale line renders on the card");
});

// ---- Docs: no false layout/host/login/test-count claims ------------------
test("docs: current layout/host/login stated, dead claims removed", () => {
  const readme = read("README.md");
  assert.doesNotMatch(readme, /179 tests/);
  assert.doesNotMatch(readme, /`\/app\.js`/);
  assert.doesNotMatch(readme, /Zero dependencies/);
  assert.match(readme, /Railway/);
  assert.match(readme, /public\/app-js\/main\.js/);
  assert.match(readme, /BEAST_ACCESS_KEY/);
  const modules = read("MODULES-A-TO-Z.md");
  assert.match(modules, /Current layout \(2026-12-31 correction/);
  assert.match(modules, /public\/app-js\/main\.js/);
  const strategy = read("STRATEGY-A-TO-Z.md");
  assert.match(strategy, /Correction \(2026-12-31\)/);
  assert.match(strategy, /Railway/);
  const env = read(".env.example");
  assert.match(env, /Railway/);
});
