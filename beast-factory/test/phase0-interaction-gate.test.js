// Phase0 all-5 (2026-12-31): artifacts rendered, JS controls dead.
// Interaction QA click/type/submit simulation + gate-fix claim priority
// + Gemini 503 ladder rotation.
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { interactionGate, fullQaGate } from "../modules/orchestration/better.js";
import { selectSupervisorCandidate } from "../modules/supervisor/backend.js";
import { runNext } from "../modules/workers/backend.js";

const pad = `<p>${"Fresh quality service for families in Shabqadar and Charsadda every day. ".repeat(8)}</p>`;
const page = (inner, script = "") => [{ name: "index.html", content:
  `<!doctype html><html lang="en"><head><title>Test</title><meta name="viewport" content="width=device-width"><meta name="description" content="test page description here"></head><body><h1>Test</h1>${pad}${inner}<script>${script}</script></body></html>` }];

test("interaction: dead +Add button blocks, working add-to-total passes", () => {
  const inner = `<section id="menu"><p>Chai Rs 80</p><p>Paratha Rs 60</p><p>Anda Rs 50</p>
    <button class="add" data-price="80">+ Add</button></section>
    <div id="cart">0 items Total Rs <span id="total">0</span></div>`;
  const obj = "chai dhaba menu prices order button add to cart";
  const dead = interactionGate(page(inner, `document.querySelector(".add").addEventListener("click",()=>{});`), obj);
  assert.equal(dead.ok, false);
  assert.ok(dead.findings.some(f => /add-to-cart/.test(f.check)), JSON.stringify(dead.findings));
  const live = interactionGate(page(inner,
    `let t=0;document.querySelector(".add").addEventListener("click",e=>{t+=+e.target.dataset.price;
      document.getElementById("total").textContent=t;});`), obj);
  assert.equal(live.ok, true, JSON.stringify(live.findings));
});

test("interaction: Book button that never opens modal blocks, working modal+form passes", () => {
  const inner = `<section id="services"><p>Cleaning Rs 2000 filling Rs 3000 root canal Rs 8000 for patients</p></section>
    <button id="bookBtn">Book Appointment</button>
    <dialog id="bookModal"><form id="bookForm"><input name="patient" required>
    <input name="phone" type="tel" required><button type="submit">Confirm</button></form>
    <p id="msg"></p></dialog>`;
  const obj = "dental clinic services prices book appointment modal validation success";
  const dead = interactionGate(page(inner, ``), obj);
  assert.equal(dead.ok, false);
  assert.ok(dead.findings.some(f => /modal/.test(f.check)), JSON.stringify(dead.findings));
  const live = interactionGate(page(inner,
    `document.getElementById("bookBtn").addEventListener("click",()=>document.getElementById("bookModal").showModal());
     document.getElementById("bookForm").addEventListener("submit",e=>{e.preventDefault();
       document.getElementById("msg").textContent="Appointment booked successfully";});`), obj);
  assert.equal(live.ok, true, JSON.stringify(live.findings));
});

test("interaction: empty calculator options/total blocks, working calculator passes", () => {
  const obj = "tailor order calculator cloth suit quantity urgent live total breakdown";
  const dead = interactionGate(page(
    `<div id="clothOptions"></div><div id="suitOptions"></div>
     <input id="qty" type="number" value="1"><label><input id="urgent" type="checkbox"> Urgent</label>
     <p>Total Rs <span id="total">0</span></p>`, ``), obj);
  assert.equal(dead.ok, false);
  assert.ok(dead.findings.some(f => /calculator/.test(f.check)), JSON.stringify(dead.findings));
  const live = interactionGate(page(
    `<select id="cloth"><option value="">Select cloth</option><option value="2000">Cotton</option><option value="3500">Wool</option></select>
     <input id="qty" type="number" value="1"><label><input id="urgent" type="checkbox"> Urgent</label>
     <p>Total Rs <span id="total">0</span></p>`,
    `function calc(){let t=(+document.getElementById("cloth").value||0)*(+document.getElementById("qty").value||1);
       if(document.getElementById("urgent").checked)t+=500;
       document.getElementById("total").textContent=t;}
     document.querySelectorAll("select,input").forEach(el=>el.addEventListener("change",calc));`), obj);
  assert.equal(live.ok, true, JSON.stringify(live.findings));
});

test("interaction: search that does not filter blocks, working search passes", () => {
  const inner = `<input id="search" type="search" placeholder="Search items">
    <ul id="items"><li class="item">Chini 5kg</li><li class="item">Atta 10kg</li><li class="item">Chai patti</li></ul>
    <p id="count">3 of 3</p>`;
  const obj = "kiryana inventory add edit delete search total localStorage";
  const dead = interactionGate(page(inner, ``), obj);
  assert.equal(dead.ok, false);
  assert.ok(dead.findings.some(f => /search/.test(f.check)), JSON.stringify(dead.findings));
  const live = interactionGate(page(inner,
    `document.getElementById("search").addEventListener("input",e=>{
       const q=e.target.value.toLowerCase();let n=0;
       document.querySelectorAll(".item").forEach(li=>{const show=li.textContent.toLowerCase().includes(q);
         li.style.display=show?"":"none";if(show)n++;});
       document.getElementById("count").textContent=n+" of 3";});`), obj);
  assert.equal(live.ok, true, JSON.stringify(live.findings));
});

test("interaction: wired into fullQaGate as blocker (repair loop trigger)", () => {
  const r = fullQaGate(page(
    `<section id="menu"><p>Chai Rs 80</p><p>Paratha Rs 60</p><p>Anda Rs 50</p>
     <button class="add">+ Add</button></section><div>Total Rs <span id="total">0</span></div>
     <section id="hours"><p>Open 7 am to 11 pm</p></section>
     <section id="location"><p>Main Bazaar Shabqadar</p></section>`, ``),
    "landing page website menu prices hours location add to cart order");
  assert.equal(r.ok, false);
  assert.ok(r.interaction && r.findings.some(f => f.check.startsWith("interaction:")));
});

test("supervisor: gate-repair root selected first despite backoff and newer roots", () => {
  const now = Date.now();
  const gateRoot = { id: "gate-root", parentMissionId: null, status: "running",
    createdAt: new Date(now - 3600000).toISOString(),
    orchestration: { state: "running", nextResumeAt: new Date(now + 3600000).toISOString(),
      steps: [{ n: 1, status: "done" }, { n: 7, status: "pending", gateRepair: "executable" }] },
    lease: { owner: "main-office:orchestrator:x", expiresAt: now - 1000, heartbeatAt: now - 3600000 } };
  const fresh = { id: "fresh", parentMissionId: null, status: "queued",
    createdAt: new Date(now - 60000).toISOString(), submission: { state: "planning", at: new Date(now - 120000).toISOString() } };
  const cand = selectSupervisorCandidate([fresh, gateRoot], { now });
  assert.equal(cand.mission.id, "gate-root");
  assert.equal(cand.reason, "gate_repair");
});

test("provider 503: ladder rotates to another model at request 3+, no manual reclaim", async () => {
  const store = new Store(null), engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "security", title: "Security gate",
    objective: "check the page for secrets", modelId: "helium" });
  // Requests 1-2 already died on 503 (chai Security shape).
  store.update("missions", mission.id, { requestCount: 2,
    requests: [{ n: 1, modelId: "helium" }, { n: 2, modelId: "flash-lite-3-5" }],
    resolvedModelId: "flash-lite-3-5",
    providerFailure: { kind: "503", requestCount: 2 }, status: "blocked",
    blockedReason: "model request failed: Gemini API 503 high demand" });
  engine.requeueMission(mission.id);
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(String(url));
    if (calls.length === 1) // first ladder model 503s again
      return { ok: false, status: 503, headers: { get: () => "application/json" },
        json: async () => ({ error: { message: "high demand" } }),
        text: async () => JSON.stringify({ error: { message: "high demand" } }) };
    const prompt = JSON.parse(opts.body).contents[0].parts[0].text;
    const skills = [...prompt.matchAll(/\{"skill":"([^"]+)","how"/g)].map(m => m[1]);
    const text = JSON.stringify({ status: "done", summary: "security ok", artifacts: ["security-notes"],
      evidence: ["proof"], risks: [], next: "none",
      skills_applied: skills.map(s => ({ skill: s, how: `applied ${s}` })) });
    return { ok: true, status: 200, headers: { get: () => "application/json" },
      json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }),
      text: async () => text };
  };
  const r = await runNext(engine, { missionId: mission.id,
    env: { GEMINI_API_KEY: "test-key" }, fetchImpl, sleepImpl: async () => {} });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(calls.length >= 2, "503 at request 3 must auto-rotate, not block");
  assert.notEqual(calls[0], calls[1], "rotation must switch model");
});

test("interaction: WhatsApp order button objective does not demand a cart", () => {
  const inner = `<section id="menu"><p>Doodh Patti Rs 150</p><p>Kashmiri Chai Rs 250</p>
    <p>Bun Kebab Rs 200</p><p>Paratha Rs 80</p>
    <a href="https://wa.me/923001234567">Order on WhatsApp</a></section>`;
  const wa = interactionGate(page(inner), "chai dhaba landing page menu prices WhatsApp order button");
  assert.equal(wa.ok, true, JSON.stringify(wa.findings));
  const cart = interactionGate(page(inner), "chai dhaba menu add to cart cart total WhatsApp order");
  assert.equal(cart.ok, false);
  assert.ok(cart.findings.some(f => /add-to-cart/.test(f.check)), JSON.stringify(cart.findings));
});

test("interaction: bare + quantity button counts as add control", () => {
  const inner = `<section id="menu"><p>Chai Rs 150</p>
    <button class="qty-plus" data-price="150">+</button></section>
    <div id="cart">0 items Total Rs <span id="total">0</span></div>`;
  const live = interactionGate(page(inner,
    `let t=0;document.querySelector(".qty-plus").addEventListener("click",e=>{t+=+e.target.dataset.price;
      document.getElementById("total").textContent=t;});`),
    "chai dhaba menu add to cart");
  assert.equal(live.ok, true, JSON.stringify(live.findings));
});
