// Bugfix3 agent 4/12 — WhatsApp webhook (routes-whatsapp.js + src/whatsapp.js shim).
// H4: signature check must reject null/undefined (fail closed, sig === true only).
// H5: ack-fast 202 must not lose a dedupe-claimed message on serverless freeze
//     (durable inbox record flushed before ack + stale-inbox recovery drive).
// Unsigned webhook refusal in production (dev flag is the only bypass).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Store } from "../src/db.js";
import { createApp } from "../src/server.js";

const AWAIS = "923001234567";
const SECRET = "s3cret";
const payload = (from, text, id = "wamid.1") => ({ entry: [{ changes: [{ value: { messages: [{ from, id, type: "text", text: { body: text }, timestamp: "1766700000" }] } }] }] });
const statusPayload = () => ({ entry: [{ changes: [{ value: { statuses: [{ id: "wamid.out", status: "delivered" }] } }] }] });
const sign = (body, secret = SECRET) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(50); }
  return fn();
}
async function serve(env, fetchImpl) {
  const store = new Store(null);
  const { server, engine } = createApp({ store, env, fetchImpl });
  await new Promise((r) => server.listen(0, r));
  return { store, engine, base: `http://127.0.0.1:${server.address().port}`,
    close: () => { server.closeAllConnections?.(); server.close(); } };
}
const post = (app, body, headers = {}) => fetch(`${app.base}/api/whatsapp/webhook`,
  { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
const signedPost = (app, obj, secret = SECRET) => {
  const body = JSON.stringify(obj);
  return post(app, body, { "x-hub-signature-256": sign(body, secret) });
};
const inbox = (store) => store.all("idempotencyKeys", (r) => r.scope === "whatsapp-inbox");

test("bugfix3-04 H4: secret set -> only sig===true passes (missing/malformed/wrong header 401)", async () => {
  const app = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_APP_SECRET: SECRET, WHATSAPP_ALLOWED_NUMBERS: AWAIS });
  try {
    const body = JSON.stringify(payload(AWAIS, "task code: spoofed"));
    assert.equal((await post(app, body)).status, 401, "missing signature header rejected");
    assert.equal((await post(app, body, { "x-hub-signature-256": "sha256=deadbeef" })).status, 401, "malformed header rejected");
    assert.equal((await post(app, body, { "x-hub-signature-256": sign(body, "wrong") })).status, 401, "wrong secret rejected");
    assert.equal((await post(app, body, { "x-hub-signature-256": "" })).status, 401, "empty header rejected");
    assert.equal(app.store.all("missions").length, 0, "no spoofed command ran");
    assert.equal(inbox(app.store).length, 0, "no inbox record for rejected webhooks");
    const ok = await signedPost(app, payload(AWAIS, "madad", "wamid.ok"));
    assert.equal(ok.status, 200);
    assert.equal(app.store.all("whatsappMessages")[0].signatureVerified, true);
  } finally { app.close(); }
});

test("bugfix3-04: unsigned refused in prod even with dev flag; dev flag works outside prod", async () => {
  const body = JSON.stringify(payload(AWAIS, "madad"));
  for (const prodEnv of [{ VERCEL: "1" }, { NODE_ENV: "production" }]) {
    const app = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1", WHATSAPP_ALLOWED_NUMBERS: AWAIS, ...prodEnv });
    try {
      const r = await post(app, body);
      assert.equal(r.status, 503, `unsigned refused in prod ${JSON.stringify(prodEnv)}`);
      assert.match((await r.json()).error, /refused in production/);
      assert.equal(app.store.all("whatsappMessages").length, 0);
    } finally { app.close(); }
  }
  // Whitespace-only secret is not a secret: prod + dev flag still refused.
  const ws = await serve({ BEAST_ACCESS_KEY: "k", VERCEL: "1", WHATSAPP_APP_SECRET: "   ", WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1", WHATSAPP_ALLOWED_NUMBERS: AWAIS });
  try { assert.equal((await post(ws, body)).status, 503); } finally { ws.close(); }
  // No secret, no flag: refused everywhere.
  const bare = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_ALLOWED_NUMBERS: AWAIS });
  try { assert.equal((await post(bare, body)).status, 503); } finally { bare.close(); }
  // Dev flag outside prod: allowed, signatureVerified honestly null.
  const dev = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1", WHATSAPP_ALLOWED_NUMBERS: AWAIS });
  try {
    const r = await post(dev, body);
    assert.equal(r.status, 200);
    assert.equal(dev.store.all("whatsappMessages")[0].signatureVerified, null);
  } finally { dev.close(); }
  // Secret pasted with surrounding whitespace still verifies against the trimmed secret.
  const padded = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_APP_SECRET: `  ${SECRET}\n`, WHATSAPP_ALLOWED_NUMBERS: AWAIS });
  try { assert.equal((await signedPost(padded, payload(AWAIS, "madad"))).status, 200); } finally { padded.close(); }
});

test("bugfix3-04 H5: inbox record persisted before processing, done after; duplicate delivery no-ops", async () => {
  const app = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_APP_SECRET: SECRET, WHATSAPP_ALLOWED_NUMBERS: AWAIS });
  try {
    const obj = payload(AWAIS, "task code: inbox wala kaam", "wamid.inbox1");
    const r = await signedPost(app, obj);
    assert.equal(r.status, 200);
    assert.equal(app.store.all("missions").length, 1);
    assert.equal(inbox(app.store).length, 1);
    assert.equal(inbox(app.store)[0].status, "done");
    assert.deepEqual(inbox(app.store)[0].inboxMessages, [], "message copy cleared once done");
    const dup = await signedPost(app, obj);
    assert.equal(dup.status, 200);
    assert.equal((await dup.json()).results[0].duplicate, true);
    assert.equal(app.store.all("missions").length, 1, "command never runs twice");
    assert.equal(inbox(app.store).length, 1, "duplicate delivery reuses the inbox record");
  } finally { app.close(); }
});

test("bugfix3-04 H5: inbox flush failure -> 503 before any claim; Meta retry then succeeds", async () => {
  const app = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_APP_SECRET: SECRET, WHATSAPP_ALLOWED_NUMBERS: AWAIS });
  try {
    const obj = payload(AWAIS, "task code: retry wala kaam", "wamid.retry1");
    const realFlush = app.store.flush.bind(app.store);
    app.store.flush = async () => { throw new Error("Postgres unreachable"); };
    const r = await signedPost(app, obj);
    assert.equal(r.status, 503, "not acked when the inbox record is not durable");
    assert.equal(app.store.all("missions").length, 0, "command not run");
    assert.equal(app.store.all("whatsappDedupe").length, 0, "wamid not claimed, retry stays processable");
    app.store.flush = realFlush;
    const retry = await signedPost(app, obj);
    assert.equal(retry.status, 200);
    assert.equal(app.store.all("missions").length, 1);
    assert.equal(inbox(app.store)[0].status, "done");
    assert.equal(inbox(app.store)[0].attempts, 2);
  } finally { app.close(); }
});

test("bugfix3-04 H5: ack-fast 202 leaves a pending inbox record until background work completes", async () => {
  const slowFetch = async () => { await sleep(3400); return { ok: true, json: async () => ({ messages: [{ id: "wamid.out1" }] }) }; };
  const app = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_APP_SECRET: SECRET, WHATSAPP_ALLOWED_NUMBERS: AWAIS,
    WHATSAPP_TOKEN: "tok", WHATSAPP_PHONE_NUMBER_ID: "12345" }, slowFetch);
  try {
    const r = await signedPost(app, payload(AWAIS, "task code: slow reply kaam", "wamid.slow1"));
    assert.equal(r.status, 202, "ack-fast preserved for slow commands");
    assert.equal(inbox(app.store)[0].status, "pending", "durable pending record exists at ack time (freeze-safe)");
    assert.equal(inbox(app.store)[0].inboxMessages[0].id, "wamid.slow1");
    assert.ok(await until(() => inbox(app.store)[0].status === "done"), "background completion marks inbox done");
    assert.equal(app.store.all("missions").length, 1);
    assert.equal(app.store.all("whatsappOutbox")[0].status, "sent");
  } finally { app.close(); }
});

test("bugfix3-04 H5: stale pending inbox (frozen ack-fast) is recovered by a later verified webhook", async () => {
  const app = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_APP_SECRET: SECRET, WHATSAPP_ALLOWED_NUMBERS: AWAIS });
  try {
    // Simulate the freeze: inbox pending + wamid dedupe claimed-pending,
    // both 10 minutes old, command never ran.
    const old = new Date(Date.now() - 600_000).toISOString();
    app.store.insert("idempotencyKeys", { key: "sha256:lost", scope: "whatsapp-inbox", status: "pending",
      claimedAt: old, attempts: 1, signatureVerified: true,
      inboxMessages: [{ from: AWAIS, id: "wamid.lost1", text: "task code: khoya hua kaam", timestamp: "1766700000" }] });
    app.store.insert("whatsappDedupe", { key: "cloud:wamid.lost1", state: "pending", claimedAt: old,
      expiresAt: new Date(Date.now() + 86400_000).toISOString() });
    // A delivery-status POST (no new command) drives recovery.
    const r = await signedPost(app, statusPayload());
    assert.equal(r.status, 200);
    assert.ok(await until(() => inbox(app.store)[0].status === "done"), "stale inbox recovered, not lost");
    assert.equal(app.store.all("missions").length, 1, "recovered command ran exactly once");
    assert.equal(app.store.all("whatsappDedupe")[0].state, "done");
    assert.ok(app.store.all("whatsappOutbox").length >= 1, "reply recorded");
  } finally { app.close(); }
});

test("bugfix3-04 H5: fresh pending inbox is NOT re-driven (original may still be running)", async () => {
  const app = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_APP_SECRET: SECRET, WHATSAPP_ALLOWED_NUMBERS: AWAIS });
  try {
    app.store.insert("idempotencyKeys", { key: "sha256:fresh", scope: "whatsapp-inbox", status: "pending",
      claimedAt: new Date().toISOString(), attempts: 1, signatureVerified: true,
      inboxMessages: [{ from: AWAIS, id: "wamid.fresh1", text: "task code: abhi chal raha", timestamp: "1766700000" }] });
    assert.equal((await signedPost(app, statusPayload())).status, 200);
    await sleep(400);
    assert.equal(app.store.all("missions").length, 0);
    assert.equal(inbox(app.store)[0].status, "pending");
  } finally { app.close(); }
});

test("bugfix3-04 H5: degraded storage disables ack-fast (response waits for completion)", async () => {
  const slowFetch = async () => { await sleep(3400); return { ok: true, json: async () => ({ messages: [{ id: "wamid.out2" }] }) }; };
  const app = await serve({ BEAST_ACCESS_KEY: "k", WHATSAPP_APP_SECRET: SECRET, WHATSAPP_ALLOWED_NUMBERS: AWAIS,
    WHATSAPP_TOKEN: "tok", WHATSAPP_PHONE_NUMBER_ID: "12345" }, slowFetch);
  try {
    app.store.degraded = true; // fallback-snapshot-only persistence
    const r = await signedPost(app, payload(AWAIS, "task code: degraded kaam", "wamid.deg1"));
    assert.equal(r.status, 200, "no 202 ack into non-durable storage");
    assert.equal(inbox(app.store)[0].status, "done");
    assert.equal(app.store.all("missions").length, 1);
  } finally { app.close(); }
});
