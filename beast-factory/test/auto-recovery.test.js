// Fix #3 (2026-12-26): 503 auto-recovery + Antigravity files variants.
// Fake fetch only — no live calls. A 503/high-demand/timeout before output
// retries ONCE on the fallback model as the recorded repair request;
// auth/quota/validation errors never auto-retry; no third request ever.
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { runNext, downloadAntigravityFiles, isAutoRecoverableError, ANTIGRAVITY_FILES_VARIANTS } from "../src/workers.js";
import { autoRecoveryFallback, resolveModel } from "../src/models.js";

const env = { GEMINI_API_KEY: "test-key-not-real" };
function fresh() { const store = new Store(null); return { store, engine: new Engine(store) }; }
function evidenceText(prompt) {
  const skills = [...prompt.matchAll(/\{"skill":"([^"]+)","how"/g)].map((m) => m[1]);
  return JSON.stringify({ status: "done", summary: "done via fallback", artifacts: ["a"],
    evidence: ["proof"], risks: [], next: "none",
    skills_applied: skills.map((s) => ({ skill: s, how: `applied ${s}` })) });
}
// Fake Gemini: per-API-model scripted outcomes. outcome: 503|400|"timeout"|"ok"
function fakeGemini(script) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url); calls.push(u);
    const body = opts.body ? JSON.parse(opts.body) : {};
    const prompt = body.contents?.[0]?.parts?.[0]?.text || body.input || "";
    const jsonRes = (status, obj) => ({ ok: status < 300, status, json: async () => obj,
      text: async () => JSON.stringify(obj), headers: { get: () => "application/json" } });
    if (u.endsWith("/interactions")) {
      const o = script.antigravity ?? "ok";
      if (o === "timeout") { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }
      if (o !== "ok") return jsonRes(o, { error: { message: o === 503 ? "high demand" : "bad request" } });
      return jsonRes(200, { id: "int-1", environment_id: "env-1", status: "completed",
        steps: [{ type: "model_output" }], output_text: evidenceText(prompt) });
    }
    const model = decodeURIComponent(u.match(/models\/([^:]+):(?:stream)?[gG]enerateContent/)[1]);
    const o = script[model] ?? "ok";
    if (o === "timeout") { const e = new Error("timed out"); e.name = "TimeoutError"; throw e; }
    if (o !== "ok") return jsonRes(o, { error: { message: o === 503 ? "This model is experiencing high demand" : "invalid argument" } });
    return jsonRes(200, { candidates: [{ content: { parts: [{ text: evidenceText(prompt) }] } }] });
  };
  return { fetchImpl, calls };
}

test("auto-recovery: fallback mapping per lane/engine", () => {
  const { store } = fresh();
  assert.equal(autoRecoveryFallback(resolveModel(store, { factory: "code" }, {})).modelId, "helium"); // antigravity -> helium
  const brain = { modelId: "helium", lane: "brain", engine: "generateContent" };
  assert.equal(autoRecoveryFallback(brain).modelId, "flash-lite-3-5");
  assert.equal(autoRecoveryFallback({ modelId: "flash-lite-3-5", lane: "workhorse" }).modelId, "flash-lite-3-1");
  assert.equal(autoRecoveryFallback({ modelId: "flash-lite-3-1", lane: "bulk" }).modelId, "flash-lite-3-5");
  assert.equal(isAutoRecoverableError(new Error("Gemini API 503: high demand")), "503");
  assert.equal(isAutoRecoverableError(new Error("Gemini API 400: invalid")), null);
  assert.equal(isAutoRecoverableError(new Error("Gemini API 429: quota")), "429");
  assert.equal(isAutoRecoverableError(new Error("Gemini API 403: permission")), null);
});

test("auto-recovery: brain 503 -> Flash Lite completes, 2 honest requests", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "architect", title: "Spec", objective: "design", modelId: "helium" });
  const { fetchImpl, calls } = fakeGemini({ "gemini-helium": 503 });
  const r = await runNext(engine, { factory: "architect", env, fetchImpl, sleepImpl: async () => {} });
  assert.equal(r.ok, true); assert.equal(r.autoRecovery.fromModelId, "helium");
  assert.equal(r.autoRecovery.toModelId, "flash-lite-3-5"); assert.equal(r.autoRecovery.cause, "503");
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "verify"); assert.equal(m.requestCount, 2);
  assert.equal(m.requests[0].modelId, "helium"); assert.equal(m.requests[1].modelId, "flash-lite-3-5");
  assert.match(m.requests[1].reason, /^auto-recovery: helium 503$/);
  assert.equal(m.autoRecovery.toModelId, "flash-lite-3-5");
  const entries = engine.quotaEntriesFor(m.id);
  assert.equal(entries.length, 2); assert.ok(entries.every((e) => e.status === "spent"));
  assert.match(entries[1].reason, /auto-recovery: helium 503/);
  assert.equal(calls.length, 2);
});

test("auto-recovery: Antigravity create 503 -> Helium completes", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "Build", objective: "build it" }); // builder default antigravity
  const { fetchImpl } = fakeGemini({ antigravity: 503 });
  const r = await runNext(engine, { factory: "code", env, fetchImpl, pollWindowMs: 10, pollIntervalMs: 1, sleepImpl: async () => {} });
  assert.equal(r.ok, true); assert.equal(r.autoRecovery.fromModelId, "antigravity");
  assert.equal(r.autoRecovery.toModelId, "helium");
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "verify"); assert.equal(m.requestCount, 2); assert.equal(m.antigravity, null);
});

test("auto-recovery: chain 503x3 -> blocked after 3 models; manual provider-recovery requeue remains (Phase0 chain)", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "architect", title: "Spec", objective: "design", modelId: "helium" });
  const { fetchImpl, calls } = fakeGemini({ "gemini-helium": 503, "gemini-3.5-flash-lite": 503, "gemini-4-hydrogen": 503 });
  const r = await runNext(engine, { factory: "architect", env, fetchImpl, sleepImpl: async () => {} });
  assert.equal(r.ok, false); assert.equal(calls.length, 3, "chain tried 3 models in one window");
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "blocked"); assert.equal(m.requestCount, 3);
  assert.match(m.blockedReason, /auto-recovery on .* also failed/);
  // Both requests died on provider 503 with no output: the one recorded
  // provider-recovery requeue (Flash Lite) is allowed; no fourth after it.
  const rq = engine.requeueMission(m.id, { modelId: "flash-lite-3-5", now: Date.parse(m.nextRetryAt || 0) + 1 }); // after recorded backoff
  assert.equal(rq.status, "queued"); assert.ok(rq.providerRecovery?.approvedAt);
});

test("auto-recovery: 400 never retries (validation error blocks at 1 request)", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "architect", title: "Spec", objective: "design", modelId: "helium" });
  const { fetchImpl, calls } = fakeGemini({ "gemini-helium": 400 });
  const r = await runNext(engine, { factory: "architect", env, fetchImpl, sleepImpl: async () => {} });
  assert.equal(r.ok, false); assert.equal(calls.length, 1);
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "blocked"); assert.equal(m.requestCount, 1); assert.equal(m.autoRecovery, undefined);
});

test("auto-recovery: timeout retries; repair-round 503 rotates in-run", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "research" }); // workhorse flash-lite-3-5
  const { fetchImpl } = fakeGemini({ "gemini-3.5-flash-lite": "timeout" });
  const r = await runNext(engine, { factory: "research", env, fetchImpl, sleepImpl: async () => {} });
  assert.equal(r.ok, true); assert.equal(r.autoRecovery.cause, "timed out");
  assert.equal(r.autoRecovery.toModelId, "flash-lite-3-1");
  // repair round: mission already spent 1 request, verify-reject, then 503
  const f2 = fresh();
  const m2 = f2.engine.createMission({ factory: "architect", title: "S2", objective: "design", modelId: "helium" }).mission;
  const ok = fakeGemini({});
  await runNext(f2.engine, { factory: "architect", env, fetchImpl: ok.fetchImpl });
  f2.engine.verifyMission(m2.id, { pass: false, notes: "redo" });
  const bad = fakeGemini({ "gemini-helium": 503 });
  const r2 = await runNext(f2.engine, { factory: "architect", env, fetchImpl: bad.fetchImpl });
  assert.equal(r2.ok, true); assert.equal(bad.calls.length, 2); // 503 rotates in-run, no manual reclaim
  assert.equal(f2.store.get("missions", m2.id).requestCount, 3);
});

test("files variants: order, first success reported, all-fail honest", async () => {
  assert.deepEqual(ANTIGRAVITY_FILES_VARIANTS.map((v) => v.name),
    ["workspace-recursive", "legacy-files-download", "root-recursive", "root"]);
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    if (String(url).includes("/files/workspace")) // live root 404 shape, workspace works here
      return { ok: true, status: 200, headers: { get: () => "application/x-tar" },
        arrayBuffer: async () => new TextEncoder().encode("tar-bytes").buffer, text: async () => "" };
    return { ok: false, status: 404, headers: { get: () => "application/json" },
      text: async () => '{"error":{"message":"Directory not found or is empty."}}' };
  };
  const f = await downloadAntigravityFiles({ apiKey: "k", environmentId: "env-9", fetchImpl });
  assert.equal(f.variant, "workspace-recursive"); assert.equal(f.body.toString(), "tar-bytes");
  assert.match(seen[0], /environments\/env-9\/files\/workspace\?alt=media&recursive=true$/);
  // first variant 404 -> legacy succeeds, variant reported
  const fetch2 = async (url) => String(url).includes("files/environment-")
    ? { ok: true, status: 200, headers: { get: () => "application/x-tar" },
        arrayBuffer: async () => new TextEncoder().encode("legacy").buffer, text: async () => "" }
    : { ok: false, status: 404, headers: { get: () => null }, text: async () => "not found" };
  const f2 = await downloadAntigravityFiles({ apiKey: "k", environmentId: "env-9", fetchImpl: fetch2 });
  assert.equal(f2.variant, "legacy-files-download");
  // all fail -> error lists every variant
  await assert.rejects(
    downloadAntigravityFiles({ apiKey: "k", environmentId: "env-9",
      fetchImpl: async () => ({ ok: false, status: 404, headers: { get: () => null }, text: async () => "nope" }) }),
    /workspace-recursive: Gemini API 404.*legacy-files-download: Gemini API 404.*root-recursive: Gemini API 404.*root: Gemini API 404/s);
});
