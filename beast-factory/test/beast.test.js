import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, today } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { runMission, runNext, validateEvidence, buildContextPack, encryptSecret, decryptSecret } from "../src/workers.js";
import { createClientProject, runProjectPipeline, createChangeRequest, clientProgressReport, approveGate } from "../src/pipeline.js";
import { createApp } from "../src/server.js";
import { FACTORIES } from "../src/config.js";
import { selectSkills, STARTER_SKILLS } from "../src/skills.js";

const mockEnv = { BEAST_MOCK: "1" };
const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };

test("phase1: idempotent mission creation", () => {
  const { engine } = fresh();
  const a = engine.createMission({ factory: "code", title: "Build X", objective: "x works" });
  const b = engine.createMission({ factory: "code", title: "Build X", objective: "x works" });
  assert.equal(a.mission.id, b.mission.id); assert.equal(b.deduplicated, true);
});

test("phase1: lease claim, heartbeat, expiry resume, no double quota", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  const claimed = engine.claimNext("w1", { leaseMs: 1 });
  assert.equal(claimed.id, mission.id);
  assert.throws(() => engine.heartbeat(mission.id, "other"), /lease/);
  // crash after checkpoint + quota reserve
  await assert.rejects(runMission(engine, claimed, { workerId: "w1", env: mockEnv, simulateCrashAfterCheckpoint: true }), /simulated crash/);
  assert.equal(store.get("missions", mission.id).checkpoint.stage, "context-packed");
  const usedAfterCrash = engine.quotaUsed("workhorse");
  await new Promise((r) => setTimeout(r, 5)); // lease expires
  const resumed = engine.claimNext("w2");
  assert.equal(resumed.id, mission.id); assert.equal(resumed.attempts, 2);
  const r = await runMission(engine, resumed, { workerId: "w2", env: mockEnv });
  assert.equal(r.ok, true);
  assert.equal(engine.quotaUsed("workhorse"), usedAfterCrash, "quota must not double-spend on resume");
  assert.equal(store.all("quotaLedger").length, 1);
});

test("phase1: quota hard cap blocks with honest reason", async () => {
  const { store, engine } = fresh();
  store.insert("quotaLedger", { missionId: "x", lane: "brain", units: 100, day: today(), status: "spent", idempotencyKey: "seed" });
  const { mission } = engine.createMission({ factory: "architect", title: "A", objective: "design" });
  const claimed = engine.claimNext("w1");
  const r = await runMission(engine, claimed, { workerId: "w1", env: mockEnv });
  assert.equal(r.ok, false); assert.equal(r.reason, "quota_cap");
  assert.match(store.get("missions", mission.id).blockedReason, /quota cap/);
});

test("phase1: illegal transitions refused; one repair round then failed", async () => {
  const { engine } = fresh();
  const { mission } = engine.createMission({ factory: "qa", title: "Q", objective: "test" });
  assert.throws(() => engine.verifyMission(mission.id, { pass: true }), /not in verify/);
  for (let i = 0; i < 2; i++) {
    const c = engine.claimNext("w1");
    await runMission(engine, c, { workerId: "w1", env: mockEnv });
    engine.verifyMission(mission.id, { pass: false, notes: "bad" });
  }
  assert.equal(engine.store.get("missions", mission.id).status, "failed");
});

test("phase1: code factory sole writer per project", () => {
  const { store, engine } = fresh();
  const { project } = createClientProject(store, { clientName: "C", projectName: "P", intake: {} });
  engine.createMission({ projectId: project.id, factory: "code", title: "F1", objective: "a" });
  engine.createMission({ projectId: project.id, factory: "code", title: "F2", objective: "b" });
  const first = engine.claimNext("w1", { factory: "code" });
  assert.ok(first);
  assert.equal(engine.claimNext("w2", { factory: "code" }), null);
});

test("phase2: no key = honest block, never fake output", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "C", objective: "build" });
  const c = engine.claimNext("w1");
  const r = await runMission(engine, c, { workerId: "w1", env: {} });
  assert.equal(r.reason, "key_not_configured");
  assert.match(store.get("missions", mission.id).blockedReason, /key not configured/);
  assert.equal(store.get("missions", mission.id).evidence, null);
});

test("phase2: evidence validation + fresh-context QA pack", () => {
  assert.equal(validateEvidence({ status: "done", summary: "s", artifacts: [], evidence: ["proof"], risks: [], skills_applied: [{ skill: "x", how: "shaped output" }] }).ok, true);
  assert.equal(validateEvidence({ status: "done", summary: "s", artifacts: [], evidence: ["proof"], risks: [] }).ok, false, "missing skills_applied must be rejected");
  assert.equal(validateEvidence({ status: "done", summary: "s", artifacts: [], evidence: [], risks: [] }).ok, false);
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "qa", title: "Q", objective: "check", context: "writer reasoning secret" });
  const pack = buildContextPack(store, mission);
  assert.equal(pack.context, ""); assert.equal(pack.checkTarget, "writer reasoning secret");
});

test("phase2: vault encrypt/decrypt roundtrip, cipher has no plaintext", () => {
  const cipher = encryptSecret("test-key-1234567890", "vault-secret");
  assert.ok(!cipher.includes("test-key"));
  assert.equal(decryptSecret(cipher, "vault-secret"), "test-key-1234567890");
});

test("phase2: every factory runs a different task type in mock mode", async () => {
  const { engine } = fresh();
  for (const f of FACTORIES) {
    engine.createMission({ factory: f.slug, title: `${f.name} task`, objective: `do ${f.slug} work` });
    const r = await runNext(engine, { factory: f.slug, env: mockEnv });
    assert.equal(r.ok, true, f.slug);
    assert.equal(r.evidence.mock, true);
    engine.verifyMission(r.mission.id, { pass: true });
  }
  assert.equal(engine.store.all("missions", (m) => m.status === "done").length, 10);
});

test("phase5: end-to-end clinic project in mock mode with gates", async () => {
  const { store, engine } = fresh();
  const { project } = createClientProject(store, { clientName: "Clinic", business: "clinic", projectName: "Clinic Manager", intake: { features: ["Patients", "Appointments"] } });
  const waiting = await runProjectPipeline(engine, project.id, { env: mockEnv, autoVerify: true });
  assert.ok(waiting.steps.some((s) => s.includes("waiting: spec approval")), "spec gate must hold");
  approveGate(store, project.id, "spec");
  const report = await runProjectPipeline(engine, project.id, { env: mockEnv, autoVerify: true, autoApprove: true });
  assert.ok(report.handover, "handover bundle generated");
  assert.equal(store.get("projects", project.id).stage, "handover");
  assert.ok(report.missions.every((m) => m.status === "done"), JSON.stringify(report.missions));
});

test("phase6: change request creates work + regression missions, report generated", async () => {
  const { store, engine } = fresh();
  const { project } = createClientProject(store, { clientName: "Shop", projectName: "Shop POS", intake: { features: ["Billing"] } });
  const cr = createChangeRequest(engine, { projectId: project.id, kind: "bug", detail: "Receipt total wrong" });
  assert.equal(cr.missions.length, 2);
  let r, guard = 0;
  while (guard++ < 10 && (r = await runNext(engine, { env: mockEnv })).ok) engine.verifyMission(r.mission.id, { pass: true });
  const report = clientProgressReport(store, project.id);
  assert.equal(report.shipped.length, 2);
});

test("tenancy: mission cannot attach another client's project", () => {
  const { store, engine } = fresh();
  const a = createClientProject(store, { clientName: "A", projectName: "PA", intake: {} });
  const b = createClientProject(store, { clientName: "B", projectName: "PB", intake: {} });
  assert.throws(() => engine.createMission({ clientId: a.client.id, projectId: b.project.id, factory: "code", title: "X", objective: "y" }), /tenancy/);
});

test("phase3: HTTP login required, state, mission flow, mobile UI markers", async () => {
  const env = { BEAST_ACCESS_KEY: "test-access", BEAST_MOCK: "1", BEAST_VAULT_SECRET: "vault-secret" };
  const { server } = createApp({ store: new Store(null), env });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/api/state`)).status, 401, "login required: state refused without key");
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /width=device-width/); assert.match(html, /WAIS Studio/);
    // Clean front: Studio/Projects/Settings only, no specialist sidebar.
    for (const label of ["Studio", "Projects", "Settings"])
      assert.ok(html.includes(`<span>${label}</span>`), label);
    assert.ok(!html.includes('id="sidebar"') && !html.includes('id="factoryList"'), "no specialist list");
    const H = { "x-access-key": "test-access", "content-type": "application/json" };
    const state = await (await fetch(`${base}/api/state`, { headers: H })).json();
    assert.equal(state.factories.length, 10);
    assert.equal(state.skills.length, 118);
    assert.equal(state.settings.perFactoryKeysActive, false);
    const created = await (await fetch(`${base}/api/missions`, { method: "POST", headers: H, body: JSON.stringify({ factory: "research", title: "T", objective: "O" }) })).json();
    const ran = await (await fetch(`${base}/api/run-next`, { method: "POST", headers: H, body: JSON.stringify({ factory: "research" }) })).json();
    assert.equal(ran.ok, true); assert.equal(ran.mission.id, created.mission.id);
    const keyRes = await (await fetch(`${base}/api/settings/global-key`, { method: "POST", headers: H, body: JSON.stringify({ apiKey: "fake-test-key-9876" }) })).json();
    assert.equal(keyRes.hint, "••••9876");
    const state2 = await (await fetch(`${base}/api/state`, { headers: H })).json();
    assert.ok(!JSON.stringify(state2).includes("fake-test-key"), "raw key must never be returned");
  } finally { server.close(); }
});

// ---- Awais 2026-12-24: skills applied + one request per complete task ----
test("skills: context pack injects top-3 starter skills; adopted markings rank first", () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "C", objective: "build" });
  const pack = buildContextPack(store, mission);
  assert.deepEqual(pack.skills.map((x) => x.name), STARTER_SKILLS.code);
  assert.ok(pack.skills.every((x) => x.url.startsWith("https://github.com/") && x.instruction.includes(x.name)));
  assert.match(pack.skillsGuidance, /SKILLS APPLIED/);
  assert.match(pack.outputContract, /skills_applied/);
  // Adopted boost (top-3 always): adopted ranks first, next-best fill to 3.
  store.insert("skillStates", { factory: "code", skillName: "tdd", state: "adopted" });
  const picked = selectSkills(store, "code", "build");
  assert.equal(picked.length, 3);
  assert.equal(picked[0].name, "tdd");
  assert.equal(picked[0].source, "adopted");
  // Every factory has a starter pack present in the catalogue.
  for (const f of FACTORIES) assert.equal(selectSkills(store, f.slug).length >= 1, true, f.slug);
});

test("skills: evidence without matching skills_applied is rejected", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  const pack = buildContextPack(store, mission);
  const base = { status: "done", summary: "s", artifacts: [], evidence: ["proof"], risks: [] };
  assert.equal(validateEvidence(base, pack.skills).ok, false);
  assert.equal(validateEvidence({ ...base, skills_applied: [{ skill: "wrong-skill", how: "x" }] }, pack.skills).ok, false);
  assert.equal(validateEvidence({ ...base, skills_applied: pack.skills.map((x) => ({ skill: x.name, how: "" })) }, pack.skills).ok, false);
  assert.equal(validateEvidence({ ...base, skills_applied: pack.skills.map((x) => ({ skill: x.name, how: "used it" })) }, pack.skills).ok, true);
  // Live-path (2026-12-30 speed cycle): missing skills_applied is coerced
  // from the injected set with the omission recorded — no repair round
  // burned on shape. validateEvidence itself still rejects (above).
  const c = engine.claimNext("w1");
  const fakeFetch = async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(base) }] } }] }) });
  const r = await runMission(engine, c, { workerId: "w1", env: { GEMINI_API_KEY: "test-only" }, fetchImpl: fakeFetch });
  assert.equal(r.ok, true);
  assert.match(JSON.stringify(store.get("missions", mission.id).evidence.normalized || []), /skills_applied/);
  assert.equal(store.get("missions", mission.id).requestCount, 1, "the one request is still counted honestly");
});

test("one request: completed mission = exactly 1 quota entry + 1 request, all factories", async () => {
  const { store, engine } = fresh();
  for (const f of FACTORIES) {
    const { mission } = engine.createMission({ factory: f.slug, title: `${f.name} one-request task`, objective: `complete ${f.slug} task` });
    const r = await runNext(engine, { factory: f.slug, env: mockEnv });
    assert.equal(r.ok, true, f.slug);
    engine.verifyMission(mission.id, { pass: true });
    const m = store.get("missions", mission.id);
    assert.equal(m.status, "done");
    assert.equal(m.requestCount, 1, `${f.slug} must complete in exactly one request`);
    assert.equal(engine.quotaEntriesFor(mission.id).length, 1, `${f.slug} exactly one quota entry`);
    assert.equal(engine.quotaEntriesFor(mission.id)[0].status, "spent");
    assert.deepEqual(m.skillsApplied.map((x) => x.skill), STARTER_SKILLS[f.slug]);
    assert.ok(m.skillsApplied.every((x) => x.how.trim()));
    assert.ok(store.all("runLog", (e) => e.type === "mission.skills_applied" && e.missionId === mission.id).length === 1);
    assert.ok(store.all("runLog", (e) => e.type === "mission.request" && e.missionId === mission.id).length === 1);
  }
});

test("one request: repair round is the only 2nd request, explicitly recorded", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "qa", title: "Q", objective: "test" });
  let c = engine.claimNext("w1");
  await runMission(engine, c, { workerId: "w1", env: mockEnv });
  engine.verifyMission(mission.id, { pass: false, notes: "phone layout broken" });
  c = engine.claimNext("w1");
  const r = await runMission(engine, c, { workerId: "w1", env: mockEnv });
  assert.equal(r.ok, true);
  engine.verifyMission(mission.id, { pass: true });
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "done");
  assert.equal(m.requestCount, 2);
  const entries = engine.quotaEntriesFor(mission.id);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].reason, "mission");
  assert.match(entries[1].reason, /repair round: .*phone layout broken/);
  assert.equal(m.requests[1].reason, entries[1].reason);
});
