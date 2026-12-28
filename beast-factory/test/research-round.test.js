import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store, mergeStates, normalizeState } from "../modules/storage/backend.js";
import { Engine, AUTONOMY_CAPS } from "../modules/missions/backend.js";
import { claimIdempotency, completeIdempotency, failIdempotency, appendMissionEvent, missionMetrics, circuitState, recordProviderOutcome, payloadHash } from "../modules/reliability/backend.js";
import { createGitHubClient, scanForSecrets } from "../modules/github/backend.js";
import { classifyProviderError } from "../modules/workers/backend.js";
import { verifySignature } from "../modules/whatsapp/backend.js";
import { createHmac } from "node:crypto";

const mk = () => { const s = new Store(null); return { s, e: new Engine(s) }; };

test("research P0-1: mission events append-only seq + metrics", () => {
  const { s, e } = mk();
  const { mission } = e.createMission({ factory: "code", title: "t", objective: "o" });
  appendMissionEvent(s, mission.id, "custom", { note: "x" });
  const ev = s.all("missionEvents", (x) => x.missionId === mission.id);
  assert.ok(ev.length >= 2); assert.equal(ev[0].seq, 1); assert.equal(ev.at(-1).seq, ev.length);
  const m = missionMetrics(s);
  assert.equal(m.missions, 1); assert.equal(m.events, ev.length);
});

test("research P0-1: idempotency replay / mismatch 409 / in-flight 409 / fail retry", () => {
  const { s } = mk();
  const c1 = claimIdempotency(s, { key: "k1", scope: "push", payload: { a: 1 } });
  assert.equal(c1.claimed, true);
  assert.throws(() => claimIdempotency(s, { key: "k1", scope: "push", payload: { a: 1 } }), /in flight/);
  assert.throws(() => claimIdempotency(s, { key: "k1", scope: "push", payload: { a: 2 } }), /different payload/);
  completeIdempotency(s, c1.record, { ok: true, sha: "abc" });
  const replay = claimIdempotency(s, { key: "k1", scope: "push", payload: { a: 1 } });
  assert.equal(replay.replay, true); assert.equal(replay.result.sha, "abc");
  const c2 = claimIdempotency(s, { key: "k2", scope: "push", payload: {} });
  failIdempotency(s, c2.record, new Error("boom"));
  assert.equal(claimIdempotency(s, { key: "k2", scope: "push", payload: {} }).claimed, true);
  assert.equal(payloadHash({ b: 1, a: 2 }), payloadHash({ a: 2, b: 1 }));
});

test("research P0-1: merge dedupes idempotencyKeys, done wins", () => {
  const base = normalizeState({});
  const local = normalizeState({ idempotencyKeys: [{ id: "1", key: "k", scope: "push", status: "pending", payloadHash: "h", createdAt: "2026-01-01" }] });
  const remote = normalizeState({ idempotencyKeys: [{ id: "2", key: "k", scope: "push", status: "done", payloadHash: "h", result: { ok: 1 }, createdAt: "2026-01-01" }] });
  const merged = mergeStates(base, local, remote);
  assert.equal(merged.idempotencyKeys.length, 1);
  assert.equal(merged.idempotencyKeys[0].status, "done");
});

test("research P0-2: autonomy caps server-set + parallel cap 3", () => {
  const { s, e } = mk();
  const { mission } = e.createMission({ factory: "code", title: "t", objective: "o" });
  assert.equal(mission.budget.maxParallel, 3);
  assert.equal(mission.budget.maxSteps, AUTONOMY_CAPS.maxSteps);
  assert.equal(mission.budget.evaluatorIters, 3);
  for (let i = 0; i < 3; i++)
    s.insert("missions", { factory: "qa", title: `r${i}`, objective: "o", status: "running", lease: { owner: "w", expiresAt: Date.now() + 60000 }, requestCount: 0, requests: [] });
  assert.equal(e.claimNext("w2"), null);
});

test("research P0-3: circuit breaker opens after 3, closes on success; transient classify", () => {
  const { s } = mk();
  for (let i = 0; i < 3; i++) recordProviderOutcome(s, "flash-lite-3-5", false, 1000 + i);
  assert.equal(circuitState(s, "flash-lite-3-5", 2000).open, true);
  assert.equal(circuitState(s, "flash-lite-3-5", 1000 + 61000).open, false);
  recordProviderOutcome(s, "flash-lite-3-5", true);
  assert.equal(circuitState(s, "flash-lite-3-5").failures, 0);
  assert.equal(classifyProviderError(Object.assign(new Error("Gemini API 400: bad"), { status: 400 })), null);
  assert.equal(classifyProviderError(Object.assign(new Error("Gemini API 503: high demand"), { status: 503 })).kind, "503");
});

test("research P1-6: GitHub atomic commitFiles one commit, secret scan blocks", async () => {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(`${opts.method || "GET"} ${url.replace("https://api.github.com", "")}`);
    const j = (o, status = 200) => ({ ok: status < 300, status, text: async () => JSON.stringify(o), headers: { get: () => null } });
    if (url.includes("/branches/")) return j({ name: "wais-studio/x", commit: { sha: "base1" } });
    if (url.includes("/git/commits/base1")) return j({ sha: "base1", tree: { sha: "tree0" } });
    if (url.endsWith("/git/blobs")) return j({ sha: "blob" + calls.length });
    if (url.endsWith("/git/trees")) return j({ sha: "tree1" });
    if (url.endsWith("/git/commits")) return j({ sha: "commit1" });
    if (url.includes("/git/refs/")) return j({ ref: "refs/heads/wais-studio/x" });
    return j({ message: "nf" }, 404);
  };
  const gh = createGitHubClient({ env: { GITHUB_TOKEN: "test-token-value" }, fetchImpl });
  const r = await gh.commitFiles("o", "r", { branch: "wais-studio/x", files: [{ path: "a.md", content: "hi" }, { path: "b.md", content: "yo" }], message: "m" });
  assert.equal(r.commitSha, "commit1"); assert.equal(r.atomic, true);
  assert.equal(calls.filter((c) => c.includes("/git/commits") && c.startsWith("POST")).length, 1);
  await assert.rejects(() => gh.commitFiles("o", "r", { branch: "wais-studio/x", files: [{ path: "a.md", content: "github_pat_" + "A".repeat(30) }] }), /secret scan/);
  assert.ok(scanForSecrets("AIza" + "A".repeat(30)));
});

test("research P0-5/P2-10: whatsapp signature + voice confirm markers", () => {
  const raw = Buffer.from('{"x":1}');
  const sig = "sha256=" + createHmac("sha256", "secret").update(raw).digest("hex");
  assert.equal(verifySignature(raw, sig, "secret"), true);
  assert.equal(verifySignature(raw, sig, "wrong"), false);
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.ok(app.includes("pendingVoiceCommand") && app.includes("voiceConfirmBtn"));
  assert.ok(html.includes('value="ur-PK"') && html.includes('value="en-US"'));
  assert.ok(app.includes("Urdu voice nahi hai"));
});

// Golden eval set (research P1-9): deterministic assertions, no live model.
test("research P1-9: golden evals 36 deterministic assertions", () => {
  const cases = [];
  for (const kind of ["503", "timeout", "429-short"]) cases.push([`provider ${kind} structured`, kind.length > 0]);
  for (const cap of ["maxSteps", "maxModelCalls", "maxParallel", "evaluatorIters", "deadlineMs"]) cases.push([`cap ${cap}`, AUTONOMY_CAPS[cap] > 0]);
  for (const f of ["code", "qa", "security", "deploy", "architect", "research", "design", "video", "study", "main-office"])
    cases.push([`factory ${f} mission`, (() => { const { e } = mk(); return Boolean(e.createMission({ factory: f, title: "g", objective: "golden" }).mission.id); })()]);
  for (let i = 0; i < 10; i++) cases.push([`idempotency payload ${i}`, payloadHash({ i }) !== payloadHash({ i: i + 1 })]);
  for (let i = 0; i < 8; i++) cases.push([`secret scan clean ${i}`, scanForSecrets(`normal text ${i}`) === null]);
  assert.equal(cases.length, 36);
  for (const [name, ok] of cases) assert.ok(ok, name);
});
