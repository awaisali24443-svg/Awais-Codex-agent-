// Refine round 2026-12-26 — regression tests for the line-by-line audit fixes:
// transition-log `from` capture, UTF-8 body decoding across chunk splits,
// mergeStates field-deletion crash, error-status mapping (400/409/429),
// WhatsApp per-message error isolation, team-bus parentless cycle scope +
// execute finalize-after-crash, store identity hardening, intake whitelist.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Store, mergeStates, emptyState } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { createApp } from "../src/server.js";
import { processInbound, pollWhatsAppAgent } from "../modules/whatsapp/backend.js";
import { createServiceRequest, executeServiceRequest, servicesForFactory } from "../modules/team-bus/backend.js";
import { buildContextPack } from "../modules/workers/backend.js";
import { createClientProject } from "../modules/pipeline/backend.js";

const AWAIS = "923001234567";
const fresh = () => { const store = new Store(null); return { store, engine: new Engine(store) }; };
async function serve(env = { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" }) {
  const store = new Store(null);
  const { server } = createApp({ store, env });
  await new Promise((r) => server.listen(0, r));
  return { store, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const H = { "content-type": "application/json", "x-access-key": "k" };

test("refine: transition log records the real from-status (not from===to)", () => {
  const { store, engine } = fresh();
  const { mission } = engine.createMission({ factory: "qa", title: "T", objective: "O" });
  engine.transition(mission, "running");
  const entry = store.all("runLog", (e) => e.type === "mission.transition")[0];
  assert.equal(entry.from, "queued");
  assert.equal(entry.to, "running");
});

test("refine: createMission accepts context:null as empty", () => {
  const { engine } = fresh();
  const { mission } = engine.createMission({ factory: "qa", title: "T", objective: "O", context: null });
  assert.equal(mission.context, "");
});

test("refine: store identity fields cannot be forged via insert/update", () => {
  const { store } = fresh();
  const rec = store.insert("missions", { id: "fixed-id", createdAt: "1970-01-01T00:00:00.000Z", title: "t" });
  assert.notEqual(rec.id, "fixed-id");
  assert.notEqual(rec.createdAt, "1970-01-01T00:00:00.000Z");
  const updated = store.update("missions", rec.id, { id: "hacked", title: "t2" });
  assert.equal(updated.id, rec.id);
  assert.equal(updated.title, "t2");
  assert.equal(store.get("missions", "hacked"), null);
  assert.ok(store.get("missions", rec.id));
});

test("refine: mergeStates survives a locally deleted field (clone(undefined))", () => {
  const base = emptyState();
  base.missions = [{ id: "m1", title: "old", status: "queued", lease: { owner: "w1" } }];
  const local = JSON.parse(JSON.stringify(base));
  delete local.missions[0].lease; // local edit: field removed
  const remote = JSON.parse(JSON.stringify(base));
  remote.missions[0].title = "new remote title"; // remote edit: other field
  const merged = mergeStates(base, local, remote);
  assert.equal(merged.missions[0].title, "new remote title");
  assert.equal(merged.missions[0].lease, undefined);
});

test("refine: intake whitelist drops unknown keys, keeps features/users/notes", () => {
  const { store } = fresh();
  const { project } = createClientProject(store, {
    clientName: "C", projectName: "P",
    intake: { features: ["A"], users: ["admin"], notes: "hello", secretJunk: { big: "x".repeat(5000) } },
  });
  assert.deepEqual(project.intake.features, ["A"]);
  assert.deepEqual(project.intake.users, ["admin"]);
  assert.equal(project.intake.notes, "hello");
  assert.equal(project.intake.secretJunk, undefined);
});

test("refine http: non-callable model is 400 (not 500), request-cap requeue is 429, poll guards are 409/404", async () => {
  const { store, base, close } = await serve();
  try {
    let r = await fetch(base + "/api/settings/model", { method: "POST", headers: H, body: JSON.stringify({ scope: "global", modelId: "decision-2" }) });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /cannot run a text mission/);
    r = await fetch(base + "/api/settings/model", { method: "POST", headers: H, body: JSON.stringify({ scope: "global", modelId: "nope-9000" }) });
    assert.equal(r.status, 400);

    const created = await (await fetch(base + "/api/missions", { method: "POST", headers: H, body: JSON.stringify({ factory: "qa", title: "T", objective: "O" }) })).json();
    const id = created.mission.id;
    store.update("missions", id, { status: "blocked", requestCount: 2, blockedReason: "spent" });
    r = await fetch(`${base}/api/missions/${id}/requeue`, { method: "POST", headers: H, body: "{}" });
    assert.equal(r.status, 429);
    assert.match((await r.json()).error, /request cap/);

    r = await fetch(`${base}/api/missions/${id}/poll`, { method: "POST", headers: H, body: "{}" });
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /no Antigravity interaction|nothing to poll/);
    r = await fetch(`${base}/api/missions/does-not-exist/poll`, { method: "POST", headers: H, body: "{}" });
    assert.equal(r.status, 404);
  } finally { close(); }
});

test("refine http: multi-byte UTF-8 split across body chunks is not corrupted", async () => {
  const { store, base, close } = await serve();
  try {
    const port = new URL(base).port;
    const objective = "Objective with emoji 🚀 and اردو text — end";
    const payload = Buffer.from(JSON.stringify({ factory: "study", title: "Urdu title اردو", objective }), "utf8");
    const emojiAt = payload.indexOf(Buffer.from("🚀", "utf8"));
    assert.ok(emojiAt > 0);
    const splitAt = emojiAt + 2; // inside the 4-byte emoji sequence
    const res = await new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: "/api/missions", method: "POST",
        headers: { ...H, "content-length": payload.length } }, (resp) => {
        let data = ""; resp.on("data", (c) => data += c); resp.on("end", () => resolve({ status: resp.statusCode, body: data }));
      });
      req.on("error", reject);
      req.write(payload.subarray(0, splitAt));
      setTimeout(() => { req.write(payload.subarray(splitAt)); req.end(); }, 40);
    });
    assert.equal(res.status, 201, res.body);
    const mission = store.all("missions")[0];
    assert.equal(mission.objective, objective);
    assert.ok(!mission.objective.includes("�"), "no U+FFFD replacement chars");
  } finally { close(); }
});

test("refine whatsapp: throwing run command replies honestly, message not lost", async () => {
  const { store, engine } = fresh();
  const payload = { entry: [{ changes: [{ value: { messages: [{ from: AWAIS, id: "wamid.x1", type: "text", text: { body: "run code" }, timestamp: "1766700000" }] } }] }] };
  const r = await processInbound(engine, payload, {
    env: { WHATSAPP_ALLOWED_NUMBERS: AWAIS },
    fetchImpl: fetch,
    runNextImpl: async () => { throw new Error("boom-runner"); },
  });
  assert.equal(r.processed, 1);
  const out = store.all("whatsappOutbox").at(-1);
  assert.match(out.text, /command run nahi ho saka/);
  assert.match(out.text, /boom-runner/);
  assert.ok(store.all("whatsappMessages").length === 1, "inbound recorded");
});

test("refine whatsapp agent: one throwing update does not abort the poll batch", async () => {
  const { store, engine } = fresh();
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes("/updates")) return { ok: true, status: 200, json: async () => ({ updates: [
      { id: "u1", type: "text", text: "run code" },
      { id: "u2", type: "text", text: "status" },
    ] }) };
    return { ok: true, status: 200, json: async () => ({ id: "msg-1" }) };
  };
  const r = await pollWhatsAppAgent(engine, {
    env: { WHATSAPP_AGENT_API_KEY: "agent-key-12345" },
    fetchImpl: fakeFetch,
    runNextImpl: async () => { throw new Error("boom-runner"); },
  });
  assert.equal(r.ok, true);
  assert.equal(r.updates, 2);
  const texts = store.all("whatsappOutbox").map((o) => o.text);
  assert.ok(texts.some((t) => /command run nahi ho saka/.test(t) && /boom-runner/.test(t)), "first update error-replied");
  assert.ok(texts.some((t) => /Beast Factory: 0 missions/.test(t)), "second update still processed");
});

test("refine team-bus: parentless requests in opposite directions are independent (no false cycle)", () => {
  const { engine } = fresh();
  const codeSvc = servicesForFactory("code")[0].id;
  const moSvc = servicesForFactory("main-office")[0].id;
  const a = createServiceRequest(engine, { fromFactory: "main-office", serviceId: `code.${codeSvc}`, need: "fix the thing" }).request;
  const b = createServiceRequest(engine, { fromFactory: "code", serviceId: `main-office.${moSvc}`, need: "collect reports please" }).request;
  assert.equal(a.status, "requested");
  assert.equal(b.status, "requested");
  assert.notEqual(a.id, b.id);
});

test("refine team-bus: re-execute finalizes a request whose child finished in a crash window", async () => {
  const { store, engine } = fresh();
  const parent = engine.createMission({ factory: "code", title: "Parent", objective: "ship" }).mission;
  const { request } = createServiceRequest(engine, { missionId: parent.id, serviceId: "research.verify-facts", need: "verify these facts" });
  // First execute: runner completes the child to Verify, then "crashes"
  // (throws) before the request transition can land.
  const crashingRunner = async (eng, mission, opts) => {
    const claimed = mission; // execute already claimed it for us
    const pack = buildContextPack(store, claimed);
    eng.completeToVerify(claimed.id, opts.workerId, {
      status: "done", summary: "facts verified", artifacts: [], evidence: ["source checked"], risks: [],
      skills_applied: pack.skills.map((s) => ({ skill: s.name, how: "applied" })),
    }, claimed.lease.token);
    throw new Error("simulated freeze after child done");
  };
  await assert.rejects(
    executeServiceRequest(engine, request.id, { runMission: crashingRunner, env: { BEAST_MOCK: "1" } }),
    /simulated freeze/);
  const stuck = store.get("serviceRequests", request.id);
  assert.equal(stuck.status, "accepted", "request stuck accepted after crash");
  assert.equal(store.get("missions", stuck.childMissionId).status, "verify");
  // Re-execute: must finalize from child evidence WITHOUT running again.
  let ranAgain = false;
  const r = await executeServiceRequest(engine, request.id, {
    runMission: async () => { ranAgain = true; throw new Error("must not run"); },
    env: { BEAST_MOCK: "1" },
  });
  assert.equal(ranAgain, false);
  assert.equal(r.request.status, "done");
  assert.equal(r.request.response.summary, "facts verified");
});
