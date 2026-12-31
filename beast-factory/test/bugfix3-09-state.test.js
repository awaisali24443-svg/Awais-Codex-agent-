// BUGFIX3 09 — state/catalogue/app-data/public-shapes (M6/M7/M12/M13/
// M14/M15-payload/M21/L7/L11): no-store authed JSON, read-only
// GET /api/state, publicMission deep-strip + artifact ids, voice-note
// audio out of payloads, app-data actual-bytes cap + hardened public
// records, SSE replay gaps, bounded lists, 405s.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Store } from "../modules/storage/backend.js";
import { createApp } from "../src/server.js";
import { publicMission, publicEvidence, stripLeaseTokens } from "../src/server/public-shapes.js";
import { publishArtifact } from "../modules/factories/deploy/publish.js";
import { lineageKey } from "../modules/preview-deploy/backend.js";

async function serve(env = { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" }, store = new Store(null)) {
  const app = createApp({ store, env });
  await new Promise((r) => app.server.listen(0, r));
  return { ...app, store, base: `http://127.0.0.1:${app.server.address().port}`,
    close: () => app.server.close() };
}
const H = { "x-access-key": "k" };

test("publicMission: deep secret strip, voice audio out, artifact ids kept", () => {
  const m = {
    id: "m1", title: "T", idempotencyKey: "keep-me",
    lease: { owner: "w1", token: "LEASE-SECRET", fence: 2, expiresAt: 123, heartbeatAt: 100, claimedAt: 90 },
    voiceNotes: [{ id: "n1", at: "2026-12-31T00:00:00Z", transcript: "hi",
      dataUrl: "data:audio/webm;base64,AAAA" }],
    evidence: { summary: "done", artifacts: [
      { id: "art-1", name: "app.html", version: 3, status: "verify",
        content: "<html>body</html>", html: "<html>body</html>", apiKey: "KEY-SECRET" },
      "<html>" + "x".repeat(5000) + "</html>",
      "notes.txt",
    ] },
    orchestration: { steps: [{ n: 1, lease: { owner: "w2", token: "CHILD-SECRET" },
      artifactBodies: [{ id: "art-2", name: "b.js", body: "code-body", summary: "s" }] }] },
    settings: { globalKeyCipher: "CIPHER-SECRET", authToken: "AUTH-SECRET", hint: "••••1234" },
    usage: { inputTokens: 42, tokenCount: 7 },
    when: new Date("2026-12-31T01:02:03Z"),
  };
  m.self = m; // circular: must not stack-overflow
  const pub = publicMission(m);
  const text = JSON.stringify(pub);
  for (const secret of ["LEASE-SECRET", "CHILD-SECRET", "KEY-SECRET", "CIPHER-SECRET",
    "AUTH-SECRET", "data:audio", "<html>body</html>", "code-body"])
    assert.ok(!text.includes(secret), `leaked: ${secret}`);
  assert.equal(pub.lease.owner, "w1");
  assert.equal(pub.lease.claimedAt, 90, "UI lease fields kept");
  assert.equal(pub.idempotencyKey, "keep-me", "UI dedupe key kept");
  assert.equal(pub.voiceNotes[0].hasAudio, true);
  assert.equal(pub.voiceNotes[0].transcript, "hi");
  const [a1, a2, a3] = pub.evidence.artifacts;
  assert.equal(a1.id, "art-1", "artifact id preserved for preview/download");
  assert.equal(a1.version, 3);
  assert.equal(a1.hasContent, true);
  assert.ok(a1.bytes > 0);
  assert.equal(a2.bodyOmitted, true, "inline HTML string body shrunk to metadata");
  assert.equal(a3, "notes.txt", "short name strings pass through");
  assert.equal(pub.orchestration.steps[0].artifactBodies[0].id, "art-2");
  assert.equal(pub.orchestration.steps[0].lease.owner, "w2");
  assert.equal(pub.settings.hint, "••••1234");
  assert.equal(pub.usage.inputTokens, 42, "usage counters are not secrets");
  assert.equal(pub.when, "2026-12-31T01:02:03.000Z", "Date -> ISO, not {}");
  assert.equal(pub.self, null, "cycle becomes explicit null");
  // Original mission untouched (audio still stored server-side).
  assert.ok(m.voiceNotes[0].dataUrl.includes("base64"));
});

test("stripLeaseTokens/publicEvidence: nested tokens, Dates, cycles", () => {
  const v = { a: [{ lease: { owner: "w", token: "S1" }, refresh_token: "S2",
    when: new Date("2026-01-01T00:00:00Z") }] };
  v.loop = v;
  const out = stripLeaseTokens(v);
  assert.ok(!JSON.stringify(out).includes("S1"));
  assert.ok(!JSON.stringify(out).includes("S2"));
  assert.equal(out.a[0].when, "2026-01-01T00:00:00.000Z");
  assert.equal(out.loop, null);
  const ev = publicEvidence({ summary: "s", token: "S3",
    artifacts: [{ id: "x1", name: "f.txt", content: "hello" }] });
  assert.equal(ev.artifacts[0].id, "x1");
  assert.equal(ev.artifacts[0].bytes, 5);
  assert.ok(!JSON.stringify(ev).includes("S3"));
});

test("catalogue/state/artifacts: private no-store; state GET is read-only", async () => {
  const store = new Store(null);
  // Finished root with evidence + no project: the old GET healed a
  // studio project into existence on every poll.
  store.insert("missions", { factory: "code", title: "Done root", objective: "x",
    status: "done", evidence: { summary: "ok", artifacts: [] },
    voiceNotes: [{ id: "n1", at: "2026-12-31T00:00:00Z", transcript: "note",
      dataUrl: "data:audio/webm;base64,QUJD" }] });
  // Due failed WhatsApp notification: the old GET retried/sent it.
  const outbox = store.insert("whatsappOutbox", { status: "failed", attempts: 1,
    nextRetryAt: new Date(Date.now() - 60000).toISOString(), to: "123", text: "hi" });
  const projectsBefore = store.all("projects").length;
  const app = await serve(undefined, store);
  try {
    const cat = await fetch(app.base + "/api/catalogue", { headers: H });
    assert.equal(cat.status, 200);
    assert.equal(cat.headers.get("cache-control"), "private, no-store");
    await cat.text();

    for (let i = 0; i < 2; i++) {
      const r = await fetch(app.base + "/api/state?light=1", { headers: H });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      const text = await r.text();
      assert.ok(!text.includes("data:audio"), "voice audio never in state payload");
      const state = JSON.parse(text);
      assert.equal(state.missions[0].voiceNotes[0].hasAudio, true);
      assert.equal(state.missions[0].voiceNotes[0].transcript, "note");
    }
    assert.equal(store.all("projects").length, projectsBefore,
      "GET /api/state must not create studio projects");
    const after = store.get("whatsappOutbox", outbox.id);
    assert.equal(after.status, "failed", "GET /api/state must not retry WhatsApp sends");
    assert.equal(after.attempts, 1);
    assert.equal(after.retryClaim ?? null, null);

    const arts = await fetch(app.base + "/api/artifacts", { headers: H });
    assert.equal(arts.headers.get("cache-control"), "private, no-store");
    await arts.text();

    const post = await fetch(app.base + "/api/state", { method: "POST", headers: H, body: "{}" });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get("allow"), "GET");
    await post.text();
  } finally { app.close(); }
});

test("artifacts list bounded with total; unknown factory refused", async () => {
  const store = new Store(null);
  for (let i = 0; i < 3; i++)
    store.insert("artifacts", { name: `f${i}.txt`, content: "x", missionId: null });
  const app = await serve(undefined, store);
  try {
    const r = await fetch(app.base + "/api/artifacts?limit=2", { headers: H });
    const j = await r.json();
    assert.equal(j.artifacts.length, 2);
    assert.ok(j.artifactsTotal >= 3);
    assert.ok(!("content" in j.artifacts[0]), "bodies not in list");
    const bad = await fetch(app.base + "/api/artifacts", { method: "POST",
      headers: { ...H, "content-type": "application/json" },
      body: JSON.stringify({ name: "x.txt", content: "y", factory: "nope-factory" }) });
    assert.equal(bad.status, 400);
    await bad.text();
  } finally { app.close(); }
});

test("SSE replay: rotated offset / unknown cursor is an explicit gap", async () => {
  const store = new Store(null);
  const e1 = store.log("test.one", {});
  store.log("test.two", {});
  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", BEAST_SERVERLESS: "1" }, store);
  try {
    const gap = await fetch(app.base + "/api/events?offset=9999", { headers: H });
    assert.equal(gap.headers.get("cache-control"), "private, no-store");
    const gapText = await gap.text();
    assert.ok(gapText.includes("event: gap"), gapText.slice(0, 300));
    assert.ok(gapText.includes('"complete":false'));
    assert.ok(gapText.includes("test.one"), "gap resyncs from available entries");

    const ok = await fetch(app.base + `/api/events?afterId=${e1.id}`, { headers: H });
    const okText = await ok.text();
    assert.ok(!okText.includes("event: gap"));
    assert.ok(okText.includes("test.two") && !okText.includes("test.one"));
    assert.ok(okText.includes('"complete":true'));

    const post = await fetch(app.base + "/api/events", { method: "POST", headers: H, body: "{}" });
    assert.equal(post.status, 405);
    await post.text();
  } finally { app.close(); }
});

function chunkedPost(base, path, payload) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + path);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname,
      method: "POST", headers: { "content-type": "application/json",
        "transfer-encoding": "chunked" } }, (res) => {
      let buf = ""; res.on("data", (c) => { buf += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: buf }));
    });
    req.on("error", reject);
    req.write(payload.slice(0, 8000));
    req.end(payload.slice(8000));
  });
}

test("app-data: public records hardened, actual-bytes cap, 405s, no-store", async () => {
  const store = new Store(null);
  const art = store.insert("artifacts", { name: "shop.html",
    content: "<html><body>shop</body></html>", missionId: null });
  publishArtifact(store, art, { origin: "http://x" });
  const key = lineageKey(art);
  const app = await serve(undefined, store);
  try {
    const post = await fetch(`${app.base}/api/app/${key}/records/orders`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: { name: "Ali", phone: "03001234567",
        salary: "90000", item: "Cake" } }) });
    assert.equal(post.status, 201, await post.clone().text().catch(() => ""));
    assert.equal(post.headers.get("cache-control"), "private, no-store");
    await post.text();

    const get = await fetch(`${app.base}/api/app/${key}/records/orders`);
    assert.equal(get.status, 200);
    assert.equal(get.headers.get("cache-control"), "private, no-store");
    const j = await get.json();
    assert.equal(j.records.length, 1);
    assert.equal(j.records[0].data.item, "Cake");
    assert.equal(j.records[0].data.phone, undefined, "contact field stripped");
    assert.equal(j.records[0].data.salary, undefined, "extra denylist strips salary");

    // Chunked body with no content-length, >16KB actual: refused.
    const big = JSON.stringify({ data: { name: "x" }, junk: "x".repeat(20000) });
    const chunked = await chunkedPost(app.base, `/api/app/${key}/records/orders`, big);
    assert.equal(chunked.status, 413, chunked.body.slice(0, 200));

    const put = await fetch(`${app.base}/api/app/${key}/records/orders`, { method: "PUT" });
    assert.equal(put.status, 405);
    assert.equal(put.headers.get("allow"), "GET, POST");
    await put.text();

    const owner = await fetch(`${app.base}/api/artifacts/${art.id}/records`, { headers: H });
    assert.equal(owner.status, 200);
    assert.equal(owner.headers.get("cache-control"), "private, no-store");
    const oj = await owner.json();
    assert.equal(oj.records[0].data.phone, "03001234567", "owner still sees full record");

    const ownerPost = await fetch(`${app.base}/api/artifacts/${art.id}/records`,
      { method: "POST", headers: H, body: "{}" });
    assert.equal(ownerPost.status, 405);
    assert.equal(ownerPost.headers.get("allow"), "GET");
    await ownerPost.text();
  } finally { app.close(); }
});
