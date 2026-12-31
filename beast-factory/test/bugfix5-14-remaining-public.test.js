// bugfix5-14: remaining public bugs — boot error boundary, auto-resume
// terminal-child loop, repo-edit cross-project arming, composer
// draft/dedupe/reconciliation, modal/palette/tab a11y, dark contrast.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { autoResumePriority } from "../public/app-js/resume-policy.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const main = read("public/app-js/main.js");
const composer = read("public/app-js/composer.js");
const projects = read("public/app-js/projects.js");
const chrome = read("public/app-js/chrome.js");
const css = read("public/styles.css");

// ---- auto-resume: terminal children never loop ----
const NOW = 2_000_000;
function rootWithChild(childStatus, childExtra = {}, orchExtra = {}) {
  const child = { id: "c1", status: childStatus, ...childExtra };
  const root = { id: "r1", status: "running", orchestration: {
    state: "running", steps: [{ n: 1, status: "running", childMissionId: "c1" }],
    ...orchExtra } };
  return autoResumePriority(root, [root, child], { now: NOW, lastResumeAt: 0 });
}
test("auto-resume: blocked/failed child is stable, not a claim-wait loop", () => {
  assert.equal(rootWithChild("blocked"), null);
  assert.equal(rootWithChild("failed"), null);
});
test("auto-resume: queued/done/verify children still advance the root", () => {
  assert.equal(rootWithChild("queued"), 2);
  assert.equal(rootWithChild("done"), 3);
  assert.equal(rootWithChild("verify"), 3);
});
test("auto-resume: recovery-eligible terminal child resumes only when due", () => {
  assert.equal(rootWithChild("blocked", { recoveryEligible: true }), 2);
  assert.equal(rootWithChild("blocked", { recoveryEligible: true,
    nextRetryAt: new Date(NOW + 60000).toISOString() }), null);
});
test("auto-resume: future nextResumeAt is never jumped by childDone/lease", () => {
  const future = { nextResumeAt: new Date(NOW + 60000).toISOString() };
  assert.equal(rootWithChild("done", {}, future), null);
  assert.equal(rootWithChild("verify", {}, future), null);
});

// ---- boot error boundary ----
test("boot: dynamic per-module import with error card + retry + watchdog", () => {
  assert.match(main, /await import\(path\)/);
  assert.match(main, /showBootError/);
  assert.match(main, /location\.reload\(\)/);
  assert.match(main, /watchdog/);
  assert.doesNotMatch(main, /^import "\.\//m, "no static side-effect imports left to kill boot");
});

// ---- composer ----
test("composer: malformed submission rows are dropped per-row, not all", () => {
  assert.match(composer, /\.filter\(\(r\) => r && typeof r === "object" && r\.id/);
});
test("composer: error cards are not silently discarded by a slice cap", () => {
  assert.doesNotMatch(composer, /localSubmissions\.slice\(-10\)/);
  assert.match(composer, /state === "error"\)\.slice\(-50\)/);
});
test("composer: Send unlocks after server confirms; planning/run in background", () => {
  assert.match(composer, /void \(async \(\) => \{/);
  assert.doesNotMatch(composer, /if \(btn\?\.dataset\.busy\) return;/,
    "busy early-return stuck queued pending cards");
});
test("composer: reconciliation matches id/idempotency only, surfaces auth", () => {
  assert.doesNotMatch(composer, /m\.objective === objective && Date\.now\(\) - Date\.parse\(m\.createdAt/,
    "same-objective match claimed older identical tasks as this send");
  assert.match(composer, /m\.idempotencyKey === row\.id/);
  assert.match(composer, /session expired/);
});
test("composer: storage failure does not wipe the textarea", () => {
  assert.doesNotMatch(composer, /catch \{ el\.value = ""; \}/);
});

// ---- repo panel cross-project safety ----
test("repo: preview/review capture project id and drop stale resolutions", () => {
  assert.match(projects, /const pid = repoProjectId, sig = repoSig\(\);/);
  assert.match(projects, /if \(repoProjectId !== pid\) return;/);
  assert.doesNotMatch(projects, /reviewPreviewFor = repoProjectId;/,
    "post-await read armed Post for the switched-to project");
});
test("repo: close clears edit text; open clears + confirm names the repo", () => {
  assert.match(projects, /for \(const id of \["#repoPath", "#repoFind", "#repoReplace"\]\) \{ const el = \$\(id\); if \(el\) el\.value = ""; \}/);
  assert.match(projects, /confirm\(`Commit this edit to/);
  assert.match(projects, /repoPreviewSig !== repoSig\(\)/);
});
test("projects: cleared change-request draft does not resurrect", () => {
  assert.match(projects, /else delete crDrafts\[pid\];/);
});

// ---- modal / palette / tab a11y ----
test("chrome: generic modal focus trap + focus restore", () => {
  assert.match(chrome, /visibleModal/);
  assert.match(chrome, /e\.key !== "Tab"/);
  assert.match(chrome, /modalReturnFocus/);
});
test("chrome: palette close/reopen race, combobox pattern, focus restore", () => {
  assert.match(chrome, /clearTimeout\(paletteCloseTimer\)/);
  assert.match(chrome, /aria-activedescendant/);
  assert.match(chrome, /paletteReturnFocus/);
  assert.match(chrome, /if \(!state\) return; \/\/ no command palette over the login screen/);
});
test("chrome: tab pattern wiring + arrow/Home/End keys + roving tabindex", () => {
  assert.match(chrome, /role", "tabpanel"/);
  assert.match(chrome, /aria-controls/);
  assert.match(chrome, /ArrowRight/);
  assert.match(chrome, /b\.tabIndex = b\.getAttribute\("aria-selected"\) === "true" \? 0 : -1/);
});
test("chrome: starter chip confirms before overwriting a draft", () => {
  assert.match(chrome, /Replace your current draft/);
});

// ---- CSS contrast + a11y ----
function lum(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
test("css: dark error toast / done dot text contrast >= 4.5:1", () => {
  // Dark fills are pale (--danger #FF9D94, --success #5FD39A): text on
  // them must be ink, not white (white was ~2:1).
  assert.match(css, /:root\[data-theme="dark"\] \.toast\.err-toast,[\s\S]*?color:#0A0F1A/);
  assert.ok(ratio("#0A0F1A", "#FF9D94") >= 4.5, ratio("#0A0F1A", "#FF9D94"));
  assert.ok(ratio("#0A0F1A", "#5FD39A") >= 4.5, ratio("#0A0F1A", "#5FD39A"));
  assert.ok(ratio("#FFFFFF", "#B42318") >= 4.5, "light error toast");
});
test("css: focus visible on composer/palette, forced-colors, safe-area", () => {
  assert.match(css, /#missionForm textarea:focus-visible/);
  assert.match(css, /forced-colors:active/);
  assert.match(css, /env\(safe-area-inset-top\)/);
  assert.match(css, /scroll-margin-top/);
});
