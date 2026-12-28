// WhatsApp Personal Agents API tests (2026-12-26): reported shape, fake
// fetch only — no live calls, test key never real.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { createApp } from "../src/server.js";
import { pollWhatsAppAgent, parseAgentUpdates, resolveAgentKey } from "../src/whatsapp.js";

const KEY = "wa-agent-test-key-1234";
const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };
const jsonRes = (status, obj) => ({ status, ok: status < 300, json: async () => obj });

test("agent: poll -> command -> quoted reply, logged channel agent", async () => {
  const { store, engine } = fresh();
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.includes("/updates")) return jsonRes(200, { updates: [{ id: "u1", message: { id: "m1", type: "text", text: "task code: clinic app banao" } }] });
    if (url.includes("/messages")) return jsonRes(200, { id: "sent1" });
    throw new Error("unexpected " + url);
  };
  const r = await pollWhatsAppAgent(engine, { env: { WHATSAPP_AGENT_API_KEY: KEY }, fetchImpl, timeoutSec: 99 });
  assert.equal(r.ok, true); assert.equal(r.updates, 1);
  assert.match(calls[0].url, /api\.whatsapp\.com\/agent\/v1\/updates\?timeout=25/); // capped
  assert.equal(calls[0].opts.headers.authorization, `Bearer ${KEY}`);
  const sent = JSON.parse(calls[1].opts.body);
  assert.match(sent.text, /Mission ban gaya \[code\]/); assert.equal(sent.quoted_message_id, "m1");
  assert.equal(store.all("missions").length, 1);
  assert.equal(store.all("whatsappMessages")[0].channel, "agent");
  assert.equal(store.all("whatsappOutbox")[0].channel, "agent");
  assert.equal(store.all("whatsappOutbox")[0].status, "sent");
  assert.ok(!JSON.stringify(store.data).includes(KEY));
});

test("agent: dedupe — same update never runs twice", async () => {
  const { store, engine } = fresh();
  let sends = 0;
  const fetchImpl = async (url) => url.includes("/updates")
    ? jsonRes(200, { updates: [{ id: "u1", type: "text", text: "status" }] })
    : (sends++, jsonRes(200, { id: "s" }));
  const env = { WHATSAPP_AGENT_API_KEY: KEY };
  await pollWhatsAppAgent(engine, { env, fetchImpl, timeoutSec: 0 });
  const r2 = await pollWhatsAppAgent(engine, { env, fetchImpl, timeoutSec: 0 });
  assert.equal(r2.results[0].duplicate, true); assert.equal(sends, 1);
  assert.equal(store.all("whatsappMessages").length, 1);
});

test("agent: 409 already-polling is not an error state", async () => {
  const { store, engine } = fresh();
  const r = await pollWhatsAppAgent(engine, { env: { WHATSAPP_AGENT_API_KEY: KEY }, timeoutSec: 0,
    fetchImpl: async () => jsonRes(409, { error: { message: "poll in progress" } }) });
  assert.equal(r.ok, false); assert.equal(r.reason, "already-polling");
  assert.equal(store.data.settings.whatsappAgentState.blocked, undefined);
});

test("agent: 401 stores blocked regenerate state; success clears it", async () => {
  const { store, engine } = fresh();
  const env = { WHATSAPP_AGENT_API_KEY: KEY };
  let r = await pollWhatsAppAgent(engine, { env, timeoutSec: 0, fetchImpl: async () => jsonRes(401, {}) });
  assert.equal(r.reason, "agent_auth_failed"); assert.match(r.detail, /regenerate/);
  assert.ok(store.data.settings.whatsappAgentState.blocked);
  r = await pollWhatsAppAgent(engine, { env, timeoutSec: 0, fetchImpl: async () => jsonRes(200, { updates: [] }) });
  assert.equal(r.ok, true); assert.equal(store.data.settings.whatsappAgentState.blocked, null);
});

test("agent: non-text gets honest text-only reply once", async () => {
  const { engine } = fresh();
  const sent = [];
  const fetchImpl = async (url, opts) => url.includes("/updates")
    ? jsonRes(200, { updates: [{ id: "v1", type: "audio", voice: true }] })
    : (sent.push(JSON.parse(opts.body).text), jsonRes(200, {}));
  const r = await pollWhatsAppAgent(engine, { env: { WHATSAPP_AGENT_API_KEY: KEY }, fetchImpl, timeoutSec: 0 });
  assert.equal(r.ok, true); assert.match(sent[0], /sirf text commands/);
});

test("agent: no key honest; parse shapes", async () => {
  const { engine } = fresh();
  const r = await pollWhatsAppAgent(engine, { env: {}, fetchImpl: async () => { throw new Error("must not fetch"); } });
  assert.equal(r.reason, "agent_key_not_configured");
  assert.deepEqual(parseAgentUpdates({ updates: [{ update_id: "a", text: { body: "hal" } }] })[0],
    { id: "a", timestamp: null, type: "text", text: "hal", from: "creator" });
});

test("agent: key paste encrypted+masked, clear, poll endpoint open", async () => {
  const store = new Store(null);
  const env = { BEAST_ACCESS_KEY: "k", BEAST_VAULT_SECRET: "vault-secret-test" };
  const { server } = createApp({ store, env, fetchImpl: async (url) =>
    url.includes("/updates") ? jsonRes(200, { updates: [] }) : jsonRes(200, {}) });
  await new Promise((res) => server.listen(0, res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { "content-type": "application/json", "x-access-key": "k" };
  let r = await fetch(`${base}/api/whatsapp/agent/poll`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.notEqual(r.status, 401, "open access: poll not auth-gated"); await r.text();
  r = await fetch(`${base}/api/settings/whatsapp-agent-key`, { method: "POST", headers: H, body: JSON.stringify({ apiKey: KEY }) });
  const j = await r.json(); assert.equal(j.hint, "••••1234"); assert.ok(!JSON.stringify(j).includes(KEY));
  assert.ok(store.data.settings.whatsappAgentKeyCipher && !store.data.settings.whatsappAgentKeyCipher.includes(KEY));
  assert.equal(resolveAgentKey(store, env).key, KEY); assert.equal(resolveAgentKey(store, env).source, "vault");
  r = await fetch(`${base}/api/state`, { headers: H });
  const state = await r.json();
  assert.equal(state.whatsapp.agent.configured, true); assert.equal(state.whatsapp.agent.keyHint, "••••1234");
  assert.ok(!JSON.stringify(state).includes(KEY));
  r = await fetch(`${base}/api/whatsapp/agent/poll`, { method: "POST", headers: H, body: JSON.stringify({ timeoutSec: 0 }) });
  assert.equal((await r.json()).ok, true);
  r = await fetch(`${base}/api/settings/whatsapp-agent-key/clear`, { method: "POST", headers: H, body: "{}" });
  assert.equal(r.status, 200); assert.equal(resolveAgentKey(store, env).key, null);
  server.close();
});
