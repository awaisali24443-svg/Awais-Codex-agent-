import { test } from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { registerArtifact, publicArtifact, validateEvidence, salvageArtifactBodies } from "../modules/evidence/backend.js";
import { hasBody, isSummaryStub } from "../modules/preview-deploy/backend.js";
import { runMission } from "../modules/workers/backend.js";
import { createApp } from "../src/server.js";

const HTML = `<!doctype html><html><head><title>Noor Coffee</title></head><body><h1>Noor Coffee</h1>${"<p>menu</p>".repeat(120)}</body></html>`;
const js = readAppJs();
const tmpStore = () => new Store(`/tmp/wais-core-${Date.now()}-${Math.random()}.json`);
async function serve(opts = {}) {
  const store = opts.store || tmpStore();
  const { server } = createApp({ store, env: { ...process.env, BEAST_MOCK: "1", ...(opts.env || {}) }, fetchImpl: opts.fetchImpl });
  await new Promise((r) => server.listen(0, r));
  return { store, server, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const post = (base, path, body) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("core: mission card is created+persisted BEFORE planner replies", async () => {
  let releasePlanner; const gate = new Promise((r) => releasePlanner = r);
  let plannerCalled = false;
  const fetchImpl = async () => { plannerCalled = true; await gate;
    return { ok: true, status: 200, headers: { get: () => "application/json" },
      json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ goal: "g", summary: "s", steps: [
        { title: "Scope", owner: "main-office", detail: "scope it", check: "ok" },
        { title: "Build the working artifact", owner: "code", detail: "build html", check: "exists" },
        { title: "Verify", owner: "qa", detail: "check it", check: "passes" }] }) }] } }] }),
      text: async () => "" }; };
  const app = await serve({ env: { BEAST_MOCK: "0", GEMINI_API_KEY: "test-key-123456" }, fetchImpl });
  try {
    const pending = post(app.base, "/api/missions", { factory: "main-office", title: "Noor Coffee",
      objective: "Build a landing page for Noor Coffee", idempotencyKey: "submit-noor-1" });
    // While planner is still hanging, the card must already exist.
    for (let i = 0; i < 50 && !plannerCalled; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(plannerCalled, true);
    const during = app.store.all("missions");
    assert.equal(during.length, 1, "card exists during planning, not after");
    assert.equal(during[0].submission.state, "planning");
    assert.equal(during[0].status, "queued");
    // Run during planning: visible 409 reason, never silent.
    const early = await post(app.base, "/api/run-next", { missionId: during[0].id });
    assert.equal(early.status, 409);
    assert.match((await early.json()).detail, /still being planned/);
    releasePlanner();
    const r = await pending; assert.equal(r.status, 201);
    const { mission } = await r.json();
    assert.equal(mission.factory, "code"); assert.equal(mission.submission.state, "planned");
    // Retry with same submission key finds same mission (timeout-after-save).
    const again = await (await post(app.base, "/api/missions", { factory: "main-office", title: "Noor Coffee",
      objective: "Build a landing page for Noor Coffee", idempotencyKey: "submit-noor-1" })).json();
    assert.equal(again.deduplicated, true); assert.equal(again.mission.id, mission.id);
    assert.equal(app.store.all("missions").length, 1);
  } finally { releasePlanner(); app.close(); }
});

test("core: provider failure/timeout surfaces on card, never silent", async () => {
  const store = tmpStore(); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "code", title: "Noor Coffee",
    objective: "Build a landing page for Noor Coffee" });
  const claimed = engine.claimMission(mission.id, "w1");
  const fetchImpl = async () => { const e = new Error("aborted"); e.name = "TimeoutError"; throw e; };
  const r = await runMission(engine, claimed, { env: { GEMINI_API_KEY: "test-key-123456" }, fetchImpl,
    sleepImpl: async () => {}, random: () => 0 });
  // Phase0: all models timed out on a page mission -> deterministic
  // template page delivered (verify), failure surfaced in evidence,
  // never silent and never a dead block.
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.templateFallback, true);
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "verify");
  assert.match(m.evidence.summary, /models unavailable|timed out/i, "exact reason on the card");
});

test("core: build done with summary-only artifact is blocked, not verify", async () => {
  const store = tmpStore(); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "code", title: "Noor Coffee",
    objective: "Build a landing page for Noor Coffee" });
  const skills = (await import("../modules/skills/backend.js")).selectSkills(store, "code", mission.objective);
  const ev = { status: "done", summary: "Complete page built, 26775 bytes",
    artifacts: [{ name: "index.html", summary: "26775 bytes complete page" }],
    evidence: ["claimed"], risks: [], next: "none",
    skills_applied: skills.map((s) => ({ skill: s.name, how: "used" })) };
  const v = validateEvidence(ev, skills, mission);
  assert.equal(v.ok, false);
  assert.match(v.errors.join(";"), /build deliverable missing/);
  // Full body passes and stores byte-identical.
  ev.artifacts = [{ name: "index.html", content: HTML, summary: "landing" }];
  assert.equal(validateEvidence(ev, skills, mission).ok, true);
});

test("core: HTML emitted outside content is salvaged as real body", () => {
  const ev = { status: "done", summary: "built", artifacts: ["index.html"],
    evidence: [`page: ${HTML}`], risks: [], next: "none", skills_applied: [] };
  salvageArtifactBodies(ev, null);
  assert.equal(ev.artifacts[0].name, "index.html");
  assert.equal(ev.artifacts[0].content, HTML);
});

test("core: legacy 896-byte prose stub is summary-only + regenerate path", async () => {
  const store = tmpStore();
  const stub = store.insert("artifacts", { name: "index.html", version: 7, missionId: null,
    content: "Summary: complete Noor Coffee page, 26775 bytes. ".repeat(18), summary: "", bytes: 896 });
  assert.equal(isSummaryStub(stub), true);
  assert.equal(hasBody(stub), false);
  assert.equal(publicArtifact(stub).summaryOnly, true);
  assert.equal(publicArtifact(stub).hasContent, false);
  const app = await serve({ store });
  try {
    assert.equal((await fetch(`${app.base}/preview/${stub.id}`)).status, 409);
    assert.equal((await fetch(`${app.base}/api/artifacts/${stub.id}/download`)).status, 409);
    const regen = await post(app.base, `/api/artifacts/${stub.id}/regenerate`, {});
    assert.equal(regen.status, 201);
    const { mission } = await regen.json();
    assert.equal(mission.factory, "code");
    assert.match(mission.objective, /complete working artifact/);
    // Real body: preview renders it, download byte-identical.
    const real = registerArtifact(store, { name: "index.html", content: HTML, summary: "s", missionId: mission.id });
    assert.ok(real.bytes > 896);
    assert.equal(await (await fetch(`${app.base}/preview/${real.id}`)).text(), HTML);
    assert.equal(await (await fetch(`${app.base}/api/artifacts/${real.id}/download`)).text(), HTML);
  } finally { app.close(); }
});

test("core: client submit always yields pending or persistent error card", () => {
  for (const needle of ["localSubmissions", "submissionCardsHtml", "data-sub-retry",
    "submission failed", "idempotencyKey: row.id", "upsertSubmission({ ...row, state: \"pending\"",
    "state: \"error\"", "waisSubmissions", "data-art-regen"])
    assert.ok(js.includes(needle), needle);
  assert.ok(!js.includes("Check the card; its status will update there"),
    "old false timeout promise gone");
});
