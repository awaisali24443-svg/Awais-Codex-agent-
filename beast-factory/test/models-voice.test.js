// Model switching + voice A-to-Z (Awais, 2026-12-24).
import test from "node:test";
import { APP_JS_MODULES } from "./app-js-source.js";
import assert from "node:assert/strict";
import { Store } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { runNext } from "../src/workers.js";
import { MODELS, resolveModel, validateModelChoice, laneDefaultModel, RECOVERY_MODEL_ID } from "../src/models.js";
import { LANES } from "../src/config.js";
import { parseVoiceCommand, sanitizeVoiceSettings, resolveVoiceSettings } from "../src/voice.js";
import { createApp } from "../src/server.js";

const mockEnv = { BEAST_MOCK: "1" };
function fresh() { const store = new Store(null); return { store, engine: new Engine(store) }; }

test("models: verified AI Studio IDs (2026-12-24 picker), honest tier labels", () => {
  assert.equal(MODELS.length, 17);
  const byId = Object.fromEntries(MODELS.map((m) => [m.id, m]));
  const verified = { helium: "gemini-helium", hydrogen: "gemini-4-hydrogen", "hydrogen-builder": "gemini-4-hydrogen",
    antigravity: "antigravity-preview-09-2026", "flash-3-8": "gemini-3.8-flash", "flash-3-7": "gemini-3.7-flash",
    "flash-3-6": "gemini-3.6-flash", "flash-3-5": "gemini-3.5-flash", "flash-3": "gemini-3-flash-preview",
    "flash-lite-3-5": "gemini-3.5-flash-lite", "flash-lite-3-1": "gemini-3.1-flash-lite",
    "gemma-4-31b": "gemma-4-31b-it", "gemma-4-26b": "gemma-4-26b-a4b-it", "decision-2": "gemini-decision-2" };
  for (const [id, api] of Object.entries(verified)) {
    assert.equal(byId[id].apiModel, api, id); assert.equal(byId[id].idVerified, true, id);
  }
  // Paid-picker Flash models: free quota still honestly unconfirmed
  for (const id of ["flash-3-8", "flash-3-6"]) {
    assert.equal(byId[id].pickerTier, "paid", id); assert.equal(byId[id].freeQuotaUnconfirmed, true, id);
    assert.match(byId[id].note, /free quota unconfirmed, will verify live/);
  }
  // Live evidence 2026-12-24: Helium + 3.5 Flash Lite verified on free key
  for (const id of ["helium", "flash-lite-3-5"]) {
    assert.equal(byId[id].liveVerifiedFree, true, id);
    assert.equal(byId[id].freeQuotaUnconfirmed, false, id);
    assert.match(byId[id].note, /verified live on free key 2026-12-24/, id);
  }
  assert.equal(byId.helium.pickerTier, "paid", "picker label kept as history, live result wins");
  // Hydrogen/Gemma 503 live: notes say so, both stay selectable, not defaults
  for (const id of ["hydrogen", "hydrogen-builder"]) {
    assert.match(byId[id].note, /503 high demand/, id); assert.match(byId[id].note, /timed out at 55s/, id);
    assert.match(byId[id].note, /selectable/i, id); assert.equal(byId[id].callable, true, id);
    assert.equal(validateModelChoice(id), id);
  }
  assert.match(byId["gemma-4-31b"].note, /503 high demand twice/);
  assert.match(byId["gemma-4-31b"].note, /[Ss]till selectable/);
  assert.equal(byId["gemma-4-31b"].callable, true);
  assert.equal(validateModelChoice("gemma-4-31b"), "gemma-4-31b");
  assert.match(byId["gemma-4-26b"].note, /503/);
  for (const id of ["flash-lite-3-5", "flash-lite-3-1", "gemma-4-31b", "gemma-4-26b"])
    assert.equal(byId[id].pickerTier, "free", id);
  // Antigravity = managed sandbox agent via Interactions API: builder
  // lane 100/day, LIVE-VERIFIED 2026-12-26, Builder lane default
  assert.equal(byId.antigravity.callable, true); assert.equal(byId.antigravity.engine, "antigravity");
  assert.equal(byId.antigravity.lane, "builder"); assert.equal(byId.antigravity.rpd, 100);
  assert.match(byId.antigravity.note, /[Ss]andbox agent/);
  assert.match(byId.antigravity.note, /verified live on free key 2026-12-26/i);
  assert.equal(byId.antigravity.liveVerifiedFree, true); assert.equal(byId.antigravity.freeQuotaUnconfirmed, false);
  assert.equal(validateModelChoice("antigravity"), "antigravity");
  // Embedding/Decision 1: no ID found — unverified, disabled, never guessed
  for (const id of ["embedding-2", "embedding-1", "decision-1"]) {
    assert.equal(byId[id].apiModel, null, id); assert.equal(byId[id].idVerified, false, id); assert.equal(byId[id].callable, false, id);
  }
  // dead fallbacks gone everywhere
  for (const m of MODELS) assert.ok(!/gemini-2\.5|gemma-3/.test(m.apiModel || ""), m.id);
  for (const l of Object.values(LANES)) assert.ok(!/gemini-2\.5|gemma-3/.test(l.defaultModel || ""));
  assert.equal(byId.helium.rpd, 20); assert.equal(byId["flash-lite-3-5"].rpd, 500);
  assert.equal(byId["gemma-4-31b"].rpd, 14400); assert.equal(byId["flash-3-7"].rpd, null);
  // lane defaults: brain Helium, builder Antigravity (live 2026-12-26),
  // workhorse+bulk 3.5 Flash Lite; Hydrogen/Gemma selectable, not defaults
  assert.equal(laneDefaultModel("brain", {}).apiModel, "gemini-helium");
  assert.equal(laneDefaultModel("builder", {}).modelId, "antigravity");
  assert.equal(laneDefaultModel("builder", {}).apiModel, "antigravity-preview-09-2026");
  assert.equal(laneDefaultModel("workhorse", {}).apiModel, "gemini-3.5-flash-lite");
  assert.equal(laneDefaultModel("bulk", {}).modelId, "flash-lite-3-5");
  assert.equal(laneDefaultModel("bulk", {}).apiModel, "gemini-3.5-flash-lite");
  // operator lane pin wins for bulk; builder default is the Antigravity
  // agent id, which a GEMINI_MODEL_BUILDER pin must NOT replace
  assert.equal(laneDefaultModel("builder", { GEMINI_MODEL_BUILDER: "pin-builder" }).apiModel, "antigravity-preview-09-2026");
  assert.equal(laneDefaultModel("bulk", { GEMINI_MODEL_BULK: "pin-bulk" }).apiModel, "pin-bulk");
  // effective factory defaults: Code->Antigravity, Study/Video->Flash Lite
  const { store: s0 } = fresh();
  assert.equal(resolveModel(s0, { factory: "code" }, {}).apiModel, "antigravity-preview-09-2026");
  assert.equal(resolveModel(s0, { factory: "study" }, {}).apiModel, "gemini-3.5-flash-lite");
  assert.equal(resolveModel(s0, { factory: "video" }, {}).apiModel, "gemini-3.5-flash-lite");
  assert.equal(RECOVERY_MODEL_ID, "flash-lite-3-5");
});

test("models: recovery requeue switches model, spends no quota itself", () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "architect", title: "Spec", objective: "Design", modelId: "helium" });
  store.update("missions", mission.id, { requestCount: 1, resolvedModelId: "helium", modelSource: "mission" });
  engine.blockMission(mission.id, "model request failed: Gemini API 403: paid tier required — recovery: tap Switch to 3.5 Flash Lite");
  const r = engine.requeueMission(mission.id, { modelId: "flash-lite-3-5" });
  assert.equal(r.status, "queued"); assert.equal(r.modelId, "flash-lite-3-5");
  assert.equal(r.resolvedModelId, "flash-lite-3-5"); assert.equal(r.modelSource, "recovery-switch");
  assert.equal(resolveModel(store, { factory: "architect", mission: r }, {}).apiModel, "gemini-3.5-flash-lite");
  assert.equal(engine.quotaEntriesFor(mission.id).length, 0, "switching itself spends no quota");
  assert.throws(() => { engine.blockMission(mission.id, "x"); engine.requeueMission(mission.id, { modelId: "nope" }); }, /unknown model/);
});

test("models: allowlist rejects unknown and non-callable ids", () => {
  const { engine } = fresh();
  assert.throws(() => validateModelChoice("gpt-99-ultra"), /unknown model/);
  assert.throws(() => validateModelChoice("embedding-2"), /cannot run a text mission/);
  assert.throws(() => engine.createMission({ factory: "code", title: "x", objective: "y", modelId: "evil-model" }), /unknown model/);
  assert.equal(validateModelChoice(null), null);
  assert.equal(validateModelChoice("helium"), "helium");
});

test("models: precedence mission > factory > global > lane", () => {
  const { store } = fresh();
  // lane default (code = builder)
  assert.equal(resolveModel(store, { factory: "code" }, {}).source, "lane");
  store.data.settings.globalModelId = "flash-lite-3-5";
  let r = resolveModel(store, { factory: "code" }, {});
  assert.equal(r.modelId, "flash-lite-3-5"); assert.equal(r.source, "global");
  store.data.settings.factoryModels = { code: "helium" };
  r = resolveModel(store, { factory: "code" }, {});
  assert.equal(r.modelId, "helium"); assert.equal(r.source, "factory");
  r = resolveModel(store, { factory: "code", mission: { modelId: "gemma-4-31b" } }, {});
  assert.equal(r.modelId, "gemma-4-31b"); assert.equal(r.source, "mission");
  // env override still wins for the actual API ID
  r = resolveModel(store, { factory: "code" }, { GEMINI_MODEL_BRAIN: "verified-id-x" });
  assert.equal(r.apiModel, "verified-id-x");
});

test("models: selected model recorded on the single request + its lane quota", async () => {
  const { store, engine } = fresh();
  // Workhorse factory, brain model chosen per-mission: quota must hit brain.
  const { mission } = engine.createMission({ factory: "research", title: "Deep dive", objective: "Find sources", modelId: "helium" });
  const r = await runNext(engine, { factory: "research", env: mockEnv });
  assert.equal(r.ok, true);
  const m = store.get("missions", mission.id);
  assert.equal(m.requestCount, 1);
  assert.equal(m.requests[0].modelId, "helium");
  assert.equal(m.requests[0].lane, "brain");
  assert.ok(m.requests[0].model, "actual API model id recorded");
  const entries = engine.quotaEntriesFor(mission.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].lane, "brain"); assert.equal(entries[0].modelId, "helium");
  assert.equal(engine.quotaUsed("brain"), 1); assert.equal(engine.quotaUsed("workhorse"), 0);
  assert.equal(m.resolvedModelId, "helium"); assert.equal(m.modelSource, "mission");
});

test("voice: command parser English + Roman Urdu", () => {
  assert.deepEqual(parseVoiceCommand("open Code Factory").action, "switch-factory");
  assert.equal(parseVoiceCommand("open Code Factory").factory, "code");
  assert.equal(parseVoiceCommand("Research factory kholo").factory, "research");
  assert.equal(parseVoiceCommand("QA par jao").factory, "qa");
  const c = parseVoiceCommand("create task clinic appointment page");
  assert.equal(c.action, "create-task"); assert.match(c.title, /clinic/);
  const u = parseVoiceCommand("task banao invoice wala page");
  assert.equal(u.action, "create-task"); assert.match(u.title, /invoice/);
  assert.equal(parseVoiceCommand("run task").action, "run-task");
  assert.equal(parseVoiceCommand("agla task chalao").action, "run-task");
  assert.equal(parseVoiceCommand("status batao").action, "read-status");
  assert.equal(parseVoiceCommand("read the report").action, "read-status");
  assert.equal(parseVoiceCommand("awaz band karo").action, "stop-reading");
  const unknown = parseVoiceCommand("banana helicopter dance");
  assert.equal(unknown.recognized, false); assert.match(unknown.message, /samajh nahi/);
});

test("voice: settings sanitize + factory override persistence shape", () => {
  const v = sanitizeVoiceSettings({ lang: "fr-FR", rate: 99, pitch: -5, autoRead: 1 });
  assert.equal(v.lang, "ur-PK"); assert.equal(v.rate, 2); assert.equal(v.pitch, 0); assert.equal(v.autoRead, true);
  const { store } = fresh();
  store.data.settings.voice = sanitizeVoiceSettings({ lang: "en-US", rate: 1.2 });
  store.data.settings.factoryVoice = { video: sanitizeVoiceSettings({ lang: "ur-PK", autoRead: true }) };
  assert.equal(resolveVoiceSettings(store, "code").lang, "en-US");
  assert.equal(resolveVoiceSettings(store, "video").autoRead, true);
});

test("http: model/voice settings APIs, catalogue, clean UI markers, voice note", async () => {
  const env = { BEAST_ACCESS_KEY: "test-key", BEAST_MOCK: "1" };
  const { server } = createApp({ store: new Store(null), env });
  await new Promise((res) => server.listen(0, res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { "content-type": "application/json", "x-access-key": "test-key" };
  try {
    const html = await (await fetch(base + "/")).text();
    // Clean front: voice + skeleton stay; model picker / log / TTS
    // settings clutter is gone (model+voice APIs below still work).
    for (const marker of ["dictateBtn", "commandBtn", "voiceLang", "skeleton", "agentKeys", "globalKeyForm", "previewModal"])
      assert.ok(html.includes(marker), `UI marker ${marker}`);
    for (const gone of ["missionModel", "globalModel", "factoryModel", "ttsVoice", "autoRead", "modelChip", "logToggle"])
      assert.ok(!html.includes(gone), `clean front removed ${gone}`);
    const js = (await Promise.all(APP_JS_MODULES.map(async (n) => (await fetch(base + "/app-js/" + n)).text()))).join("\n"); // frontend modules (was /app.js)
    for (const marker of ["SpeechRecognition", "speechSynthesis", "MediaRecorder",
      "factoryFromHash", "hashchange", "document.title", "data-recover", "data-expand", "aria-pressed"])
      assert.ok(js.includes(marker), `JS marker ${marker}`);
    for (const gone of ["modelOptions", "applyModelFeedback", "renderLog", "tierTag"])
      assert.ok(!js.includes(gone), `clean front removed ${gone}`);

    let state = await (await fetch(base + "/api/state", { headers: H })).json();
    assert.equal(state.models.length, 17);
    assert.equal(state.effectiveModels.code.modelId, "antigravity");
    assert.equal(state.effectiveModels.code.apiModel, "antigravity-preview-09-2026");
    assert.equal(state.effectiveModels.study.modelId, "flash-lite-3-5");
    assert.equal(state.effectiveModels.study.apiModel, "gemini-3.5-flash-lite");
    assert.equal(state.models.find((m) => m.id === "helium").liveVerifiedFree, true);
    assert.equal(state.settings.voice.lang, "ur-PK");

    // invalid model rejected by API
    let r = await fetch(base + "/api/settings/model", { method: "POST", headers: H, body: JSON.stringify({ scope: "global", modelId: "nope-9000" }) });
    assert.equal(r.status, 400);
    // global + factory switching persists
    r = await fetch(base + "/api/settings/model", { method: "POST", headers: H, body: JSON.stringify({ scope: "global", modelId: "flash-lite-3-1" }) });
    assert.equal(r.status, 200);
    r = await fetch(base + "/api/settings/model", { method: "POST", headers: H, body: JSON.stringify({ scope: "factory", factory: "architect", modelId: "helium" }) });
    assert.equal((await r.json()).effective.modelId, "helium");
    assert.equal(r.status, 200);
    // global switch returns effectiveModels for immediate UI feedback
    r = await fetch(base + "/api/settings/model", { method: "POST", headers: H, body: JSON.stringify({ scope: "global", modelId: "gemma-4-31b" }) });
    const g = await r.json();
    assert.equal(g.effectiveModels.study.modelId, "gemma-4-31b"); // Study switch feedback (live-test major)
    assert.equal(g.effectiveModels.architect.modelId, "helium"); // factory setting still wins
    // voice settings persist
    r = await fetch(base + "/api/settings/voice", { method: "POST", headers: H, body: JSON.stringify({ scope: "factory", factory: "video", voice: { lang: "en-US", rate: 1.4, autoRead: true } }) });
    assert.equal((await r.json()).voice.autoRead, true);
    // voice command endpoint (deterministic, no quota)
    r = await fetch(base + "/api/voice/command", { method: "POST", headers: H, body: JSON.stringify({ text: "Code factory kholo" }) });
    assert.equal((await r.json()).command.factory, "code");
    // mission with model choice + voice note roundtrip
    r = await fetch(base + "/api/missions", { method: "POST", headers: H, body: JSON.stringify({ factory: "design", title: "Poster", objective: "Make poster", modelId: "gemma-4-26b" }) });
    const { mission } = await r.json();
    assert.equal(mission.modelId, "gemma-4-26b");
    r = await fetch(`${base}/api/missions/${mission.id}/voice-notes`, { method: "POST", headers: H, body: JSON.stringify({ mime: "audio/webm", durationSec: 3, transcript: "poster lal rang ka ho", dataUrl: "data:audio/webm;base64,AAAA" }) });
    assert.equal(r.status, 201);
    state = await (await fetch(base + "/api/state", { headers: H })).json();
    const m2 = state.missions.find((m) => m.id === mission.id);
    assert.equal(m2.effectiveModel.modelId, "gemma-4-26b");
    assert.equal(m2.voiceNotes[0].transcript, "poster lal rang ka ho");
    assert.equal(m2.voiceNotes[0].dataUrl, undefined, "audio stripped from state payload");
    assert.equal(state.settings.factoryVoice.video.lang, "en-US");
  } finally { server.close(); }
});

test("verify endpoint: missing/non-boolean pass is 400, mission unchanged (live defect 2026-12-24)", async () => {
  const env = { BEAST_ACCESS_KEY: "test-key", BEAST_MOCK: "1" };
  const { server, store, engine } = createApp({ store: new Store(null), env });
  await new Promise((res) => server.listen(0, res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { "content-type": "application/json", "x-access-key": "test-key" };
  try {
    let r = await fetch(base + "/api/missions", { method: "POST", headers: H, body: JSON.stringify({ factory: "research", title: "Verify shape", objective: "Check verdict validation" }) });
    const { mission } = await r.json();
    r = await fetch(base + "/api/run-next", { method: "POST", headers: H, body: JSON.stringify({ factory: "research" }) });
    assert.equal((await r.json()).ok, true);
    assert.equal(store.get("missions", mission.id).status, "verify");
    const before = JSON.stringify(store.get("missions", mission.id));
    for (const bad of [{}, { notes: "looks fine" }, { pass: "true" }, { pass: 1 }, { pass: null }, { pass: true, notes: 42 }]) {
      r = await fetch(`${base}/api/missions/${mission.id}/verify`, { method: "POST", headers: H, body: JSON.stringify(bad) });
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.match((await r.json()).error, /pass must be a boolean|notes must be a string/);
      assert.equal(JSON.stringify(store.get("missions", mission.id)), before, "mission unchanged after bad verdict");
    }
    // engine layer rejects too, before touching the mission
    assert.throws(() => engine.verifyMission(mission.id, {}), /pass must be a boolean/);
    assert.throws(() => engine.verifyMission(mission.id, { pass: "yes" }), /pass must be a boolean/);
    assert.equal(store.get("missions", mission.id).status, "verify");
    // real booleans still work: false -> repair queue, then true -> done path intact
    r = await fetch(`${base}/api/missions/${mission.id}/verify`, { method: "POST", headers: H, body: JSON.stringify({ pass: false, notes: "needs repair" }) });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).mission.status, "queued");
  } finally { server.close(); }
});

test("quota: per-model RPD shared by API model across catalogue ids/lanes", () => {
  const { engine } = fresh();
  const a = engine.createMission({ factory: "architect", title: "A", objective: "x" }).mission;
  const b = engine.createMission({ factory: "code", title: "B", objective: "x" }).mission;
  // Helium via brain (Architect) and builder default (Code) = same API model
  assert.equal(engine.reserveQuota(a, { lane: "brain", modelId: "helium", model: "gemini-helium", modelRpd: 1 }).ok, true);
  const blocked = engine.reserveQuota(b, { lane: "brain", modelId: "helium", model: "gemini-helium", modelRpd: 1 });
  assert.equal(blocked.ok, false); assert.match(blocked.reason, /model quota cap/);
  // Hydrogen brain id vs hydrogen-builder id share one RPD by API model
  const c = engine.createMission({ factory: "security", title: "C", objective: "x" }).mission;
  const d = engine.createMission({ factory: "code", title: "D", objective: "x" }).mission;
  assert.equal(engine.reserveQuota(c, { lane: "brain", modelId: "hydrogen", model: "gemini-4-hydrogen", modelRpd: 1 }).ok, true);
  assert.equal(engine.reserveQuota(d, { lane: "builder", modelId: "hydrogen-builder", model: "gemini-4-hydrogen", modelRpd: 1 }).ok, false);
  // Flash Lite workhorse vs bulk default = same entry/API model, shared cap
  const e = engine.createMission({ factory: "research", title: "E", objective: "x" }).mission;
  const f = engine.createMission({ factory: "study", title: "F", objective: "x" }).mission;
  assert.equal(engine.reserveQuota(e, { lane: "workhorse", modelId: "flash-lite-3-5", model: "gemini-3.5-flash-lite", modelRpd: 1 }).ok, true);
  assert.equal(engine.reserveQuota(f, { lane: "workhorse", modelId: "flash-lite-3-5", model: "gemini-3.5-flash-lite", modelRpd: 1 }).ok, false);
});
