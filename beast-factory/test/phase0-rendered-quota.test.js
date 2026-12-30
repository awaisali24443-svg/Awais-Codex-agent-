// Phase0 Task1/2 (2026-12-31): chai 5/5 done but menu/hours rendered
// empty; dental Design timed out with Helium quota 20/20 and sat 60m.
// Rendered DOM gate + quota rotation + supervisor backoff cap.
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine, PROVIDER_RETRY_BACKOFF_MS } from "../modules/missions/backend.js";
import { fullQaGate, renderedDomGate } from "../modules/orchestration/better.js";
import { runNext } from "../modules/workers/backend.js";
import { selectSupervisorCandidate } from "../modules/supervisor/backend.js";
import { rotationCandidates } from "../modules/models/backend.js";

const pad = `<p>${"Fresh chai and snacks for families students travellers in Shabqadar bazaar every day. ".repeat(8)}</p>`;
const page = (inner, script = "") => [{ name: "index.html", content:
  `<!doctype html><html lang="en"><head><title>Subah Ki Chai</title><meta name="viewport" content="width=device-width"><meta name="description" content="chai dhaba menu hours location"></head><body><h1>Subah Ki Chai</h1>${pad}${inner}<script>${script}</script></body></html>` }];
const OBJ = "Build a landing page website: menu with prices in Rs, opening hours, location";
const SECTIONS = `<section id="menu"><h2>Menu</h2><div id="menuList"></div></section>
<section id="hours"><h2>Hours</h2><div id="hoursList"></div></section>
<section id="location"><h2>Location</h2><p>Main Bazaar, Shabqadar</p></section>`;

test("rendered gate: JS data that never reaches DOM blocks (wrong id)", () => {
  const r = fullQaGate(page(SECTIONS,
    `const items=[["Chai",80],["Paratha",60],["Anda",50]];
     document.getElementById("menu-items").innerHTML=items.map(i=>i[0]+" Rs "+i[1]).join("");`), OBJ);
  assert.equal(r.ok, false);
  assert.ok(r.findings.some((f) => f.check === "objective-content" && /renders empty/.test(f.detail)),
    JSON.stringify(r.findings));
});

test("rendered gate: dynamic menu+hours that actually render pass", () => {
  const r = fullQaGate(page(SECTIONS,
    `const items=[["Chai",80],["Paratha",60],["Anda",50]];
     document.getElementById("menuList").innerHTML=items.map(i=>"<p>"+i[0]+" Rs "+i[1]+"</p>").join("");
     document.getElementById("hoursList").textContent="Open 7 am to 11 pm daily";`), OBJ);
  assert.equal(r.ok, true, JSON.stringify(r.findings));
  assert.ok(r.renderedDom.sections.some((s) => s.section === "menu" && s.renderedChars > 20));
});

test("rendered gate: empty hours container blocks even with full menu", () => {
  const r = fullQaGate(page(SECTIONS,
    `document.getElementById("menuList").innerHTML="<p>Chai Rs 80</p><p>Paratha Rs 60</p><p>Anda Rs 50</p>";`), OBJ);
  assert.equal(r.ok, false);
  assert.ok(r.findings.some((f) => /hours section renders empty/.test(f.detail)), JSON.stringify(r.findings));
});

test("rendered gate: static list menu without container still passes", () => {
  const r = renderedDomGate(page(
    `<section><h2>Menu</h2><ul><li>Chai Rs 80</li><li>Paratha Rs 60</li><li>Anda Rs 50</li></ul></section>
     <section id="hours"><p>Open 7 am to 11 pm</p></section>
     <section id="location"><p>Main Bazaar, Shabqadar</p></section>`), OBJ);
  assert.equal(r.ok, true, JSON.stringify(r.findings));
});

test("quota rotation: exhausted Helium rotates to a model with room, no manual step", async () => {
  const store = new Store(null), engine = new Engine(store);
  // Helium 20/20 today (live Phase0 state).
  for (let i = 0; i < 20; i++)
    store.insert("quotaLedger", { missionId: `old-${i}`, lane: "brain", modelId: "helium",
      model: "gemini-helium", units: 1, day: new Date().toISOString().slice(0, 10),
      status: "spent", requestNumber: 1, idempotencyKey: `quota:old-${i}:req1` });
  assert.equal(engine.quotaRoomFor({ modelId: "helium", apiModel: "gemini-helium", lane: "brain", rpd: 20 }), false);
  const chain = rotationCandidates({ modelId: "helium", lane: "brain", engine: "generateContent" });
  assert.ok(chain.length >= 3 && !chain.some((c) => c.modelId === "helium"));
  const { mission } = engine.createMission({ factory: "design", title: "Design polish",
    objective: "polish the dental clinic page design", modelId: "helium" });
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(String(url));
    const prompt = JSON.parse(opts.body).contents[0].parts[0].text;
    const skills = [...prompt.matchAll(/\{"skill":"([^"]+)","how"/g)].map((m) => m[1]);
    const text = JSON.stringify({ status: "done", summary: "design done", artifacts: ["design-notes"],
      evidence: ["proof"], risks: [], next: "none",
      skills_applied: skills.map((s) => ({ skill: s, how: `applied ${s}` })) });
    return { ok: true, status: 200, headers: { get: () => "application/json" },
      json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }),
      text: async () => text };
  };
  const r = await runNext(engine, { missionId: mission.id, env: { GEMINI_API_KEY: "test-key" }, fetchImpl });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(!calls.some((u) => u.includes("gemini-helium")), calls.join(","));
  const after = store.get("missions", mission.id);
  assert.notEqual(after.resolvedModelId, "helium");
  assert.equal(after.modelSource, "quota-rotation");
});

test("supervisor: far-future backoff does not stall lease-expired child root", () => {
  const now = Date.now();
  const root = { id: "root1", parentMissionId: null, status: "running", createdAt: new Date(now - 3600000).toISOString(),
    plan: { steps: [{}, {}, {}] },
    orchestration: { state: "running", steps: [{ n: 1, status: "done" }, { n: 2, status: "pending" }],
      nextResumeAt: new Date(now + 3600000).toISOString() },
    lease: { owner: "main-office:orchestrator:x", expiresAt: now - 1000, heartbeatAt: now - 3600000 } };
  const child = { id: "child1", parentMissionId: "root1", rootMissionId: "root1", status: "running",
    createdAt: new Date(now - 3500000).toISOString(),
    lease: { owner: "main-office:orch-2", expiresAt: now - 1000, heartbeatAt: now - 3500000 } };
  const cand = selectSupervisorCandidate([root, child], { now });
  assert.equal(cand?.mission.id, "root1");
  assert.deepEqual(PROVIDER_RETRY_BACKOFF_MS, [15000, 45000, 120000]);
});
