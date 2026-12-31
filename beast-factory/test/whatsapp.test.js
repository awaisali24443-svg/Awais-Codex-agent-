// Fix #4 WhatsApp front door tests (2026-12-26): webhook verify/signature,
// allowlist, deterministic commands, honest outbox, mission notifications.
// No live Meta calls: fetch is faked, env is test-only.
import { test } from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Store } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { createApp } from "../src/server.js";
import { verifySignature, parseWebhook, handleCommand, sendWhatsAppText, notifyMissionEvent, processInbound, whatsappConfig, maskNumber } from "../src/whatsapp.js";

const AWAIS = "923001234567";
const payload = (from, text, id = "wamid.1") => ({ entry: [{ changes: [{ value: { messages: [{ from, id, type: "text", text: { body: text }, timestamp: "1766700000" }] } }] }] });
const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };
async function serve(env, fetchImpl) {
  const store = new Store(null);
  const { server, engine } = createApp({ store, env, fetchImpl });
  await new Promise((r) => server.listen(0, r));
  return { store, engine, base: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections?.(); server.close(); } };
}

test("whatsapp: signature verify (valid, invalid, unset=honest null)", () => {
  const raw = Buffer.from('{"a":1}');
  const sig = "sha256=" + createHmac("sha256", "secret").update(raw).digest("hex");
  assert.equal(verifySignature(raw, sig, "secret"), true);
  assert.equal(verifySignature(raw, sig, "wrong"), false);
  assert.equal(verifySignature(raw, "sha256=deadbeef", "secret"), false);
  assert.equal(verifySignature(raw, sig, ""), null);
});

test("whatsapp: parse ignores statuses and non-text", () => {
  const p = { entry: [{ changes: [{ value: {
    messages: [{ from: AWAIS, id: "w1", type: "text", text: { body: "status" } }, { from: AWAIS, id: "w2", type: "image" }],
    statuses: [{ id: "w0", status: "delivered" }],
  } }] }] };
  const { messages, ignored } = parseWebhook(p);
  assert.equal(messages.length, 1); assert.equal(messages[0].text, "status"); assert.equal(ignored, 2);
  assert.deepEqual(parseWebhook({}), { messages: [], ignored: 0 });
});

test("whatsapp: webhook GET challenge + honest unconfigured 503", async () => {
  const a = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_VERIFY_TOKEN: "vtok" });
  let r = await fetch(`${a.base}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=vtok&hub.challenge=12345`);
  assert.equal(r.status, 200); assert.equal(await r.text(), "12345");
  r = await fetch(`${a.base}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=12345`);
  assert.equal(r.status, 403);
  a.close();
  const b = await serve({ BEAST_ACCESS_KEY: "k" });
  r = await fetch(`${b.base}/api/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=x&hub.challenge=1`);
  assert.equal(r.status, 503); assert.match((await r.json()).error, /WHATSAPP_VERIFY_TOKEN/);
  b.close();
});

test("whatsapp: webhook POST bad signature 401; good signature routes command", async () => {
  const env = { BEAST_ACCESS_KEY: "k", WHATSAPP_APP_SECRET: "s3cret", WHATSAPP_ALLOWED_NUMBERS: AWAIS };
  const app = await serve(env);
  const body = JSON.stringify(payload(AWAIS, "madad"));
  let r = await fetch(`${app.base}/api/whatsapp/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=" + "0".repeat(64) }, body });
  assert.equal(r.status, 401);
  const sig = "sha256=" + createHmac("sha256", "s3cret").update(body).digest("hex");
  r = await fetch(`${app.base}/api/whatsapp/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": sig }, body });
  assert.equal(r.status, 200);
  const j = await r.json(); assert.equal(j.processed, 1); assert.equal(j.results[0].allowed, true);
  // No token configured: reply recorded not-configured, never fake-sent.
  assert.equal(j.results[0].replyStatus, "not-configured");
  assert.equal(app.store.all("whatsappOutbox")[0].status, "not-configured");
  app.close();
});

test("whatsapp: allowlist empty = nobody; stranger dropped without reply, no data", async () => {
  const { store, engine } = fresh();
  engine.createMission({ factory: "code", title: "Secret client work", objective: "x" });
  let r = await processInbound(engine, payload(AWAIS, "status"), { env: {} });
  assert.equal(r.results[0].allowed, false);
  assert.equal(r.results[0].dropped, true);
  assert.equal(store.all("whatsappOutbox").length, 0, "no reply to non-allowlisted sender");
  r = await processInbound(engine, payload("14155550100", "status", "wamid.2"), { env: { WHATSAPP_ALLOWED_NUMBERS: AWAIS } });
  assert.equal(r.results[0].allowed, false);
  assert.equal(r.results[0].dropped, true);
  assert.equal(store.all("whatsappOutbox").length, 0, "stranger gets silence, no data");
});

test("whatsapp: commands status/quota/factories/task (EN + Roman Urdu), zero quota", async () => {
  const { store, engine } = fresh();
  const env = { WHATSAPP_ALLOWED_NUMBERS: AWAIS };
  assert.match(await handleCommand(engine, "hal", { env }), /WAIS Studio: 0 missions/);
  assert.match(await handleCommand(engine, "quota", { env }), /Deep: 0\/100/);
  assert.match(await handleCommand(engine, "factories", { env }), /code — Code Factory/);
  const reply = await handleCommand(engine, "task code: clinic app ka login banao", { env });
  assert.match(reply, /Mission ban gaya \[code\]/);
  assert.equal(store.all("missions").length, 1);
  assert.equal(store.all("missions")[0].status, "queued");
  assert.match(await handleCommand(engine, "status code", { env }), /clinic app ka login/);
  assert.match(await handleCommand(engine, "task xyz: kuch", { env }), /Factory samajh nahi aayi/);
  assert.match(await handleCommand(engine, "blabla", { env }), /samajh nahi aaya/);
  assert.equal(store.all("quotaLedger").length, 0, "commands spend no quota");
});

test("whatsapp: run command executes via runNext and reports honestly", async () => {
  const { store, engine } = fresh();
  const env = { WHATSAPP_ALLOWED_NUMBERS: AWAIS, BEAST_MOCK: "1" };
  const { runNext } = await import("../src/workers.js");
  assert.match(await handleCommand(engine, "chalao code", { env, runNextImpl: runNext }), /koi queued mission nahi/);
  await handleCommand(engine, "task research: market check", { env });
  const reply = await handleCommand(engine, "run research", { env, runNextImpl: runNext });
  assert.match(reply, /verify mein hai/);
  assert.equal(store.all("missions")[0].status, "verify");
  assert.equal(store.all("missions")[0].requestCount, 1);
});

test("whatsapp: duplicate webhook message id never runs twice", async () => {
  const { store, engine } = fresh();
  const env = { WHATSAPP_ALLOWED_NUMBERS: AWAIS };
  await processInbound(engine, payload(AWAIS, "task code: aik kaam", "wamid.dup"), { env });
  const r = await processInbound(engine, payload(AWAIS, "task code: aik kaam", "wamid.dup"), { env });
  assert.equal(r.results[0].duplicate, true);
  assert.equal(store.all("missions").length, 1);
});

test("whatsapp: outbox send via Graph (faked) + failure recorded, token redacted", async () => {
  const { store } = fresh();
  const env = { WHATSAPP_TOKEN: "tok-secret", WHATSAPP_PHONE_NUMBER_ID: "12345", WHATSAPP_ALLOWED_NUMBERS: AWAIS };
  let seen = null;
  const okFetch = async (url, opts) => { seen = { url, opts }; return { ok: true, json: async () => ({ messages: [{ id: "wamid.out" }] }) }; };
  const rec = await sendWhatsAppText(store, { to: AWAIS, text: "salam", env, fetchImpl: okFetch });
  assert.equal(rec.status, "sent"); assert.equal(rec.waMessageId, "wamid.out");
  assert.match(seen.url, /graph\.facebook\.com\/v21\.0\/12345\/messages/);
  assert.equal(JSON.parse(seen.opts.body).text.body, "salam");
  const badFetch = async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "bad token tok-secret" } }) });
  const rec2 = await sendWhatsAppText(store, { to: AWAIS, text: "salam", env, fetchImpl: badFetch });
  assert.equal(rec2.status, "failed");
  assert.doesNotMatch(rec2.error, /tok-secret/);
});

test("whatsapp: mission done/blocked notifications queued once, deduped", async () => {
  const { store, engine } = fresh();
  const env = { WHATSAPP_ALLOWED_NUMBERS: AWAIS }; // no token: not-configured, still recorded
  const { mission } = engine.createMission({ factory: "code", title: "Notify me", objective: "x" });
  const m = store.get("missions", mission.id);
  const out = await notifyMissionEvent(store, { ...m, status: "blocked", blockedReason: "key missing" }, "blocked", { env });
  assert.equal(out.length, 1); assert.equal(out[0].status, "not-configured"); assert.match(out[0].text, /Notify me/);
  const again = await notifyMissionEvent(store, { ...m, status: "blocked", blockedReason: "key missing" }, "blocked", { env });
  assert.equal(again.length, 0, "same event never double-notifies");
  assert.deepEqual(await notifyMissionEvent(store, m, "done", { env: {} }), [], "no allowlist = nobody notified");
});

test("whatsapp: server transition hook notifies on verify-done via API", async () => {
  const env = { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", WHATSAPP_ALLOWED_NUMBERS: AWAIS };
  const app = await serve(env);
  try {
  const H = { "content-type": "application/json", "x-access-key": "k" };
  await fetch(`${app.base}/api/missions`, { method: "POST", headers: H, body: JSON.stringify({ factory: "research", title: "WA notify", objective: "x" }) });
  await fetch(`${app.base}/api/run-next`, { method: "POST", headers: H, body: JSON.stringify({ factory: "research" }) });
  const id = app.store.all("missions")[0].id;
  const r = await fetch(`${app.base}/api/missions/${id}/verify`, { method: "POST", headers: H, body: JSON.stringify({ pass: true }) });
  assert.equal(r.status, 200);
  const out = app.store.all("whatsappOutbox", (o) => o.kind === "mission-done");
  assert.equal(out.length, 1); assert.match(out[0].text, /WA notify/);
  // Panel state: masked numbers, missing env names, no secret values.
  const st = await (await fetch(`${app.base}/api/state`, { headers: H })).json();
  assert.equal(st.whatsapp.configured, false);
  assert.ok(st.whatsapp.missing.includes("WHATSAPP_TOKEN"));
  assert.equal(st.whatsapp.recentOutbox[0].to, maskNumber(AWAIS));
  assert.doesNotMatch(JSON.stringify(st.whatsapp), new RegExp(AWAIS));
  } finally { app.close(); } // a failed assert must not leak the listening server (hung the whole test file)
});

test("whatsapp: config honesty + no UI panel on clean front", async () => {
  assert.equal(whatsappConfig({}).configured, false);
  assert.deepEqual(whatsappConfig({}).missing.length, 5);
  assert.equal(whatsappConfig({ WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_NUMBER_ID: "1", WHATSAPP_ALLOWED_NUMBERS: AWAIS }).configured, true);
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  const js = readAppJs();
  // Clean front: no WhatsApp settings panel clutter. Backend config
  // honesty above (missing names, no secret values in state) stands;
  // whatsappPanelState remains an API/state surface, not a UI panel.
  assert.ok(!html.includes("whatsappPanel"), "no WhatsApp panel in clean front");
  assert.ok(!js.includes("renderWhatsApp"), "no WhatsApp panel renderer");
});
