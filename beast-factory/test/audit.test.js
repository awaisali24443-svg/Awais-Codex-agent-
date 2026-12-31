// Real-user audit regression tests (Awais, 2026-12-24: "test karte raho
// aik real user ki tarah jab tak ready na ho jaye"). Each test pins a
// defect found by walking the app like a user, UI to actual work.
import { test } from "node:test";
import { APP_JS_MODULES } from "./app-js-source.js";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { Store } from "../src/db.js";
import { Engine } from "../src/engine.js";
import { runMission, runNext } from "../src/workers.js";
import { createClientProject, runProjectPipeline, approveGate } from "../src/pipeline.js";
import { createApp } from "../src/server.js";
import { selectSkills } from "../src/skills.js";
import { parseVoiceCommand, sanitizeVoiceSettings } from "../src/voice.js";

const mockEnv = { BEAST_MOCK: "1" };
const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };

test("audit: client-sent estimate cannot bypass quota", async () => {
  const { engine } = fresh();
  engine.createMission({ factory: "architect", title: "A", objective: "x", estimate: -50 });
  const r = await runNext(engine, { factory: "architect", env: mockEnv });
  assert.equal(r.ok, true);
  assert.equal(engine.quotaUsed("brain"), 1, "one request = one unit, whatever the client sent");
});

test("audit: blocked mission can be requeued after the cause is fixed", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "code", title: "C", objective: "build" });
  let r = await runNext(engine, { factory: "code", env: {} }); // no key
  assert.equal(r.reason, "key_not_configured");
  assert.equal(store.get("missions", mission.id).status, "blocked");
  engine.requeueMission(mission.id); // key added -> retry
  r = await runNext(engine, { factory: "code", env: mockEnv });
  assert.equal(r.ok, true);
  assert.equal(store.get("missions", mission.id).requestCount, 1);
  assert.throws(() => engine.requeueMission(mission.id), /only blocked\/failed/);
});

test("audit: model network error blocks honestly, quota spent, not stuck running", async () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "find" });
  const c = engine.claimNext("w1");
  const r = await runMission(engine, c, { workerId: "w1", env: { GEMINI_API_KEY: "test" },
    fetchImpl: async () => { throw new Error("network down"); } });
  assert.equal(r.ok, false); assert.equal(r.reason, "model_error");
  const m = store.get("missions", mission.id);
  assert.equal(m.status, "blocked"); assert.match(m.blockedReason, /network down/);
  assert.equal(m.requestCount, 1);
  assert.equal(engine.quotaEntriesFor(mission.id)[0].status, "spent");
  engine.requeueMission(mission.id); // repair request still available
  const r2 = await runNext(engine, { factory: "research", env: mockEnv });
  assert.equal(r2.ok, true);
  assert.equal(store.get("missions", mission.id).requestCount, 2);
});

test("audit: per-model RPD cap enforced inside lane budget", async () => {
  const { engine } = fresh();
  let ok = 0;
  for (let i = 0; i < 25; i++) {
    engine.createMission({ factory: "architect", title: "H" + i, objective: "x", modelId: "helium" });
    if ((await runNext(engine, { factory: "architect", env: mockEnv })).ok) ok++;
  }
  assert.equal(ok, 20, "Helium RPD is 20 even though Brain lane budget is 100");
});

test("audit: rejecting every starter skill does not block missions forever", async () => {
  const { store, engine } = fresh();
  for (const n of ["research", "competitor-profiling", "defuddle"])
    store.insert("skillStates", { factory: "research", skillName: n, state: "rejected" });
  engine.createMission({ factory: "research", title: "R", objective: "x" });
  const r = await runNext(engine, { factory: "research", env: mockEnv });
  assert.equal(r.ok, true);
  // Top-3 always (2026-12-28): rejected starters are excluded and the
  // next-best eligible skills fill the three slots — never blocked, and
  // a rejected skill is never injected.
  assert.equal(r.evidence.skills_applied.length, 3);
  for (const n of ["research", "competitor-profiling", "defuddle"])
    assert.ok(!r.evidence.skills_applied.some((x) => x.skill === n), `rejected ${n} not injected`);
});

test("audit: adopted skills capped at 3 injected (top-3 relevance)", () => {
  const { store } = fresh();
  const names = JSON.parse(readFileSync(new URL("../data/skills.json", import.meta.url), "utf8"))
    .skills.filter((s) => s.factory === "code").map((s) => s.name);
  for (const n of names) store.insert("skillStates", { factory: "code", skillName: n, state: "adopted" });
  const picked = selectSkills(store, "code", "build a website with tests");
  assert.equal(picked.length, 3, "top-3 cap even when everything is adopted");
  assert.ok(picked.every((x) => x.source === "adopted"));
});

test("audit: pipeline runs only its own project, no fake handover", async () => {
  const { store, engine } = fresh();
  engine.createMission({ factory: "architect", title: "Personal spec", objective: "mine" });
  const { project } = createClientProject(store, { clientName: "C", projectName: "P", intake: { features: ["F"] } });
  const noKey = await runProjectPipeline(engine, project.id, { env: {}, autoApprove: true });
  assert.equal(noKey.handover, undefined, "no handover when nothing ran");
  assert.notEqual(store.get("projects", project.id).stage, "handover");
  assert.equal(store.all("missions", (m) => m.title === "Personal spec")[0].status, "queued",
    "pipeline must not run/verify a personal mission");
  // Cause fixed: pipeline retry requeues blocked missions and completes.
  const done = await runProjectPipeline(engine, project.id, { env: mockEnv, autoApprove: true, autoVerify: true });
  assert.ok(done.handover);
  assert.equal(store.get("projects", project.id).stage, "handover");
  assert.equal(store.all("missions", (m) => m.title === "Personal spec")[0].status, "queued");
});

test("audit: same personal task can be added again after finishing; different objective is a new task", async () => {
  const { engine } = fresh();
  engine.createMission({ factory: "qa", title: "Same", objective: "first" });
  const dupActive = engine.createMission({ factory: "qa", title: "Same", objective: "first" });
  assert.equal(dupActive.deduplicated, true, "active duplicate still deduped");
  const other = engine.createMission({ factory: "qa", title: "Same", objective: "different work" });
  assert.equal(other.deduplicated, false);
  const ran = await runNext(engine, { factory: "qa", env: mockEnv });
  engine.verifyMission(ran.mission.id, { pass: true }); // now done
  const again = engine.createMission({ factory: "qa", title: "Same", objective: "first" });
  assert.equal(again.deduplicated, false, "finished task can be re-added");
});

test("audit: intake features string, gate validation, voice parser/settings edges", () => {
  const { store } = fresh();
  const { project } = createClientProject(store, { clientName: "C", projectName: "P", intake: { features: "Billing, Reports" } });
  assert.deepEqual(project.intake.features, ["Billing", "Reports"]);
  assert.throws(() => approveGate(store, project.id, "whatever"), /unknown gate/);
  assert.equal(parseVoiceCommand("code factory status batao").action, "read-status");
  assert.equal(parseVoiceCommand("code factory status batao").factory, "code");
  assert.equal(sanitizeVoiceSettings({ pitch: "abc", rate: "xyz" }).pitch, 1);
  assert.equal(sanitizeVoiceSettings({ pitch: "abc" }).rate, 1);
});

test("audit: corrupt store file recovers instead of crashing every request", () => {
  const path = "/tmp/beast-audit-corrupt-store.json";
  writeFileSync(path, "{corrupt json!!!");
  const store = new Store(path);
  assert.deepEqual(store.all("missions"), []);
  assert.ok(readdirSync("/tmp").some((f) => f.startsWith("beast-audit-corrupt-store.json.corrupt-")), "corrupt copy quarantined");
  rmSync(path, { force: true });
});

test("audit: HTTP validation — bad JSON, junk skill, XSS voice note, 404s, icon, requeue", async () => {
  const env = { BEAST_ACCESS_KEY: "testkey123", BEAST_MOCK: "1", BEAST_VAULT_SECRET: "s" };
  const { server } = createApp({ store: new Store(null), env });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { "x-access-key": "testkey123", "content-type": "application/json" };
  try {
    let r = await fetch(base + "/api/missions", { method: "POST", headers: H, body: "{bad" });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /valid JSON/);
    r = await fetch(base + "/api/skills/state", { method: "POST", headers: H, body: JSON.stringify({ factory: "nope", skillName: "ghost", state: "adopted" }) });
    assert.equal(r.status, 400);
    r = await fetch(base + "/api/projects/nope/report", { headers: H });
    assert.equal(r.status, 404);
    const created = await (await fetch(base + "/api/missions", { method: "POST", headers: H, body: JSON.stringify({ factory: "qa", title: "T", objective: "O" }) })).json();
    r = await fetch(`${base}/api/missions/${created.mission.id}/voice-notes`, { method: "POST", headers: H,
      body: JSON.stringify({ dataUrl: 'x" onerror="alert(1)' }) });
    assert.equal(r.status, 400, "non-audio dataUrl rejected");
    r = await fetch(base + "/icon.svg"); assert.equal(r.status, 200);
    r = await fetch(base + "/favicon.ico"); assert.equal(r.status, 200);
    const manifest = await (await fetch(base + "/manifest.webmanifest")).json();
    assert.ok(manifest.icons?.length, "manifest has icons");
    const html = await (await fetch(base + "/")).text();
    for (const marker of ["projectsCard", "projectForm", "toast", "ephemeralBanner", "clearKeyBtn", "Write your task — Awais Codex completes it."])
      assert.ok(html.includes(marker), `UI marker ${marker}`);
    const js = (await Promise.all(APP_JS_MODULES.map(async (n) => (await fetch(base + "/app-js/" + n)).text()))).join("\n"); // frontend modules (was /app.js)
    for (const marker of ["data-requeue", "data-reject", "renderProjects", "run-pipeline", "change-requests"])
      assert.ok(js.includes(marker), `JS marker ${marker}`);
    const state = await (await fetch(base + "/api/state", { headers: H })).json();
    assert.ok(Array.isArray(state.approvals)); assert.ok(state.server);
    assert.equal(typeof state.models[0].usedToday, "number");
  } finally { server.close(); }
});

test("audit: vercel rewrites cover every asset the UI requests", () => {
  const root = new URL("../", import.meta.url);
  const vercel = JSON.parse(readFileSync(new URL("vercel.json", root), "utf8"));
  const sources = vercel.rewrites.map((r) => r.source);
  const html = readFileSync(new URL("public/index.html", root), "utf8");
  const refs = [...html.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(refs.length >= 4);
  for (const ref of refs) assert.ok(sources.includes(ref), `rewrite missing for ${ref} (live 404)`);
  assert.ok(sources.includes("/api/:path*") && sources.includes("/healthz"));
  assert.match(vercel.functions["api/index.js"].includeFiles, /data\/skills\.json/);
  assert.ok(existsSync(new URL("data/skills.json", root)), "skills.json present for bundle");
});
