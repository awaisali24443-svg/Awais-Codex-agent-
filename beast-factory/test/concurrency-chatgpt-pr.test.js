// ChatGPT PR-review round: BF-01/02/03/15/16/17/18 concurrency proofs.
import test from "node:test";
import assert from "node:assert/strict";
import { Store, mergeStates, emptyState } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { claimDedupe, processInbound, pollWhatsAppAgent, notifyMissionEvent, retryFailedNotifications } from "../modules/whatsapp/backend.js";
import { clientIpFor } from "../src/server.js";
const clone = (v) => JSON.parse(JSON.stringify(v));

test("BF-01 50 concurrent claims: exactly one winner after merges", async () => {
  const base = emptyState();
  const s0 = new Store(null); const { mission } = new Engine(s0).createMission({ factory: "code", title: "Race50", objective: "one winner" });
  base.missions = clone(s0.data.missions); base.runLog = clone(s0.data.runLog);
  let merged = clone(base); const claims = [];
  for (let i = 0; i < 50; i++) {
    const s = new Store(null); s.data = clone(base);
    const c = new Engine(s).claimMission(mission.id, `w${i}`);
    c.lease.claimedAt = 1000 + i; claims.push(c);
    merged = mergeStates(base, s.data, merged);
  }
  const winner = merged.missions.find((m) => m.id === mission.id);
  assert.equal(winner.lease.token, claims[0].lease.token, "earliest claim wins");
  const sC = new Store(null); sC.data = merged;
  let confirmed = 0;
  for (const c of claims) if (await new Engine(sC).confirmClaim(mission.id, c.lease.token)) confirmed++;
  assert.equal(confirmed, 1);
});

test("BF-02 quota race: last lane unit arbitrated, excess released pre-call", async () => {
  const store = new Store(null), engine = new Engine(store);
  // Fill brain lane to 99/100, then two missions reserve concurrently
  // from separate snapshots and merge.
  for (let i = 0; i < 99; i++)
    store.insert("quotaLedger", { missionId: `seed${i}`, lane: "brain", units: 1, day: "2026-12-26", status: "spent", idempotencyKey: `seed:${i}` });
  const base = clone(store.data);
  const mk = (title) => {
    const s = new Store(null); s.data = clone(base);
    const e = new Engine(s);
    const { mission } = e.createMission({ factory: "architect", title, objective: title });
    // reserveQuota uses today(); align seeds to today via direct insert day fix
    return { s, e, mission };
  };
  // Align seed day to today() so preflight sees 99 used.
  const { today } = await import("../modules/storage/backend.js");
  for (const q of base.quotaLedger) q.day = today();
  const A = mk("A"), B = mk("B");
  const rA = A.e.reserveQuota(A.mission, {}), rB = B.e.reserveQuota(B.mission, {});
  assert.ok(rA.ok && rB.ok, "both reserve locally (the race)");
  rA.entry.createdAt = "2026-12-26T00:00:01Z"; rB.entry.createdAt = "2026-12-26T00:00:02Z";
  let merged = mergeStates(base, A.s.data, clone(base));
  merged = mergeStates(base, B.s.data, merged);
  const sC = new Store(null); sC.data = merged;
  const eC = new Engine(sC);
  assert.ok(await eC.confirmQuota(A.mission, rA.entry.id), "earliest keeps unit");
  assert.equal(await eC.confirmQuota(B.mission, rB.entry.id), null, "excess released");
  assert.equal(eC.quotaUsed("brain"), 100, "cap never exceeded after arbitration");
});

test("BF-03 requeue merge: newer queued beats blocked/failed/verify", () => {
  for (const from of ["blocked", "failed", "verify"]) {
    const base = emptyState();
    base.missions = [{ id: "m1", status: from, statusAt: "2026-12-26T01:00:00Z", updatedAt: "2026-12-26T01:00:00Z", lease: null, requests: [], voiceNotes: [] }];
    const local = clone(base), remote = clone(base);
    local.missions[0].status = "queued"; local.missions[0].statusAt = "2026-12-26T02:00:00Z"; local.missions[0].updatedAt = "2026-12-26T02:00:00Z";
    remote.missions[0].blockedReason = "stale edit"; remote.missions[0].updatedAt = "2026-12-26T01:30:00Z";
    const m = mergeStates(base, local, remote).missions[0];
    assert.equal(m.status, "queued", `${from} -> queued (newer) wins`);
    assert.equal(m.lease, null);
  }
  // done never regresses
  const base = emptyState();
  base.missions = [{ id: "m1", status: "verify", statusAt: "2026-12-26T01:00:00Z", updatedAt: "2026-12-26T01:00:00Z", requests: [], voiceNotes: [] }];
  const local = clone(base), remote = clone(base);
  local.missions[0].status = "queued"; local.missions[0].statusAt = "2026-12-26T03:00:00Z";
  remote.missions[0].status = "done"; remote.missions[0].statusAt = "2026-12-26T02:00:00Z";
  assert.equal(mergeStates(base, local, remote).missions[0].status, "done");
});

test("BF-15/16 dedupe TTL + repeated agent status not suppressed", async () => {
  const store = new Store(null);
  assert.equal(claimDedupe(store, "cloud:x", { now: 1000, ttlMs: 100 }), true);
  assert.equal(claimDedupe(store, "cloud:x", { now: 1050, ttlMs: 100 }), false);
  assert.equal(claimDedupe(store, "cloud:x", { now: 2000, ttlMs: 100 }), true, "expired claim re-claimable");
  // Agent: same text, different provider timestamps => both run.
  const s2 = new Store(null), engine = new Engine(s2);
  let batch = [{ id: null, type: "text", text: "status", timestamp: "2026-12-26T10:00:00Z" }];
  const fetchImpl = async (url) => url.includes("/updates")
    ? { ok: true, status: 200, json: async () => ({ updates: batch }) }
    : { ok: true, status: 200, json: async () => ({ id: "sent1" }) };
  const env = { WHATSAPP_AGENT_API_KEY: "test-agent-key-1234" };
  let r = await pollWhatsAppAgent(engine, { env, fetchImpl, timeoutSec: 0 });
  assert.equal(r.results[0].duplicate, undefined);
  r = await pollWhatsAppAgent(engine, { env, fetchImpl, timeoutSec: 0 });
  assert.equal(r.results[0].duplicate, true, "same timestamp redelivery deduped");
  batch = [{ id: null, type: "text", text: "status", timestamp: "2026-12-26T11:00:00Z" }];
  r = await pollWhatsAppAgent(engine, { env, fetchImpl, timeoutSec: 0 });
  assert.equal(r.results[0].duplicate, undefined, "repeated status later runs");
});

test("BF-04 duplicate webhook runs once; BF-18 failed notify retries", async () => {
  const store = new Store(null), engine = new Engine(store);
  const env = { WHATSAPP_ALLOWED_NUMBERS: "923001234567", WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_NUMBER_ID: "123" };
  let sends = 0;
  const fetchImpl = async () => { sends++; return sends === 1
    ? { ok: false, status: 500, json: async () => ({ error: { message: "boom" } }) }
    : { ok: true, status: 200, json: async () => ({ messages: [{ id: "w1" }] }) }; };
  const payload = { entry: [{ changes: [{ value: { messages: [{ id: "wamid.9", from: "923001234567", type: "text", text: { body: "task code: clinic" } }] } }] }] };
  await processInbound(engine, payload, { env, fetchImpl });
  const dup = await processInbound(engine, payload, { env, fetchImpl });
  assert.equal(dup.results[0].duplicate, true);
  assert.equal(store.all("missions").length, 1, "command ran once");
  // Failed notification retries via queue and via re-notify.
  const m = store.all("missions")[0];
  sends = 0;
  const failFetch = async () => ({ ok: false, status: 500, json: async () => ({ error: { message: "down" } }) });
  const out1 = await notifyMissionEvent(store, { ...m, status: "blocked", blockedReason: "x" }, "blocked", { env, fetchImpl: failFetch });
  assert.equal(out1[0].status, "failed"); assert.ok(out1[0].nextRetryAt);
  const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ messages: [{ id: "w2" }] }) });
  const retried = await retryFailedNotifications(store, { env, fetchImpl: okFetch, force: true });
  assert.equal(retried.at(-1).status, "sent");
  assert.equal(store.all("whatsappOutbox", (o) => o.eventKey === out1[0].eventKey).length, 1, "retry reuses record, no duplicate");
});

test("BF-17 x-forwarded-for trusted only behind known proxy", () => {
  const req = { headers: { "x-forwarded-for": "1.2.3.4, 5.6.7.8" }, socket: { remoteAddress: "9.9.9.9" } };
  assert.equal(clientIpFor(req, {}), "9.9.9.9", "bare bind: socket wins, spoof ignored");
  assert.equal(clientIpFor(req, { VERCEL: "1" }), "5.6.7.8", "last hop = platform-appended; earlier hops are client-spoofable");
  assert.equal(clientIpFor(req, { BEAST_TRUST_PROXY: "1" }), "5.6.7.8");
});

test("BF-02 per-model RPD arbitration: last Helium unit, excess released", async () => {
  const { today } = await import("../modules/storage/backend.js");
  const store = new Store(null);
  for (let i = 0; i < 19; i++)
    store.insert("quotaLedger", { missionId: `h${i}`, lane: "brain", modelId: "helium", model: "gemini-helium", modelRpd: 20, units: 1, day: today(), status: "spent", idempotencyKey: `h:${i}` });
  const base = clone(store.data);
  const mk = (title) => { const s = new Store(null); s.data = clone(base); const e = new Engine(s);
    const { mission } = e.createMission({ factory: "architect", title, objective: title });
    return { s, e, mission, r: e.reserveQuota(mission, { lane: "brain", modelId: "helium", model: "gemini-helium", modelRpd: 20 }) }; };
  const A = mk("HA"), B = mk("HB");
  assert.ok(A.r.ok && B.r.ok, "both reserve 20th unit locally (race)");
  A.r.entry.createdAt = "2026-12-26T00:00:01Z"; B.r.entry.createdAt = "2026-12-26T00:00:02Z";
  let merged = mergeStates(base, A.s.data, clone(base)); merged = mergeStates(base, B.s.data, merged);
  const sC = new Store(null); sC.data = merged; const eC = new Engine(sC);
  assert.ok(await eC.confirmQuota(A.mission, A.r.entry.id), "earliest keeps model unit");
  assert.equal(await eC.confirmQuota(B.mission, B.r.entry.id), null, "excess over model RPD released");
  assert.match(sC.all("quotaLedger", (q) => q.id === B.r.entry.id)[0].releaseReason, /per-model RPD/);
});

test("BF-01 equal-ms claims: deterministic single winner", async () => {
  const s0 = new Store(null); const { mission } = new Engine(s0).createMission({ factory: "code", title: "EqMs", objective: "tie" });
  const base = emptyState(); base.missions = clone(s0.data.missions); base.runLog = clone(s0.data.runLog);
  let merged = clone(base); const claims = [];
  for (let i = 0; i < 10; i++) {
    const s = new Store(null); s.data = clone(base);
    const c = new Engine(s).claimMission(mission.id, `w${i}`); c.lease.claimedAt = 5000; // identical ms
    claims.push(c); merged = mergeStates(base, s.data, merged);
  }
  const sC = new Store(null); sC.data = merged; let confirmed = 0;
  for (const c of claims) if (await new Engine(sC).confirmClaim(mission.id, c.lease.token)) confirmed++;
  assert.equal(confirmed, 1, "tie still yields exactly one confirmed claim");
});

test("BF-15 dedupe cap: expired pruned first, live claims kept", async () => {
  const { COLLECTION_CAPS } = await import("../modules/storage/backend.js");
  const store = new Store(null);
  const cap = COLLECTION_CAPS.whatsappDedupe;
  for (let i = 0; i < cap; i++)
    store.data.whatsappDedupe.push({ id: `d${i}`, key: `k${i}`, claimedAt: "2026-01-01T00:00:00Z",
      expiresAt: i < 100 ? "2026-01-02T00:00:00Z" : "2027-06-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
  assert.equal(claimDedupe(store, "fresh-key"), true);
  assert.ok(store.data.whatsappDedupe.length <= cap, "cap enforced");
  assert.ok(store.data.whatsappDedupe.some((d) => d.key === "fresh-key"));
  assert.ok(store.data.whatsappDedupe.some((d) => d.key === `k${cap - 1}`), "newest live claim kept");
});

test("BF-16 no-timestamp repeat: 2-min bucket, later repeat runs", async () => {
  const store = new Store(null), engine = new Engine(store);
  const batch = [{ id: null, type: "text", text: "status", timestamp: null }];
  const fetchImpl = async (url) => url.includes("/updates")
    ? { ok: true, status: 200, json: async () => ({ updates: batch }) }
    : { ok: true, status: 200, json: async () => ({ id: "s" }) };
  const env = { WHATSAPP_AGENT_API_KEY: "test-agent-key-1234" };
  const t0 = 120000 * 10000; // bucket-aligned
  let r = await pollWhatsAppAgent(engine, { env, fetchImpl, timeoutSec: 0, now: () => t0 });
  assert.equal(r.results[0].duplicate, undefined);
  r = await pollWhatsAppAgent(engine, { env, fetchImpl, timeoutSec: 0, now: () => t0 + 60000 });
  assert.equal(r.results[0].duplicate, true, "redelivery inside bucket deduped");
  r = await pollWhatsAppAgent(engine, { env, fetchImpl, timeoutSec: 0, now: () => t0 + 121000 });
  assert.equal(r.results[0].duplicate, undefined, "repeat after 2-min bucket runs");
});

test("BF-18 agent send failure retries; concurrent drivers send once", async () => {
  const store = new Store(null), engine = new Engine(store);
  const env = { WHATSAPP_AGENT_API_KEY: "test-agent-key-1234" };
  let sends = 0;
  const batch = [{ id: "a1", type: "text", text: "status", timestamp: "2026-12-26T10:00:00Z" }];
  const failFetch = async (url) => url.includes("/updates")
    ? { ok: true, status: 200, json: async () => ({ updates: batch }) }
    : { ok: false, status: 500, json: async () => ({ message: "down" }) };
  const r = await pollWhatsAppAgent(engine, { env, fetchImpl: failFetch, timeoutSec: 0 });
  assert.equal(r.results[0].replyStatus, "failed");
  const rec = store.all("whatsappOutbox")[0];
  assert.ok(rec.nextRetryAt && rec.attempts === 1, "agent failure scheduled for retry");
  const okFetch = async () => { sends++; await new Promise((res) => setTimeout(res, 20));
    return { ok: true, status: 200, json: async () => ({ id: "ok1" }) }; };
  const [x, y] = await Promise.all([
    retryFailedNotifications(store, { env, fetchImpl: okFetch, force: true }),
    retryFailedNotifications(store, { env, fetchImpl: okFetch, force: true })]);
  assert.equal(sends, 1, "concurrent retry drivers: one send");
  assert.equal(store.all("whatsappOutbox")[0].status, "sent");
  assert.equal(x.length + y.length, 1);
});
