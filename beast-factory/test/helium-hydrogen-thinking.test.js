// Helium/Hydrogen thinking (owner order 2026-12-30): HIGH thinking
// stays, never low/medium. Calls stream thought summaries live
// (includeThoughts + streamGenerateContent?alt=sse); idle timeout
// resets per chunk so a visibly-thinking model is not cut off.
import { test } from "node:test";
import assert from "node:assert/strict";
import { callPlannerModel, plannerTimeoutMs } from "../modules/planner/backend.js";
import { callGemini, buildContextPack } from "../modules/workers/backend.js";
import { streamGemini, parseSseBuffer } from "../modules/thinking/backend.js";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";

const sse = (events) => events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
const capture = (bodyText) => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200, headers: { get: () => null },
      text: async () => bodyText, json: async () => JSON.parse(bodyText || "{}") };
  };
  return { calls, fetchImpl };
};
const thoughtThenAnswer = sse([
  { candidates: [{ content: { parts: [{ text: "Considering ", thought: true }] } }] },
  { candidates: [{ content: { parts: [{ text: "the plan…", thought: true }] } }] },
  { candidates: [{ content: { parts: [{ text: "{}" }] } }], usageMetadata: { totalTokenCount: 9 } },
]);

test("planner streams HIGH thinking + includeThoughts for Hydrogen/Helium, omits for Flash", async () => {
  for (const [modelId, apiModel] of [["hydrogen", "gemini-4-hydrogen"], ["helium", "gemini-helium"]]) {
    const { calls, fetchImpl } = capture(thoughtThenAnswer);
    const seen = [];
    const text = await callPlannerModel({ apiKey: "test", modelId, prompt: "plan", fetchImpl, env: {},
      timeoutMs: 35000, onThought: (t) => seen.push(t) });
    assert.match(calls[0].url, new RegExp(`${apiModel}:streamGenerateContent\\?alt=sse`));
    assert.deepEqual(calls[0].body.generationConfig.thinkingConfig,
      { thinkingLevel: "high", includeThoughts: true });
    assert.equal(text, "{}");
    assert.deepEqual(seen, ["Considering ", "Considering the plan…"]);
  }
  const { calls, fetchImpl } = capture(thoughtThenAnswer);
  await callPlannerModel({ apiKey: "test", modelId: "flash-lite-3-5", prompt: "plan", fetchImpl, env: {}, timeoutMs: 10000 });
  assert.equal(calls[0].body.generationConfig.thinkingConfig, undefined);
});

test("worker brain calls stream HIGH thinking, Flash omits it", async () => {
  const engine = new Engine(new Store(null));
  const { mission } = engine.createMission({ factory: "architect", title: "t", objective: "o" });
  const pack = buildContextPack(engine.store, mission);
  for (const model of ["gemini-helium", "gemini-4-hydrogen"]) {
    const { calls, fetchImpl } = capture(thoughtThenAnswer);
    await callGemini({ apiKey: "test", model, pack, fetchImpl });
    assert.deepEqual(calls[0].body.generationConfig.thinkingConfig,
      { thinkingLevel: "high", includeThoughts: true });
  }
  const { calls, fetchImpl } = capture(thoughtThenAnswer);
  await callGemini({ apiKey: "test", model: "gemini-3.5-flash-lite", pack, fetchImpl });
  assert.equal(calls[0].body.generationConfig.thinkingConfig, undefined);
});

test("SSE parser handles split chunks; planner window fits HIGH thinking", () => {
  const raw = thoughtThenAnswer;
  const a = parseSseBuffer(raw.slice(0, 40));
  const b = parseSseBuffer(a.rest + raw.slice(40));
  assert.equal(a.events.length + b.events.length, 3);
  assert.ok(plannerTimeoutMs("hydrogen", 55000) >= 28000, "Hydrogen gets a HIGH-thinking window");
  assert.ok(plannerTimeoutMs("flash-lite-3-5", 12000) > 0, "fallback still attempted");
});

test("stream timeout error says not quota/key", async () => {
  const fetchImpl = async (url, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener("abort", () => { const e = new Error("aborted"); e.name = "AbortError"; reject(e); });
  });
  await assert.rejects(
    streamGemini({ apiKey: "test", model: "gemini-4-hydrogen", prompt: "x", fetchImpl, timeoutMs: 1100, idleMs: 1000 }),
    /stream timeout: gemini-4-hydrogen.*not a quota\/key rejection/);
});
