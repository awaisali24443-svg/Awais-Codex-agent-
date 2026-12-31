// Supervisor lease/archiving/backoff policy tests.
// Run: node --test modules/supervisor/test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { archiveStaleRoots, selectSupervisorCandidate, backoffDue, BACKOFF_CAP_MS } from "./backend.js";

const NOW = 1_800_000_000_000;
const iso = (t) => new Date(t).toISOString();
const liveLease = (now = NOW) => ({ owner: "w", token: "t", claimedAt: now - 1000, heartbeatAt: now - 1000, expiresAt: now + 600000 });
const deadLease = (now = NOW) => ({ owner: "w", token: "t", claimedAt: now - 3600000, heartbeatAt: now - 3600000, expiresAt: now - 1000 });

function fakeStore(missions) {
  return {
    missions,
    all: () => missions,
    update: (_c, id, patch) => Object.assign(missions.find((m) => m.id === id), patch),
    log: () => {},
  };
}
// Old root (idle 1h, lease dead) + newer fresh root so the old root is
// not protected as the newest active root.
function oldRootSetup(rootPatch = {}, children = []) {
  const old = { id: "old", status: "running", createdAt: iso(NOW - 3600000),
    updatedAt: iso(NOW - 3600000), statusAt: iso(NOW - 3600000), lease: deadLease(), ...rootPatch };
  const fresh = { id: "fresh", status: "queued", createdAt: iso(NOW - 60000), updatedAt: iso(NOW - 60000) };
  return { store: fakeStore([old, fresh, ...children]), old, fresh };
}
const child = (patch = {}) => ({ id: "child", parentMissionId: "old", rootMissionId: "old",
  status: "done", createdAt: iso(NOW - 3500000), updatedAt: iso(NOW - 3500000), ...patch });

test("archive: live root lease is never archived, even with terminal children", () => {
  const { store, old } = oldRootSetup({ lease: liveLease() }, [child()]);
  assert.deepEqual(archiveStaleRoots(store, { now: NOW }), []);
  assert.equal(old.status, "running");
  assert.deepEqual(archiveStaleRoots(store, { now: NOW, beforeSubmit: true }), []);
  assert.equal(old.status, "running");
});

test("archive: dead root with terminal children still archives (control)", () => {
  const { store, old } = oldRootSetup({}, [child()]);
  assert.deepEqual(archiveStaleRoots(store, { now: NOW }), ["old"]);
  assert.equal(old.status, "superseded");
});

test("archive: child awaiting approval / verify / future retry protects root", () => {
  for (const c of [
    child({ status: "verify" }),
    child({ status: "blocked", orchestration: { state: "awaiting_approval", steps: [] } }),
    child({ status: "blocked", orchestration: { state: "running",
      steps: [{ n: 1, status: "pending", requiresApproval: true, approved: false }] } }),
    child({ status: "blocked", nextRetryAt: iso(NOW + 3600000) }),
    child({ status: "queued", nextRetryAt: iso(NOW + 3600000) }),
  ]) {
    const { store, old } = oldRootSetup({}, [c]);
    assert.deepEqual(archiveStaleRoots(store, { now: NOW }), [], JSON.stringify(c));
    assert.equal(old.status, "running");
    assert.notEqual(c.status, "superseded");
  }
  // Past retry is no longer a wait: archiving proceeds.
  const { store } = oldRootSetup({}, [child({ status: "failed", nextRetryAt: iso(NOW - 1000) })]);
  assert.deepEqual(archiveStaleRoots(store, { now: NOW }), ["old"]);
});

test("archive: grandchild live lease (parent chain only) protects root", () => {
  const mid = child({ id: "mid", status: "done" });
  const grand = { id: "grand", parentMissionId: "mid", status: "running",
    createdAt: iso(NOW - 3400000), updatedAt: iso(NOW - 3400000), lease: liveLease() };
  const { store, old } = oldRootSetup({}, [mid, grand]);
  assert.deepEqual(archiveStaleRoots(store, { now: NOW }), []);
  assert.equal(old.status, "running");
  assert.equal(grand.status, "running");
});

const backoffRoot = (patch = {}) => ({ id: "root", status: "running",
  createdAt: iso(NOW - 3600000), updatedAt: iso(NOW), lease: { ...deadLease(), heartbeatAt: NOW },
  plan: { steps: [{}, {}, {}] },
  orchestration: { state: "running", nextResumeAt: iso(NOW + 3600000),
    steps: [{ n: 1, status: "done" }, { n: 2, status: "pending" }] }, ...patch });
const stuckChild = { id: "kid", parentMissionId: "root", rootMissionId: "root", status: "running",
  createdAt: iso(NOW - 3500000), lease: deadLease() };

test("backoff: fresh 60m backoff is honoured until the 3m cap elapses from its stamp", () => {
  const root = backoffRoot();
  assert.equal(selectSupervisorCandidate([root, stuckChild], { now: NOW }), null);
  assert.equal(selectSupervisorCandidate([root, stuckChild], { now: NOW + BACKOFF_CAP_MS - 1000 }), null);
  const cand = selectSupervisorCandidate([root, stuckChild], { now: NOW + BACKOFF_CAP_MS + 1000 });
  assert.equal(cand?.mission.id, "root");
});

test("backoff: far stamp with no start anchor is honoured in full", () => {
  const root = backoffRoot({ updatedAt: undefined, lease: { owner: "w", expiresAt: NOW - 1000 } });
  assert.equal(backoffDue(root, NOW, { stuck: true }), false);
  assert.equal(selectSupervisorCandidate([root, stuckChild], { now: NOW }), null);
});

test("backoff: remaining wait within cap is honoured even if stamp is old", () => {
  const root = backoffRoot({ updatedAt: iso(NOW - 300000),
    lease: { owner: "old", heartbeatAt: NOW - 300000, expiresAt: NOW - 1000 },
    orchestration: { state: "running", nextResumeAt: iso(NOW + 60000),
      steps: [{ n: 1, status: "running" }] } });
  const kid = { ...stuckChild, antigravity: { interactionId: "i", lastPolledAt: iso(NOW - 180000) } };
  assert.equal(selectSupervisorCandidate([root, kid], { now: NOW }), null);
});

test("backoff: child waiting on future retry does not trigger cap bypass", () => {
  const root = backoffRoot({ updatedAt: iso(NOW - 3600000),
    lease: { ...deadLease(), heartbeatAt: NOW - 3600000 } });
  const waiting = { ...stuckChild, status: "blocked", nextRetryAt: iso(NOW + 3600000) };
  assert.equal(selectSupervisorCandidate([root, waiting], { now: NOW }), null);
});

const gateRoot = (patch = {}) => ({ id: "gate", status: "running",
  createdAt: iso(NOW - 3600000), updatedAt: iso(NOW - 3600000), lease: deadLease(),
  orchestration: { state: "running", nextResumeAt: iso(NOW - 1000),
    steps: [{ n: 1, status: "done" }, { n: 7, status: "pending", gateRepair: "executable" }] }, ...patch });

test("gate repair: due gate root selected first (control)", () => {
  const cand = selectSupervisorCandidate([gateRoot()], { now: NOW });
  assert.equal(cand?.reason, "gate_repair");
});

test("gate repair: live root lease, terminal root, approval wait, running repair child not reselected", () => {
  assert.equal(selectSupervisorCandidate([gateRoot({ lease: liveLease() })], { now: NOW }), null);
  assert.equal(selectSupervisorCandidate([gateRoot({ status: "done" })], { now: NOW }), null);
  assert.equal(selectSupervisorCandidate([gateRoot({ status: "failed" })], { now: NOW }), null);
  const awaiting = gateRoot({ orchestration: { state: "awaiting_approval", nextResumeAt: iso(NOW - 1000),
    steps: [{ n: 7, status: "pending", gateRepair: "executable" },
      { n: 8, status: "pending", requiresApproval: true, approved: false }] } });
  assert.equal(selectSupervisorCandidate([awaiting], { now: NOW }), null);
  const repairing = gateRoot({ orchestration: { state: "running", nextResumeAt: iso(NOW - 1000),
    steps: [{ n: 7, status: "running", gateRepair: "executable", childMissionId: "kid" }] } });
  const kid = { id: "kid", parentMissionId: "gate", rootMissionId: "gate", status: "running",
    createdAt: iso(NOW - 60000), lease: liveLease() };
  assert.equal(selectSupervisorCandidate([repairing, kid], { now: NOW }), null);
});

test("gate repair: fresh far backoff honoured until cap elapses", () => {
  const root = gateRoot({ updatedAt: iso(NOW), lease: { ...deadLease(), heartbeatAt: NOW },
    orchestration: { state: "running", nextResumeAt: iso(NOW + 3600000),
      steps: [{ n: 7, status: "pending", gateRepair: "executable" }] } });
  assert.equal(selectSupervisorCandidate([root], { now: NOW }), null);
  assert.equal(selectSupervisorCandidate([root], { now: NOW + BACKOFF_CAP_MS + 1000 })?.reason, "gate_repair");
});

test("stale sandbox: terminal/verify roots and live-lease children not selected", () => {
  const kid = { id: "kid", parentMissionId: "root", rootMissionId: "root", status: "running",
    createdAt: iso(NOW - 3600000), lease: deadLease(),
    antigravity: { interactionId: "i", lastPolledAt: iso(NOW - 180000) } };
  for (const status of ["done", "failed", "verify"]) {
    const root = { id: "root", status, createdAt: iso(NOW - 3600000), lease: deadLease() };
    assert.equal(selectSupervisorCandidate([root, kid], { now: NOW }), null, status);
  }
  const root = { id: "root", status: "running", createdAt: iso(NOW - 3600000), lease: deadLease() };
  assert.equal(selectSupervisorCandidate([root, kid], { now: NOW })?.reason, "stale_sandbox_poll");
  assert.equal(selectSupervisorCandidate([root, { ...kid, lease: liveLease() }], { now: NOW }), null);
  assert.equal(selectSupervisorCandidate([{ ...root, lease: liveLease() }, kid], { now: NOW }), null);
});

test("queued root with future nextRetryAt is not selected early", () => {
  const root = { id: "root", status: "queued", createdAt: iso(NOW - 60000),
    plan: { steps: [{}, {}, {}] }, nextRetryAt: iso(NOW + 3600000) };
  assert.equal(selectSupervisorCandidate([root], { now: NOW }), null);
  assert.equal(selectSupervisorCandidate([{ ...root, nextRetryAt: iso(NOW - 1000) }], { now: NOW })?.reason,
    "queued_planned");
});

test("orchestration resume: live root lease not duplicated; dead lease resumes", () => {
  const root = { id: "root", status: "running", createdAt: iso(NOW - 3600000),
    plan: { steps: [{}, {}, {}] },
    orchestration: { state: "running", nextResumeAt: iso(NOW - 1000),
      steps: [{ n: 1, status: "done" }, { n: 2, status: "pending", dependsOn: [1] }] } };
  assert.equal(selectSupervisorCandidate([{ ...root, lease: liveLease() }, stuckChild], { now: NOW }), null);
  assert.equal(selectSupervisorCandidate([{ ...root, lease: deadLease() }, stuckChild], { now: NOW })?.reason,
    "orchestration_resume");
  // No due child yet (pending step undispatched) still resumes.
  assert.equal(selectSupervisorCandidate([{ ...root, lease: deadLease() }], { now: NOW })?.reason,
    "orchestration_resume");
});

test("blocked root inside backoff is not reselected every tick; due wait resumes", () => {
  const root = backoffRoot({ status: "blocked", updatedAt: iso(NOW - 3600000),
    lease: { ...deadLease(), heartbeatAt: NOW - 3600000 } });
  assert.equal(selectSupervisorCandidate([root, stuckChild], { now: NOW }), null);
  const due = { ...root, orchestration: { ...root.orchestration, nextResumeAt: iso(NOW - 1000) } };
  assert.equal(selectSupervisorCandidate([due, stuckChild], { now: NOW })?.mission.id, "root");
});
