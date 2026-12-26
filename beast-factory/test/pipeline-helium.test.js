// Helium AI Studio findings (2026-12-26): artifact-chaining pipeline,
// no self-certification, + defect fixes. Each test names the defect.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, scryptSync, randomBytes } from "node:crypto";
import { Store } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { createApp } from "../src/server.js";
import { createClientProject, runProjectPipeline, approveGate, shouldAutoVerify, advanceStage, generateHandover } from "../src/pipeline.js";
import { buildContextPack, buildUpstreamArtifacts, encryptSecret, decryptSecret, runNext } from "../src/workers.js";
import { autoRecoveryFallback, resolveModel } from "../src/models.js";
import { matchFactory } from "../src/voice.js";
import { mergeStates } from "../src/pg-store.js";
import { handleCommand, notifyMissionEvent, pollWhatsAppAgent } from "../src/whatsapp.js";

const mockEnv = { BEAST_MOCK: "1" };
const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };
const project = (store) => createClientProject(store, {
  clientName: "Clinic", projectName: "Clinic Manager", intake: { features: ["Patients"] } }).project;

test("pipeline: default no-auto-verify holds in verify, 0 extra requests on re-run", async () => {
  const { store, engine } = fresh(); const p = project(store);
  const r1 = await runProjectPipeline(engine, p.id, { env: mockEnv });
  const arch = store.all("missions", (m) => m.factory === "architect")[0];
  assert.equal(arch.status, "verify", "pipeline must not self-certify");
  assert.match(r1.nextAction, /Verify & close/);
  const reqs = arch.requestCount;
  const r2 = await runProjectPipeline(engine, p.id, { env: mockEnv });
  assert.equal(store.get("missions", arch.id).requestCount, reqs, "re-run spends nothing while held");
  assert.equal(store.all("missions", (m) => m.factory === "code")[0].status, "queued");
  assert.match(r2.steps.join(" "), /does not self-certify/);
});

test("pipeline: shouldAutoVerify refuses partial/empty even with autoVerify:true", () => {
  assert.equal(shouldAutoVerify({ evidence: { status: "done", artifacts: ["a"], evidence: ["e"] } }, { autoVerify: true }), true);
  assert.equal(shouldAutoVerify({ evidence: { status: "partial", artifacts: ["a"], evidence: ["e"] } }, { autoVerify: true }), false);
  assert.equal(shouldAutoVerify({ evidence: { status: "done", artifacts: [], evidence: ["e"] } }, { autoVerify: true }), false);
  assert.equal(shouldAutoVerify({ evidence: { status: "done", artifacts: ["a"], evidence: [] } }, { autoVerify: true }), false);
  assert.equal(shouldAutoVerify({ evidence: { status: "done", artifacts: ["a"], evidence: ["e"] } }, {}), false, "default off");
});

test("pipeline: artifact chaining architect->code->qa, fresh-context checkTarget", async () => {
  const { store, engine } = fresh(); const p = project(store);
  approveGate(store, p.id, "spec"); approveGate(store, p.id, "deploy");
  const r = await runProjectPipeline(engine, p.id, { env: mockEnv, autoVerify: true });
  assert.ok(r.handover); assert.equal(store.get("projects", p.id).stage, "handover");
  assert.ok(store.get("projects", p.id).spec?.summary, "spec snapshot synced");
  assert.ok(store.get("projects", p.id).artifacts.length >= 5);
  const code = store.all("missions", (m) => m.factory === "code")[0];
  const codePack = buildContextPack(store, code, mockEnv);
  assert.ok(codePack.upstreamArtifacts.some((a) => a.factory === "architect"));
  const qa = store.all("missions", (m) => m.factory === "qa")[0];
  const qaPack = buildContextPack(store, qa, mockEnv);
  assert.equal(qaPack.context, "", "qa stays fresh-context");
  assert.match(qaPack.checkTarget, /VERIFIED UPSTREAM ARTIFACTS/);
  assert.match(qaPack.checkTarget, /mock-artifact:code/);
});

test("pipeline: blocked/unverified code gates qa/security/video/deploy", async () => {
  const { store, engine } = fresh(); const p = project(store);
  approveGate(store, p.id, "spec"); approveGate(store, p.id, "deploy");
  await runProjectPipeline(engine, p.id, { env: mockEnv, autoVerify: true, step: true }); // architect
  const r = await runProjectPipeline(engine, p.id, { env: mockEnv }); // code runs, held verify
  assert.equal(store.all("missions", (m) => m.factory === "code")[0].status, "verify");
  for (const f of ["qa", "security", "video", "deploy"])
    assert.equal(store.all("missions", (m) => m.factory === f)[0].status, "queued", f);
  assert.match(r.steps.join(" "), /gated until build is verified/);
  assert.equal(r.handover, undefined);
});

test("pipeline: step mode one mission per call + stage never regresses", async () => {
  const { store, engine } = fresh(); const p = project(store);
  const r = await runProjectPipeline(engine, p.id, { env: mockEnv, autoVerify: true, step: true });
  assert.equal(store.all("missions", (m) => m.status === "done").length, 1);
  assert.match(r.nextAction, /step mode|Approve|Verify/);
  store.update("projects", p.id, { stage: "handover" });
  assert.equal(advanceStage(store, store.get("projects", p.id), "spec").stage, "handover");
  const r2 = await runProjectPipeline(engine, p.id, { env: mockEnv, autoVerify: true, autoApprove: true });
  assert.equal(store.get("projects", p.id).stage, "handover", "re-run must not reset stage");
  assert.ok(r2.handover);
});

test("pipeline: handover GET read-only, persist only via pipeline flag", async () => {
  const { store, engine } = fresh(); const p = project(store);
  const bundle = generateHandover(store, p.id);
  assert.ok(bundle.project);
  assert.equal(store.get("projects", p.id).handover, null, "render must not mutate");
  generateHandover(store, p.id, { persist: true });
  assert.ok(store.get("projects", p.id).handover);
  // HTTP: report/handover GET ok, POST 404
  const app = createApp({ store, env: { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" } });
  await new Promise((res) => app.server.listen(0, res));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const H = { "x-access-key": "k", "content-type": "application/json" };
  try {
    assert.equal((await fetch(`${base}/api/projects/${p.id}/report`, { headers: H })).status, 200);
    assert.equal((await fetch(`${base}/api/projects/${p.id}/report`, { method: "POST", headers: H, body: "{}" })).status, 404);
    assert.equal((await fetch(`${base}/api/projects/${p.id}/handover`, { method: "POST", headers: H, body: "{}" })).status, 404);
    const health = await fetch(`${base}/healthz`);
    assert.match(health.headers.get("content-security-policy") || "", /default-src 'self'/, "CSP header");
  } finally { app.server.close(); }
});

test("defect: unsigned Cloud webhook rejected 503, dev flag bypasses, agent poll unaffected", async () => {
  const mk = async (env) => {
    const app = createApp({ store: new Store(null), env: { BEAST_ACCESS_KEY: "k", ...env } });
    await new Promise((res) => app.server.listen(0, res));
    return { app, base: `http://127.0.0.1:${app.server.address().port}` };
  };
  const body = JSON.stringify({ entry: [] });
  let { app, base } = await mk({});
  let r = await fetch(`${base}/api/whatsapp/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal(r.status, 503); assert.match((await r.json()).error, /WHATSAPP_APP_SECRET/);
  app.server.close();
  ({ app, base } = await mk({ WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1" }));
  r = await fetch(`${base}/api/whatsapp/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body });
  assert.equal(r.status, 200);
  app.server.close();
});

test("defect: vault per-cipher salt + legacy static-salt cipher still decrypts", () => {
  const a = encryptSecret("key-1234567890", "s"), b = encryptSecret("key-1234567890", "s");
  assert.ok(a.startsWith("v2.")); assert.notEqual(a, b, "random salt+iv per cipher");
  assert.equal(decryptSecret(a, "s"), "key-1234567890");
  // legacy format built the old way
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", scryptSync("s", "beast-factory-vault", 32), iv);
  const enc = Buffer.concat([c.update("legacy-key-123", "utf8"), c.final()]);
  const legacy = [iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
  assert.equal(decryptSecret(legacy, "s"), "legacy-key-123");
});

test("defect: voice matchFactory trailing boundary", () => {
  assert.equal(matchFactory("testament of the clinic"), null);
  assert.equal(matchFactory("test-env setup"), null);
  assert.equal(matchFactory("run test"), "qa");
  assert.equal(matchFactory("code factory kholo"), "code");
});

test("defect: pg merge key-order insensitive + trim deletion wins, remote edit kept", () => {
  const base = { missions: [{ id: "1", a: 1, b: 2 }, { id: "2", x: 1 }, { id: "3", x: 1 }], settings: {} };
  const local = { missions: [{ id: "1", b: 2, a: 1 }, { id: "3", x: 1 }], settings: {} }; // 2 trimmed, 1 reordered only
  const remote = { missions: [{ id: "1", a: 9, b: 2 }, { id: "2", x: 1 }, { id: "3", x: 5 }], settings: {} };
  const out = mergeStates(base, local, remote);
  assert.equal(out.missions.find((m) => m.id === "1").a, 9, "reorder is not a local edit; remote stands");
  assert.equal(out.missions.some((m) => m.id === "2"), false, "trimmed record must not resurrect");
  assert.equal(out.missions.find((m) => m.id === "3").x, 5);
});

test("defect: whatsapp dead reason, notify eventKey at insert, poll dedupe missing id", async () => {
  const { store, engine } = fresh();
  const reply = await handleCommand(engine, "run code", { env: {}, runNextImpl: async () => ({ ok: false, reason: "queue_empty" }) });
  assert.match(reply, /koi queued mission nahi/);
  const env = { WHATSAPP_ALLOWED_NUMBERS: "923001234567" };
  const m = { id: "m1", factory: "code", title: "T", attempts: 1, requestCount: 1, blockedReason: "x" };
  await notifyMissionEvent(store, m, "blocked", { env });
  assert.ok(store.all("whatsappOutbox")[0].eventKey, "eventKey present from insert");
  assert.deepEqual(await notifyMissionEvent(store, m, "blocked", { env }), [], "dedupe holds");
  // poll: same id-less update twice runs once
  let sends = 0;
  const fetchImpl = async (url) => url.includes("/updates")
    ? { ok: true, status: 200, json: async () => ({ updates: [{ type: "text", text: "status" }] }) }
    : { ok: true, status: 200, json: async () => { sends++; return { id: "w1" }; } };
  const penv = { WHATSAPP_AGENT_API_KEY: "agent-key-123456" };
  await pollWhatsAppAgent(engine, { env: penv, fetchImpl, timeoutSec: 0 });
  const r2 = await pollWhatsAppAgent(engine, { env: penv, fetchImpl, timeoutSec: 0 });
  assert.equal(sends, 1); assert.equal(r2.results[0].duplicate, true);
});

test("defect: auto-recovery fallback keeps mission lane (no brain cross-charge) + env pin", () => {
  const { store } = fresh();
  const sel = resolveModel(store, { factory: "code" }, {}); // antigravity, builder
  const fb = autoRecoveryFallback(sel, {});
  assert.equal(fb.modelId, "helium"); assert.equal(fb.lane, "builder");
  const fb2 = autoRecoveryFallback(sel, { GEMINI_MODEL_BRAIN: "pinned-brain-id" });
  assert.equal(fb2.apiModel, "pinned-brain-id", "env honoured, not process.env");
});

test("defect: resolvedModelId not pinned when quota blocks", async () => {
  const { store, engine } = fresh();
  // exhaust brain lane via ledger entries
  for (let i = 0; i < 100; i++) store.insert("quotaLedger", { missionId: `x${i}`, lane: "brain", modelId: "helium", model: "gemini-helium", units: 1, day: new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" }), status: "spent", requestNumber: 1, reason: "mission" });
  const { mission } = engine.createMission({ factory: "architect", title: "A", objective: "plan" });
  const r = await runNext(engine, { factory: "architect", env: mockEnv });
  assert.equal(r.ok, false);
  assert.equal(store.get("missions", mission.id).resolvedModelId, null);
});
