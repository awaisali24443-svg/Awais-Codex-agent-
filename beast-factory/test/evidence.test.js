// Fix round 4 (2026-12-25): evidence reliability. Live: 9/10 factories
// done req=1 skills=3; Study blocked "model reply was not valid evidence
// JSON". Structured JSON output + robust parser + diagnosable blocked reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { parseEvidence, rawReplySnippet, callGemini, buildContextPack, runMission } from "../src/workers.js";

const good = {
  status: "done", summary: "taught it", artifacts: ["notes"],
  evidence: ["3 sentences delivered"], risks: [], next: "none",
  skills_applied: [{ skill: "teach", how: "simple words" }],
};

test("evidence parser: prose, fences, example object, trailing commas, control chars", () => {
  // Prose around the object, incl. a } in trailing prose.
  assert.deepEqual(parseEvidence(`Here is the result:\n${JSON.stringify(good)}\nHope that helps }`), good);
  // Markdown fence with prose outside it.
  assert.deepEqual(parseEvidence("Done!\n```json\n" + JSON.stringify(good) + "\n```\n"), good);
  // An example object in the prose must not hide the real evidence after it.
  assert.deepEqual(parseEvidence(`Format example {"status":"example"} — actual: ${JSON.stringify(good)}`), good);
  // Trailing commas in object, arrays and nested objects.
  const trailing = '{"status":"done","summary":"s","artifacts":["a",],"evidence":["proof",],"risks":[],"next":"none","skills_applied":[{"skill":"teach","how":"used",},],}';
  assert.equal(parseEvidence(trailing).summary, "s");
  assert.equal(parseEvidence(trailing).skills_applied[0].skill, "teach");
  // Raw newline/tab inside a string (invalid strict JSON, common from models).
  const ctrl = '{"status":"done","summary":"line one\nline\ttwo","artifacts":[],"evidence":["proof"],"risks":[],"skills_applied":[]}';
  assert.equal(parseEvidence(ctrl).summary, "line one\nline\ttwo");
  // Braces inside strings do not end the object early.
  const braces = JSON.stringify({ ...good, summary: "used {curly} braces }" });
  assert.equal(parseEvidence(`reply: ${braces} end`).summary, "used {curly} braces }");
});

test("evidence parser: never invents missing/truncated fields", () => {
  assert.equal(parseEvidence(""), null);
  assert.equal(parseEvidence("no json at all, just prose"), null);
  assert.equal(parseEvidence('{"status":"done","summary":"cut off mid-reply'), null, "truncated object stays invalid");
  assert.equal(parseEvidence("[1,2,3]"), null, "array is not evidence");
  // Parses, but missing fields are NOT filled in — validation must reject it.
  const partial = parseEvidence('{"status":"done"}');
  assert.deepEqual(partial, { status: "done" });
});

test("gemini call: structured JSON output requested, exactly one fetch", async () => {
  const { engine } = { engine: new Engine(new Store(null)) };
  const { mission } = engine.createMission({ factory: "study", title: "Teach", objective: "explain simply" });
  const pack = buildContextPack(engine.store, mission);
  let calls = 0, sent = null;
  const fetchImpl = async (url, opts) => {
    calls++; sent = { url, body: JSON.parse(opts.body) };
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(good) }] } }] }) };
  };
  const text = await callGemini({ apiKey: "test-only", model: "gemini-3.5-flash-lite", pack, fetchImpl });
  assert.equal(calls, 1, "one request only");
  assert.equal(sent.body.generationConfig.responseMimeType, "application/json");
  assert.equal(sent.body.generationConfig.responseSchema, undefined, "no schema: support varies across catalogue models");
  assert.match(sent.body.contents[0].parts[0].text, /Return ONLY that JSON object/);
  assert.match(sent.body.contents[0].parts[0].text, /skills_applied/);
  assert.deepEqual(parseEvidence(text), good);
});

test("invalid evidence: blocked reason carries sanitized raw-reply snippet", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "study", title: "Teach", objective: "explain simply" });
  const claimed = engine.claimNext("w1");
  const secret = "test-secret-key-value-1234";
  const raw = `Sorry, here is a lesson instead of JSON. key=${secret} AIzaSyDUMMYKEYDUMMYKEY1234567890 ` + "x".repeat(400);
  const fetchImpl = async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: raw }] } }] }) });
  const r = await runMission(engine, claimed, { workerId: "w1", env: { GEMINI_API_KEY: secret }, fetchImpl });
  assert.equal(r.ok, false); assert.equal(r.reason, "invalid_evidence");
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "blocked");
  assert.equal(m.requestCount, 1, "the one request is still counted honestly");
  assert.match(m.blockedReason, /model reply was not valid evidence JSON — raw reply start: Sorry, here is a lesson/);
  assert.ok(!m.blockedReason.includes(secret), "exact API key must be redacted");
  assert.ok(!m.blockedReason.includes("AIzaSyDUMMY"), "key-shaped strings must be redacted");
  assert.ok(m.blockedReason.length < 420, `snippet capped near 300 chars, got ${m.blockedReason.length}`);
  // Snippet helper edge cases.
  assert.equal(rawReplySnippet(""), "(empty reply)");
  assert.equal(rawReplySnippet("a\u0000b\nc"), "a b c");
  assert.equal(rawReplySnippet("y".repeat(350)).length, 301);
});
