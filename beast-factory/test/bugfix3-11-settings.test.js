// Bugfix3 agent 11: env docs consistency + settings route validation,
// secret handling, and cache headers (bugs-5 M3/M4/C1-doc/H3, bugs-2
// M13/M15/L10, settings slice only).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { handleSettingsRoutes } from "../src/server/routes-settings.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

// ---------- env documentation consistency ----------
test(".env.example is complete, secret-free, and mirrored in README", () => {
  const example = read(".env.example");
  const readme = read("README.md");
  const keys = [...example.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)].map((m) => [m[1], m[2]]);
  assert.ok(keys.length >= 40, `expected canonical env list, got ${keys.length}`);
  for (const [key, value] of keys) {
    // No real secrets: only the two non-secret defaults may carry values.
    if (!["PORT", "BEAST_DATA"].includes(key)) assert.equal(value, "", `${key} must be empty in .env.example`);
    const documented = readme.includes(key) ||
      (key.startsWith("BEAST_RATE_LIMIT_") && readme.includes("BEAST_RATE_LIMIT_*")) ||
      (key.startsWith("GEMINI_MODEL_") && readme.includes("GEMINI_MODEL_BUILDER|BRAIN|WORKHORSE|BULK|ROUTER|MEMORY"));
    assert.ok(documented, `${key} in .env.example but not documented in README`);
  }
  for (const key of ["NODE_ENV", "WHATSAPP_GRAPH_VERSION", "WHATSAPP_AGENT_BASE",
    "ANTIGRAVITY_AGENT", "BEAST_BROWSER_GATE", "WAIS_DAILY_COST_CAP_USD",
    "WAIS_TASK_COST_CAP_USD", "GITHUB_TOKEN", "BEAST_TRUST_PROXY", "DATABASE_URL"])
    assert.ok(keys.some(([k]) => k === key), `${key} missing from .env.example`);
  assert.match(example, /NODE_ENV=[\s\S]{0,400}production/, "NODE_ENV production warning");
  assert.match(readme, /NODE_ENV[\s\S]{0,200}production/, "README NODE_ENV production warning");
});

test("MODEL-LANES reference resolves and README garbled passages are gone", () => {
  const readme = read("README.md");
  assert.ok(existsSync(join(root, "docs/MODEL-LANES.md")), "docs/MODEL-LANES.md exists");
  assert.match(readme, /docs\/MODEL-LANES\.md/);
  assert.doesNotMatch(readme, /(?<!docs\/)MODEL-LANES\.md checked/);
  assert.match(readme, /hub challenge against\s*\n?`WHATSAPP_VERIFY_TOKEN`/);
  assert.doesNotMatch(readme, /hub challenge against\s*\n?`WHATSAPP_AGENT_API_KEY`/);
  assert.doesNotMatch(readme, /and on\s*\nOn serverless/);
  assert.match(readme, /data\/skills_registry\.json/);
  const lanes = read("docs/MODEL-LANES.md");
  for (const lane of ["builder", "brain", "workhorse", "bulk", "router", "memory"])
    assert.match(lanes, new RegExp(`\\| ${lane} \\|`), `lane ${lane} documented`);
});

test("BROWSER-PUSH runbook: no garbled line, no personal email, hash manifest", () => {
  const doc = read("docs/BROWSER-PUSH.md");
  assert.doesNotMatch(doc, /— wait,/);
  assert.doesNotMatch(doc, /@gmail\.com/);
  assert.match(doc, /hash manifest/i);
  assert.match(doc, /ask, then push/);
});

// ---------- settings route harness ----------
function harness({ env = {}, missions = {}, skillStates = [], fetchImpl } = {}) {
  const store = {
    kind: "json-file",
    data: { settings: {} },
    _missions: missions, _skillStates: skillStates,
    save() {}, log() {},
    get(coll, id) { return coll === "missions" ? this._missions[id] || null : null; },
    update(coll, id, patch) {
      if (coll === "missions") Object.assign(this._missions[id], patch);
      if (coll === "skillStates") Object.assign(this._skillStates.find((s) => s.id === id), patch);
      return patch;
    },
    all(coll, fn) { return (coll === "skillStates" ? this._skillStates : []).filter(fn); },
    insert(coll, rec) { const row = { id: `row-${this._skillStates.length + 1}`, ...rec }; this._skillStates.push(row); return row; },
  };
  const calls = [];
  const ctx = {
    store, env, engine: { store }, broadcast() {}, AGENT_KEYS_NOTE: "note",
    fetchImpl: fetchImpl || (async () => { throw new Error("no fetch expected"); }),
    json: (res, code, obj, headers) => { calls.push({ code, obj, headers }); return { code, obj, headers }; },
    body: async (req) => req._body || {},
    storeEphemeral: () => false,
    skillsData: { skills: [{ factory: "code", name: "real-skill" }] },
  };
  const call = (method, path, bodyObj) =>
    handleSettingsRoutes(ctx, { method, _body: bodyObj }, {}, new URL(`http://x${path}`), path)
      .then(() => calls[calls.length - 1]);
  return { store, calls, call };
}
const NO_STORE = "private, no-store";

test("settings responses are private/no-store; wrong method is 405 + Allow", async () => {
  const { call } = harness();
  const bad = await call("POST", "/api/settings/model", { scope: "nope" });
  assert.equal(bad.code, 400);
  assert.equal(bad.headers["cache-control"], NO_STORE);
  const wrong = await call("GET", "/api/settings/global-key", {});
  assert.equal(wrong.code, 405);
  assert.equal(wrong.headers.allow, "POST");
  assert.equal(wrong.headers["cache-control"], NO_STORE);
});

test("apiKey validation: spaces/control/oversize rejected, never echoed or stored", async () => {
  const { store, call } = harness({ env: { BEAST_VAULT_SECRET: "vault-secret-for-test" } });
  for (const apiKey of ["short", "has spaces in it ok", "x".repeat(4097), "valid-looking\u0001key123", 12345]) {
    const r = await call("POST", "/api/settings/global-key", { apiKey });
    assert.equal(r.code, 400, String(apiKey).slice(0, 20));
    if (String(apiKey).length >= 10)
      assert.ok(!JSON.stringify(r.obj).includes(String(apiKey).slice(0, 30)), "key not echoed");
  }
  assert.equal(store.data.settings.globalKeyCipher, undefined);
  const ok = await call("POST", "/api/settings/global-key", { apiKey: "fake-key-1234567890" });
  assert.equal(ok.code, 200);
  assert.equal(ok.obj.hint, "••••7890");
  assert.ok(!JSON.stringify(ok.obj).includes("fake-key"), "full key never returned");
  assert.equal(ok.headers["cache-control"], NO_STORE);
});

test("reflected factory/skill input is redacted and length-capped", async () => {
  const { call } = harness();
  const secret = "AIza" + "A".repeat(30);
  const r = await call("POST", "/api/settings/agent-key", { factory: secret, apiKey: "fake-key-1234567890" });
  assert.equal(r.code, 400);
  assert.ok(!r.obj.error.includes(secret), "secret-shaped factory not reflected");
  const long = await call("POST", "/api/skills/state", { state: "adopted", factory: "code", skillName: "y".repeat(500) });
  assert.equal(long.code, 400);
  assert.ok(long.obj.error.length < 300);
  const unknown = await call("POST", "/api/skills/state", { state: "adopted", factory: "code", skillName: secret });
  assert.equal(unknown.code, 400);
  assert.ok(!unknown.obj.error.includes(secret));
});

test("skillStates duplicates converge instead of multiplying", async () => {
  const rows = [
    { id: "a", factory: "code", skillName: "real-skill", state: "shelf" },
    { id: "b", factory: "code", skillName: "real-skill", state: "vetting" },
  ];
  const { call } = harness({ skillStates: rows });
  const r = await call("POST", "/api/skills/state", { state: "adopted", factory: "code", skillName: "real-skill" });
  assert.equal(r.code, 200);
  assert.deepEqual(rows.map((x) => x.state), ["adopted", "adopted"]);
});

test("voice notes: empty/mismatched rejected, total cap, UUID id, GET allowlist", async () => {
  const big = "data:audio/webm;base64," + "A".repeat(2_999_990);
  const missions = {
    m1: { id: "m1", voiceNotes: [{ id: "old", dataUrl: big, transcript: "t" }, { id: "old2", dataUrl: big, transcript: "t" }] },
    m2: { id: "m2", voiceNotes: [{ id: "n1", at: "2026-01-01", mime: "audio/webm", durationSec: 3, transcript: "hi", dataUrl: "data:audio/webm;base64,AAAA", apiKey: "should-not-leak" }] },
  };
  const { store, call } = harness({ missions });
  assert.equal((await call("POST", "/api/missions/m2/voice-notes", {})).code, 400, "empty note");
  assert.equal((await call("POST", "/api/missions/m2/voice-notes",
    { mime: "audio/ogg", dataUrl: "data:audio/webm;base64,AAAA" })).code, 400, "mime mismatch");
  assert.equal((await call("POST", "/api/missions/m2/voice-notes",
    { transcript: 42 })).code, 400, "transcript type");
  assert.equal((await call("POST", "/api/missions/m1/voice-notes",
    { dataUrl: "data:audio/webm;base64,AAAA" })).code, 409, "total storage cap");
  const ok = await call("POST", "/api/missions/m2/voice-notes",
    { mime: "audio/webm", durationSec: 2, transcript: "hello", dataUrl: "data:audio/webm;base64,AAAA" });
  assert.equal(ok.code, 201);
  assert.match(ok.obj.note.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(ok.obj.note.dataUrl, undefined, "audio not echoed on create");
  const got = await call("GET", "/api/missions/m2/voice-notes/n1", {});
  assert.equal(got.code, 200);
  assert.equal(got.obj.note.apiKey, undefined, "stored extra fields not returned");
  assert.equal(got.headers["cache-control"], NO_STORE);
  assert.ok(store._missions.m2.voiceNotes.length === 2);
});

test("whatsapp poll timeoutSec validated and clamped to 25s", async () => {
  let seenUrl = null;
  const fetchImpl = async (url) => { seenUrl = url; return { status: 409, ok: false, json: async () => ({}) }; };
  const { call } = harness({ env: { WHATSAPP_AGENT_API_KEY: "fake-agent-key-1234" }, fetchImpl });
  assert.equal((await call("POST", "/api/whatsapp/agent/poll", { timeoutSec: "soon" })).code, 400);
  assert.equal((await call("POST", "/api/whatsapp/agent/poll", { timeoutSec: true })).code, 400);
  const r = await call("POST", "/api/whatsapp/agent/poll", { timeoutSec: 99999 });
  assert.equal(r.code, 200);
  assert.match(seenUrl, /timeout=25\b/, "huge timeout clamped before fetch");
  assert.equal(r.headers["cache-control"], NO_STORE);
});
