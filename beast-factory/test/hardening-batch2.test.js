// Backend hardening cycle 2 (2026-12-27): rate/concurrency limits,
// boilerplate lockout+caps, headers, unified redactSecrets, WhatsApp
// poll cap + base/graph validation, catalogue split, bounded auto-QA
// team trigger, store growth metrics. Fake fetch only, fake key shapes.
import test from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { runMission } from "../modules/workers/backend.js";
import { redactSecrets, createRateLimiter } from "../modules/security/backend.js";
import { whatsappConfig, validateAgentBase, pollWhatsAppAgent, notifyMissionEvent } from "../modules/whatsapp/backend.js";
import { createBoilerplateServer, MAX_TENANTS, MAX_RECORDS_PER_TENANT } from "../boilerplate/server.js";
import { createApp } from "../src/server.js";

async function serve(env, store = new Store(null), fetchImpl) {
  const app = createApp({ store, env, fetchImpl });
  await new Promise((r) => app.server.listen(0, r));
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}`, close: () => app.server.close() };
}
const H = { "x-access-key": "k", "content-type": "application/json" };
const post = (base, path, body = {}, headers = H) =>
  fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });

// ---- 1. rate / concurrency limits ------------------------------------------
test("hardening2-1: token bucket refills; run-next 429 + retry-after after cap; push bucket separate", async () => {
  let t = 0;
  const lim = createRateLimiter({ capacity: 2, windowMs: 60_000, now: () => t });
  assert.equal(lim.take("ip").ok, true); assert.equal(lim.take("ip").ok, true);
  const denied = lim.take("ip");
  assert.equal(denied.ok, false); assert.equal(denied.retryAfterSec, 30);
  t += 30_000; assert.equal(lim.take("ip").ok, true, "one token refilled after 30s");
  assert.equal(lim.take("other-ip").ok, true, "buckets are per key");

  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1",
    BEAST_RATE_LIMIT_RUN_PER_MIN: "3", BEAST_RATE_LIMIT_PUSH_PER_MIN: "2" });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await post(app.base, "/api/run-next")).status, 200);
    const r = await post(app.base, "/api/run-next");
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get("retry-after")) >= 1, "Retry-After header present");
    const j = await r.json();
    assert.match(j.error, /rate limit: run operations are capped at 3\/min/);
    assert.ok(j.retryAfterSec >= 1);
    // Push has its own bucket: still allowed (404 project, not 429) twice.
    assert.notEqual((await post(app.base, "/api/projects/nope/github-push", { dryRun: true })).status, 429);
    assert.notEqual((await post(app.base, "/api/projects/nope/github-push", { dryRun: true })).status, 429);
    assert.equal((await post(app.base, "/api/projects/nope/github-push", { dryRun: true })).status, 429);
    // Login required: no key = 401 before the limiter (auth first).
    assert.equal((await post(app.base, "/api/run-next", {}, { "content-type": "application/json" })).status, 401, "no login refused");
  } finally { app.close(); }
});

test("hardening2-1b: concurrency cap — second expensive op from same IP gets honest 429", async () => {
  const slowFetch = async () => {
    await new Promise((r) => setTimeout(r, 400));
    return { ok: true, status: 200, json: async () => ({ updates: [] }) };
  };
  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1",
    WHATSAPP_AGENT_API_KEY: "agent-key-fake-123456", BEAST_RATE_LIMIT_MAX_CONCURRENT: "1" },
    new Store(null), slowFetch);
  try {
    const first = post(app.base, "/api/whatsapp/agent/poll", { timeoutSec: 0 });
    await new Promise((r) => setTimeout(r, 80)); // first is in flight
    const second = await post(app.base, "/api/whatsapp/agent/poll", { timeoutSec: 0 });
    assert.equal(second.status, 429);
    assert.match((await second.json()).error, /already running/);
    assert.equal((await first).status, 200);
    // Slot released after finish: next poll works again.
    assert.equal((await post(app.base, "/api/whatsapp/agent/poll", { timeoutSec: 0 })).status, 200);
  } finally { app.close(); }
});

// ---- 2. boilerplate ---------------------------------------------------------
test("hardening2-2: boilerplate lockout, caps, no-store, hash-compare behaviour", async () => {
  const srv = createBoilerplateServer({ env: { APP_ACCESS_KEY: "bp-key" } });
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const ok = await fetch(base + "/api/billing/status", { headers: { "x-access-key": "bp-key" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("cache-control"), "no-store");
    assert.equal(ok.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.match(ok.headers.get("permissions-policy"), /microphone=\(self\)/);
    assert.equal(ok.headers.get("strict-transport-security"), null, "no HSTS on plain http dev");
    for (let i = 0; i < 10; i++)
      assert.equal((await fetch(base + "/api/billing/status", { headers: { "x-access-key": "wrong" } })).status, 401);
    // BUGFIX 5-09 (H17): throttling applies to failures only — a correct
    // key from the same (possibly shared-NAT) IP must NOT be locked out.
    const lockedRes = await fetch(base + "/api/billing/status", { headers: { "x-access-key": "bp-key" } });
    assert.equal(lockedRes.status, 200, "correct key still works after 10 fails from same IP");
    const stillThrottled = await fetch(base + "/api/billing/status", { headers: { "x-access-key": "wrong" } });
    assert.equal(stillThrottled.status, 429, "further failures are throttled (success does not reset the bucket)");
  } finally { srv.close(); }

  // Caps via injected tenant map (no 1000 HTTP calls needed).
  const full = new Map(Array.from({ length: MAX_TENANTS }, (_, i) =>
    [`t${i}`, { name: "x", records: [], tokenHash: "00" }]));
  const srv2 = createBoilerplateServer({ env: { APP_ACCESS_KEY: "bp-key" }, tenants: full });
  await new Promise((r) => srv2.listen(0, r));
  const base2 = `http://127.0.0.1:${srv2.address().port}`;
  try {
    const r = await fetch(base2 + "/api/tenants", { method: "POST",
      headers: { "x-access-key": "bp-key", "content-type": "application/json" }, body: "{}" });
    assert.equal(r.status, 429); assert.match((await r.json()).error, /tenant cap reached \(100\)/);
  } finally { srv2.close(); }

  const { createHash } = await import("node:crypto");
  const recFull = new Map([["t1", { name: "x",
    records: Array.from({ length: MAX_RECORDS_PER_TENANT }, () => ({ id: "r" })),
    tokenHash: createHash("sha256").update("tok-1").digest("hex") }]]);
  const srv3 = createBoilerplateServer({ env: { APP_ACCESS_KEY: "bp-key" }, tenants: recFull });
  await new Promise((r) => srv3.listen(0, r));
  const base3 = `http://127.0.0.1:${srv3.address().port}`;
  try {
    const r = await fetch(base3 + "/api/records", { method: "POST",
      headers: { "x-access-key": "bp-key", "x-tenant-id": "t1", "x-tenant-token": "tok-1", "content-type": "application/json" },
      body: JSON.stringify({ a: 1 }) });
    assert.equal(r.status, 429); assert.match((await r.json()).error, /record cap reached \(1000/);
    // Bad tenant token counts toward lockout (403s, then 429).
    let last;
    for (let i = 0; i < 11; i++)
      last = await fetch(base3 + "/api/records", { headers: { "x-access-key": "bp-key", "x-tenant-id": "t1", "x-tenant-token": "bad" } });
    assert.equal(last.status, 429, "tenant-token guessing locks out");
  } finally { srv3.close(); }
});

// ---- 3. headers --------------------------------------------------------------
test("hardening2-3: HSTS only https/prod; Permissions-Policy/COOP/CORP; CSP kept", async () => {
  const local = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" });
  try {
    const r = await fetch(local.base + "/");
    assert.equal(r.headers.get("strict-transport-security"), null);
    assert.match(r.headers.get("permissions-policy"), /microphone=\(self\)/);
    assert.equal(r.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(r.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.match(r.headers.get("content-security-policy"), /default-src 'self'/);
  } finally { local.close(); }
  const prod = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", VERCEL: "1" });
  try {
    const r = await fetch(prod.base + "/healthz");
    assert.match(r.headers.get("strict-transport-security"), /max-age=31536000/);
  } finally { prod.close(); }
});

// ---- 4. redactSecrets ---------------------------------------------------------
test("hardening2-4: redactSecrets shapes + blockedReason storage + notify + 502 + top catch", async () => {
  const fake = "AIzaSyFAKEFAKEFAKEFAKE1234";
  const out = redactSecrets(
    `key ${fake} ghp_${"A".repeat(30)} github_pat_${"B".repeat(20)} Bearer abc.def.ghi ` +
    `api_key=zzz123 token: qqq postgres://user:pw@host/db sk-${"C".repeat(20)} exact-secret-value`,
    ["exact-secret-value"]);
  for (const leak of [fake, "ghp_", "github_pat_", "abc.def", "zzz123", "qqq", "postgres://", "sk-", "exact-secret-value"])
    assert.ok(!out.includes(leak), `leaked: ${leak} in ${out}`);
  assert.match(out, /\[redacted\]/); assert.match(out, /\[DATABASE_URL\]/);
  assert.equal(redactSecrets("normal text 503 high demand"), "normal text 503 high demand", "ordinary text untouched");

  // Provider blockedReason storage choke point.
  const store = new Store(null); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "code", title: "T", objective: "x" });
  engine.claimNext("w1");
  engine.blockMission(mission.id, `Gemini API 403: key ${fake} rejected`);
  assert.ok(!store.get("missions", mission.id).blockedReason.includes(fake));

  // WhatsApp notification text redacted before outbox storage.
  const env = { WHATSAPP_ALLOWED_NUMBERS: "923001234567" };
  const m2 = { ...store.get("missions", mission.id), blockedReason: `failed with ${fake}` };
  const sent = await notifyMissionEvent(store, m2, "blocked", { env, fetchImpl: async () => { throw new Error("no"); } });
  assert.ok(sent.length && !sent[0].text.includes(fake), "notification text redacted");

  // Sandbox-files 502 + top-level catch, via HTTP.
  const store2 = new Store(null);
  const mm = store2.insert("missions", { factory: "code", title: "S", status: "running",
    antigravity: { environmentId: "env-1" } });
  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", GEMINI_API_KEY: "gemini-fake-key-9999" },
    store2, async () => { throw new Error(`fetch died with gemini-fake-key-9999 and ${fake}`); });
  try {
    const r = await fetch(`${app.base}/api/missions/${mm.id}/files`, { headers: H });
    assert.equal(r.status, 502);
    const j = await r.json();
    assert.ok(!j.error.includes("gemini-fake-key-9999") && !j.error.includes(fake), j.error);
    const r2 = await post(app.base, "/api/missions", { factory: fake, title: "x", objective: "y" });
    assert.ok(!(await r2.text()).includes(fake), "top-level catch redacts echoed input");
  } finally { app.close(); }
});

// ---- 5. WhatsApp poll cap + validation ---------------------------------------
test("hardening2-5: agent poll caps 20 + truncation note; base https-only; graph/phone shape", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const updates = Array.from({ length: 25 }, (_, i) => ({ id: `u${i}`, type: "text", text: "help" }));
  let sends = 0;
  const fetchImpl = async (url) => String(url).includes("/updates")
    ? { ok: true, status: 200, json: async () => ({ updates }) }
    : (sends++, { ok: true, status: 200, json: async () => ({ id: "m" }) });
  const r = await pollWhatsAppAgent(engine,
    { env: { WHATSAPP_AGENT_API_KEY: "agent-fake-key-1234" }, fetchImpl, timeoutSec: 0 });
  assert.equal(r.ok, true); assert.equal(r.updates, 20); assert.equal(r.truncated, 5);
  assert.equal(sends, 20, "only capped batch processed");
  assert.match(store.data.settings.whatsappAgentState.lastPollResult, /5 truncated/);

  assert.equal(validateAgentBase({}).ok, true, "default https base");
  assert.equal(validateAgentBase({ WHATSAPP_AGENT_BASE: "http://evil.example.com/v1" }).ok, false);
  assert.equal(validateAgentBase({ WHATSAPP_AGENT_BASE: "http://localhost:9999/v1" }).ok, true, "localhost dev http");
  assert.equal(validateAgentBase({ WHATSAPP_AGENT_BASE: "ftp://x" }).ok, false);
  assert.equal(validateAgentBase({ WHATSAPP_AGENT_BASE: "not a url" }).ok, false);
  let fetched = false;
  const refused = await pollWhatsAppAgent(engine, {
    env: { WHATSAPP_AGENT_API_KEY: "agent-fake-key-1234", WHATSAPP_AGENT_BASE: "http://evil.example.com" },
    fetchImpl: async () => { fetched = true; throw new Error("must not fetch"); }, timeoutSec: 0 });
  assert.equal(refused.reason, "agent_base_invalid"); assert.equal(fetched, false, "key never sent to http base");

  const badPhone = whatsappConfig({ WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_NUMBER_ID: "123/messages?x=1", WHATSAPP_ALLOWED_NUMBERS: "923001234567" });
  assert.equal(badPhone.canSend, false); assert.deepEqual(badPhone.invalid, ["WHATSAPP_PHONE_NUMBER_ID"]);
  const badGraph = whatsappConfig({ WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_NUMBER_ID: "12345", WHATSAPP_GRAPH_VERSION: "v21.0/../evil", WHATSAPP_ALLOWED_NUMBERS: "923001234567" });
  assert.equal(badGraph.canSend, false); assert.deepEqual(badGraph.invalid, ["WHATSAPP_GRAPH_VERSION"]);
  assert.equal(whatsappConfig({ WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_NUMBER_ID: "12345", WHATSAPP_ALLOWED_NUMBERS: "923001234567" }).canSend, true);
});

// ---- 6. catalogue split --------------------------------------------------------
test("hardening2-6: /api/catalogue private no-store; light state excludes skills, measurably smaller; clean UI polls light only", async () => {
  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" });
  try {
    assert.equal((await fetch(app.base + "/api/catalogue")).status, 401, "catalogue needs login");
    const catRes = await fetch(app.base + "/api/catalogue", { headers: H });
    assert.equal(catRes.headers.get("cache-control"), "private, no-store"); // auth-gated: never shared-cacheable (M13)
    const catText = await catRes.text(); const cat = JSON.parse(catText);
    assert.ok(cat.skills.length > 50 && cat.factories.length === 10 && cat.lanes && cat.models.length > 0);
    const fullText = await (await fetch(app.base + "/api/state", { headers: H })).text();
    const lightText = await (await fetch(app.base + "/api/state?light=1", { headers: H })).text();
    const full = JSON.parse(fullText), light = JSON.parse(lightText);
    assert.ok(full.skills.length > 50, "full state keeps skills for compat");
    assert.equal(light.skills, undefined); assert.equal(light.mines, undefined);
    assert.ok(light.missions && light.factories && light.settings, "light keeps live data");
    const saved = Buffer.byteLength(fullText) - Buffer.byteLength(lightText);
    assert.ok(saved > 10_000, `light poll saves ${saved} bytes (full ${Buffer.byteLength(fullText)}, light ${Buffer.byteLength(lightText)}, catalogue ${Buffer.byteLength(catText)} once)`);
  } finally { app.close(); }
  const js = readAppJs();
  // Clean front needs no catalogue (no skills/model/lane pages): the UI
  // polls light state only. The catalogue endpoint above stays cacheable
  // for API consumers; light state still excludes the skills bulk.
  assert.match(js, /api\("\/api\/state\?light=1"[,)]/, "UI polls light state");
  assert.ok(!js.includes("/api/catalogue"), "clean front does not fetch the catalogue");
});

// ---- 7. bounded autonomous team bus -------------------------------------------
test("hardening2-7: evidence-validation failure auto-files ONE QA request, recorded, not executed, deduped", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "research", title: "Build", objective: "x" });
  const claimed = engine.claimNext("w1");
  const badEvidence = JSON.stringify({ status: "done", summary: "", artifacts: [], evidence: [], risks: [], next: "", skills_applied: [] });
  const fetchImpl = async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: badEvidence }] } }] }) });
  const r = await runMission(engine, claimed, { workerId: "w1", env: { GEMINI_API_KEY: "fake-key-123456" }, fetchImpl });
  assert.equal(r.reason, "invalid_evidence");
  assert.ok(r.autoQaRequest?.id, "auto QA request filed");
  const reqs = store.all("serviceRequests", (x) => x.trigger === "auto-evidence-validation");
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0].toFactory, "qa"); assert.equal(reqs[0].serviceId, "regression-check");
  assert.equal(reqs[0].parentMissionId, mission.id);
  assert.equal(reqs[0].status, "requested", "filed only — NOT auto-executed (no quota spent)");
  assert.equal(reqs[0].childMissionId, null);
  assert.match(reqs[0].history[0].note, /trigger auto-evidence-validation/);
  assert.equal(store.get("missions", mission.id).status, "blocked");
  // Repair round fails validation again: still ONE auto request (dedupe).
  engine.requeueMission(mission.id);
  const claimedAgain = engine.claimNext("w1");
  const rAgain = await runMission(engine, claimedAgain, { workerId: "w1", env: { GEMINI_API_KEY: "fake-key-123456" }, fetchImpl });
  assert.equal(rAgain.autoQaRequest?.deduplicated, true);
  assert.equal(store.all("serviceRequests", (x) => x.trigger === "auto-evidence-validation").length, 1);

  // QA's own validation failure: self-loop refused, logged, no request, no throw.
  const store2 = new Store(null); const engine2 = new Engine(store2);
  const q = engine2.createMission({ factory: "qa", title: "Test", objective: "x" });
  const claimed2 = engine2.claimNext("w1");
  const r2 = await runMission(engine2, claimed2, { workerId: "w1", env: { GEMINI_API_KEY: "fake-key-123456" }, fetchImpl });
  assert.equal(r2.reason, "invalid_evidence");
  assert.equal(r2.autoQaRequest, null);
  assert.equal(store2.all("serviceRequests").length, 0);
  assert.ok(store2.all("runLog", (x) => x.type === "team.autoQaSkipped").length === 1);
  void q;
});

// ---- 8. store growth metrics ----------------------------------------------------
test("hardening2-8: healthz stays minimal liveness (open app, no metrics leak)", async () => {
  const store = new Store(null); const engine = new Engine(store);
  engine.createMission({ factory: "code", title: "T", objective: "x" });
  const app = await serve({ BEAST_MOCK: "1" }, store);
  try {
    const pub = await (await fetch(app.base + "/healthz")).json();
    assert.deepEqual(pub, { ok: true, service: "beast-factory", skillRegistryLoaded: 25 }, "no metrics/config leak on healthz");
  } finally { app.close(); }
});

test("vercel.json applies security headers to static-served paths too", async () => {
  const { readFileSync } = await import("node:fs");
  const cfg = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  const keys = cfg.headers[0].headers.map((h) => h.key);
  for (const k of ["Content-Security-Policy", "Permissions-Policy", "Cross-Origin-Opener-Policy", "X-Frame-Options"])
    assert.ok(keys.includes(k), k);
});
