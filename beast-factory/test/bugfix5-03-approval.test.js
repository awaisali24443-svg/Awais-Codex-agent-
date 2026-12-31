// BUGFIX 5-03: premature approval (bugs-4 H4 + approval-flow audit).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (n) => readFileSync(new URL(`../public/app-js/${n}`, import.meta.url), "utf8");
const missions = read("missions.js"), render = read("render.js"),
  projects = read("projects.js"), publish = read("publish.js"), preview = read("preview.js");
function extractFn(src, name) {
  let start = src.indexOf(`function ${name}(`); assert.ok(start >= 0, name);
  let depth = 0, i = src.indexOf(") {", start) + 2;
  for (; i < src.length; i++) { if (src[i] === "{") depth++; else if (src[i] === "}" && --depth === 0) break; }
  return src.slice(start, i + 1);
}
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const approvableStep = new Function(`${extractFn(missions, "approvableStep")}; return approvableStep;`)();
const missionActs = new Function("esc", "agentName", "leaseExpired", "retryWaitMs", "retryCountdown", "approvableStep", "canRecord",
  `${extractFn(missions, "missionActs")}; return missionActs;`)(
  esc, (s) => s, () => false, () => 0, () => "", approvableStep, false);
const step = (over = {}) => ({ n: 2, owner: "deploy", title: "Deploy to production", status: "pending", requiresApproval: true, approved: false, ...over });
const mission = (steps, state = "awaiting_approval") => ({ id: "m1", status: "blocked", requestCount: 0, orchestration: { state, steps } });
const done1 = { n: 1, owner: "code", title: "Build", status: "done" };

test("only the current paused step is approvable, never a future one", () => {
  assert.equal(approvableStep(mission([done1, step()])).n, 2);
  // Future deploy step while step 1 still runs / team not paused:
  assert.equal(approvableStep(mission([{ ...done1, status: "running" }, step()])), null);
  assert.equal(approvableStep(mission([done1, step()], "running")), null);
  assert.equal(approvableStep(mission([done1, step()], "done")), null);
  assert.equal(approvableStep(mission([done1, step({ status: "running" })])), null);
  assert.equal(approvableStep(mission([done1, step({ status: "failed" })])), null);
  assert.equal(approvableStep(mission([done1, step({ approved: true })])), null);
  assert.equal(approvableStep(null), null);
  assert.equal(approvableStep({ orchestration: { state: "awaiting_approval", steps: "x" } }), null);
});
test("strict booleans: approved:'false' still needs approval, requiresApproval:'false'/1 does not", () => {
  assert.equal(approvableStep(mission([done1, step({ approved: "false" })])).n, 2);
  assert.equal(approvableStep(mission([done1, step({ approved: 0 })])).n, 2);
  assert.equal(approvableStep(mission([done1, step({ requiresApproval: "false" })])), null);
  assert.equal(approvableStep(mission([done1, step({ requiresApproval: 1 })])), null);
});
test("missionActs renders exactly one approval box, only when paused on it", () => {
  const html = missionActs(mission([done1, step(), step({ n: 3, title: "Delete data" })]));
  assert.equal((html.match(/data-orch-approve=/g) || []).length, 1);
  assert.match(html, /data-orch-approve="m1:2"/);
  assert.doesNotMatch(missionActs(mission([done1, step()], "running")), /data-orch-approve/);
  assert.doesNotMatch(missions, /filter\(\(st\) => st\.requiresApproval && !st\.approved/);
});
test("click handler re-validates live state and confirms before approving", () => {
  assert.match(render, /approvableStep\(cur\)/);
  assert.match(render, /no longer current — nothing was approved/);
  assert.match(render, /confirm\(`Approve step/);
});
test("project gates: strict decision, stage-gated buttons, confirm, no premature deploy", () => {
  assert.match(projects, /a\.decision === "approved"/);
  assert.match(projects, /deployReady = \["qa", "deploy-approval"\]/);
  assert.match(projects, /specReady = \["spec", "spec-approval"\]/);
  assert.match(projects, /Too early to approve/);
  assert.match(projects, /confirm\(`Approve the \$\{gate\} gate/);
});
test("repo apply/post require fresh preview of exact inputs + confirm", () => {
  assert.match(projects, /repoPreviewSig !== repoSig\(\)/);
  assert.match(projects, /reviewPreviewFor !== repoProjectId/);
  assert.match(projects, /confirm\(`Commit this edit to/);
  assert.match(projects, /confirm\(`Post this review to/);
  // approved:true appears only after those guards
  assert.ok(projects.indexOf("repoPreviewSig !== repoSig()") < projects.indexOf("approved: true"));
});
test("publish/unpublish/delete confirm; published is strict; deploy re-checks artifact", () => {
  assert.match(publish, /p\.published === true/);
  assert.match(publish, /confirm\("Publish this version\?/);
  assert.match(publish, /confirm\("Unpublish\?/);
  assert.match(publish, /confirm\("Delete this record permanently\?"\)/);
  assert.match(publish, /confirm\("Publish this file\?/);
  assert.match(preview, /previewArtifact\?\.id !== id/);
});
