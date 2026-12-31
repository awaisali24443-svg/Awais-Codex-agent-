// Evidence truncation / stale-artifact regressions (bugfix4-11).
// Run: node --test modules/evidence/context.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildUpstreamArtifacts, formatUpstreamContext, buildGateState, formatPlanBlock } from "./context.js";
import { registerArtifact, registerEvidenceArtifacts, publicArtifact, ARTIFACT_CONTENT_CAP } from "./artifacts.js";
import { normalizeEvidence } from "./validate.js";

function fakeStore() {
  let seq = 0;
  const data = { missions: [], artifacts: [], approvals: [], projects: [], clients: [] };
  return {
    data,
    all: (c, fn) => (data[c] || []).filter(fn || (() => true)),
    get: (c, id) => (data[c] || []).find((x) => x.id === id) || null,
    insert: (c, rec) => { const r = { id: `${c}-${++seq}`, createdAt: new Date(1700000000000 + seq * 1000).toISOString(), ...rec };
      data[c].push(r); return r; },
    update: (c, id, patch) => { const r = data[c].find((x) => x.id === id); Object.assign(r, patch); return r; },
  };
}
const done = (store, over) => store.insert("missions", {
  projectId: "p1", factory: "code", title: "Build: Core", status: "done",
  statusAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z",
  evidence: { status: "done", summary: "built", artifacts: [], evidence: ["ok"], risks: [] }, ...over });
const qaMission = { id: "qa-1", projectId: "p1", factory: "qa", title: "QA" };

test("stale singleton rerun excluded; latest done per stage is current", () => {
  const store = fakeStore();
  const old = done(store, { factory: "architect", title: "Spec", statusAt: "2026-01-01T00:00:00.000Z",
    evidence: { status: "done", summary: "OLD SPEC", artifacts: [], evidence: [], risks: [] } });
  const cur = done(store, { factory: "architect", title: "Spec v2", statusAt: "2026-01-02T00:00:00.000Z",
    evidence: { status: "done", summary: "CURRENT SPEC", artifacts: [], evidence: [], risks: [] } });
  registerArtifact(store, { name: "spec.md", content: "OLD BODY", missionId: old.id, projectId: "p1" });
  registerArtifact(store, { name: "spec.md", content: "CURRENT BODY", missionId: cur.id, projectId: "p1" });
  const up = buildUpstreamArtifacts(store, qaMission);
  assert.equal(up.length, 1);
  assert.equal(up[0].missionId, cur.id);
  assert.equal(up[0].staleMissions.length, 1);
  const text = formatUpstreamContext(up);
  assert.match(text, /CURRENT BODY/);
  assert.doesNotMatch(text, /OLD BODY|OLD SPEC/);
  assert.match(text, /Excluded as stale/);
});

test("code keeps distinct features, drops older rerun of same feature; archived/non-done excluded", () => {
  const store = fakeStore();
  done(store, { title: "Build: Billing", statusAt: "2026-01-01T00:00:00.000Z" });
  const billing2 = done(store, { title: "Build: Billing", statusAt: "2026-01-03T00:00:00.000Z" });
  const reports = done(store, { title: "Build: Reports", statusAt: "2026-01-02T00:00:00.000Z" });
  done(store, { factory: "architect", title: "Spec", archivedAt: "2026-01-04T00:00:00.000Z" });
  done(store, { factory: "architect", title: "Spec partial",
    evidence: { status: "partial", summary: "half", artifacts: [], evidence: [], risks: [] } });
  const up = buildUpstreamArtifacts(store, qaMission);
  assert.deepEqual(up.map((e) => e.missionId).sort(), [billing2.id, reports.id].sort());
});

test("latest artifact version only; summary-only current version never falls back to stale body", () => {
  const store = fakeStore();
  const code = done(store, {});
  registerArtifact(store, { name: "index.html", content: "<html>STALE V1</html>", missionId: code.id, projectId: "p1" });
  registerArtifact(store, { name: "index.html", content: "", summary: "only a summary", missionId: code.id, projectId: "p1" });
  const up = buildUpstreamArtifacts(store, qaMission);
  assert.equal(up[0].bodies.length, 0);
  assert.equal(up[0].complete, false);
  assert.equal(up[0].omittedArtifacts.length, 1);
  assert.match(up[0].omittedArtifacts[0].reason, /summary-only/);
  const text = formatUpstreamContext(up);
  assert.doesNotMatch(text, /STALE V1/);
  assert.match(text, /INCOMPLETE/);
});

test("artifactRefs define current set; unreferenced registry leftovers are stale", () => {
  const store = fakeStore();
  const code = done(store, {});
  const stale = registerArtifact(store, { name: "old.html", content: "<html>LEFTOVER</html>", missionId: code.id, projectId: "p1" });
  const cur = registerArtifact(store, { name: "index.html", content: "<html>CURRENT</html>", missionId: code.id, projectId: "p1" });
  code.evidence.artifactRefs = [{ id: cur.id, name: cur.name }, { id: "missing-1", name: "gone.txt" }];
  const up = buildUpstreamArtifacts(store, qaMission);
  assert.deepEqual(up[0].bodies.map((b) => b.name), ["index.html"]);
  assert.equal(up[0].staleArtifacts[0].artifactId, stale.id);
  assert.equal(up[0].omittedArtifacts[0].name, "gone.txt");
  assert.equal(up[0].complete, false, "missing referenced body is incomplete, never complete");
  assert.doesNotMatch(formatUpstreamContext(up), /LEFTOVER/);
});

test("fair-share budget: no first-come starvation, truncation explicit with counts", () => {
  const store = fakeStore();
  const code = done(store, {});
  registerArtifact(store, { name: "a.txt", content: "A".repeat(8000), missionId: code.id, projectId: "p1" });
  registerArtifact(store, { name: "b.txt", content: "B".repeat(8000), missionId: code.id, projectId: "p1" });
  const up = buildUpstreamArtifacts(store, qaMission);
  assert.deepEqual(up[0].bodies.map((b) => b.shownChars), [4000, 4000]);
  assert.ok(up[0].bodies.every((b) => b.truncated && !b.complete && b.omittedChars === 4000));
  assert.equal(up.complete, false); assert.equal(up.truncated, true);
  const text = formatUpstreamContext(up);
  assert.match(text, /INCOMPLETE UPSTREAM CONTEXT/);
  assert.match(text, /TRUNCATED: showing 4000 of 8000 characters, 4000 omitted/);
  assert.match(text, /END OF SHOWN PREFIX/);
  assert.doesNotMatch(text, /Bodies below are complete/);
});

test("small body frees budget for large body; zero budget omits explicitly", () => {
  const store = fakeStore();
  const code = done(store, {});
  registerArtifact(store, { name: "a.txt", content: "A".repeat(100), missionId: code.id, projectId: "p1" });
  registerArtifact(store, { name: "b.txt", content: "B".repeat(20000), missionId: code.id, projectId: "p1" });
  const up = buildUpstreamArtifacts(store, qaMission);
  const [a, b] = up[0].bodies;
  assert.equal(a.complete, true); assert.equal(b.shownChars, 7900); assert.equal(b.truncated, true);
  const none = buildUpstreamArtifacts(store, qaMission, { bodyBudget: 0 });
  assert.ok(none[0].bodies.every((x) => x.shownChars === 0 && x.truncated && x.content === ""));
  assert.match(formatUpstreamContext(none), /omitted entirely/);
  assert.equal(none.omittedCount, 2);
});

test("stored-truncated artifact stays truncated even when its prefix fits the budget", () => {
  const store = fakeStore();
  const code = done(store, {});
  const big = registerArtifact(store, { name: "big.txt", content: "x".repeat(ARTIFACT_CONTENT_CAP + 500),
    missionId: code.id, projectId: "p1" });
  assert.equal(big.truncated, true);
  // Simulate a small stored prefix of a much larger original.
  store.update("artifacts", big.id, { content: "prefix only", originalChars: 99999 });
  const up = buildUpstreamArtifacts(store, qaMission);
  const body = up[0].bodies[0];
  assert.equal(body.truncated, true); assert.equal(body.complete, false);
  assert.equal(body.originalChars, 99999); assert.equal(body.storedTruncated, true);
  assert.match(formatUpstreamContext(up), /already truncated at registration/);
  const pub = publicArtifact(store.get("artifacts", big.id));
  assert.equal(pub.complete, false); assert.equal(pub.truncated, true);
  assert.match(pub.truncateWarning, /incomplete/);
});

test("complete upstream is labelled complete", () => {
  const store = fakeStore();
  const code = done(store, {});
  registerArtifact(store, { name: "index.html", content: "<html>ok</html>", missionId: code.id, projectId: "p1" });
  const up = buildUpstreamArtifacts(store, qaMission);
  assert.equal(up.complete, true); assert.equal(up[0].complete, true);
  assert.match(formatUpstreamContext(up), /Bodies below are complete/);
  assert.match(formatUpstreamContext(up), /index\.html — complete/);
});

test("gate state: later rejection supersedes historical approval", () => {
  const store = fakeStore();
  store.insert("projects", { id: "p1", stage: "spec" });
  store.insert("approvals", { projectId: "p1", gate: "spec", decision: "approved", createdAt: "2026-01-01T00:00:00.000Z" });
  store.insert("approvals", { projectId: "p1", gate: "spec", decision: "rejected", createdAt: "2026-01-02T00:00:00.000Z" });
  const gs = buildGateState(store, qaMission, {});
  assert.equal(gs.specApproved, false); assert.equal(gs.specDecision, "rejected");
});

test("plan clipping is explicit, including omitted steps", () => {
  const text = formatPlanBlock({ summary: "s".repeat(3000),
    steps: Array.from({ length: 15 }, (_, i) => ({ n: i + 1, owner: "code", title: "t", detail: "d".repeat(2000), check: "c" })),
    checks: ["x".repeat(900)], risks: [] });
  assert.match(text, /TRUNCATED plan summary: showing 2000 of 3000/);
  assert.match(text, /TRUNCATED plan steps: showing 12 of 15 steps — 3 omitted/);
  assert.match(text, /TRUNCATED step detail/);
});

test("registerArtifact: name/summary truncation flagged; oversize prefix never dedupes as exact", () => {
  const store = fakeStore();
  const a = registerArtifact(store, { name: "n".repeat(250) + ".txt", content: "body",
    summary: "s".repeat(2500), missionId: "m1" });
  assert.equal(a.nameTruncated, true); assert.equal(a.summaryTruncated, true);
  assert.equal(a.originalSummaryChars, 2500);
  const big1 = registerArtifact(store, { name: "big.txt", content: "x".repeat(ARTIFACT_CONTENT_CAP) + "TAIL-ONE", missionId: "m1" });
  const big2 = registerArtifact(store, { name: "big.txt", content: "x".repeat(ARTIFACT_CONTENT_CAP) + "TAIL-TWO-DIFFERENT", missionId: "m1" });
  assert.notEqual(big2.id, big1.id, "different oversize body must not return the stale truncated parent");
  assert.equal(big2.truncated, true); assert.equal(big2.complete, false);
  const exact = registerArtifact(store, { name: "a.txt", content: "same", summary: "first", missionId: "m1" });
  const again = registerArtifact(store, { name: "a.txt", content: "same", summary: "updated", missionId: "m1" });
  assert.equal(again.id, exact.id); assert.equal(again.summary, "updated");
});

test("evidence artifact overflow and normalize clipping are explicit", () => {
  const store = fakeStore();
  const mission = { id: "m1", projectId: "p1", factory: "code" };
  const evidence = { status: "done", summary: "s",
    artifacts: Array.from({ length: 23 }, (_, i) => ({ name: `f${i}.txt`, content: `body ${i}`, summary: "" })) };
  registerEvidenceArtifacts(store, mission, evidence);
  assert.equal(evidence.artifactsTruncated.omitted, 3);
  assert.deepEqual(evidence.artifactsTruncated.omittedNames, ["f20.txt", "f21.txt", "f22.txt"]);
  assert.match(evidence.integrityWarnings.join(" "), /NOT the complete artifact set/);

  const ev = normalizeEvidence({ status: "done", summary: "s".repeat(9000), artifacts: [],
    evidence: ["e".repeat(1500)], risks: ["r".repeat(900)], next: "n".repeat(1500), skills_applied: [] }, []);
  assert.ok(ev.truncatedFields.includes("summary"));
  assert.ok(ev.truncatedFields.includes("evidence"));
  assert.ok(ev.truncatedFields.includes("risks"));
  assert.match(ev.normalized.join(" "), /not complete/);
});
