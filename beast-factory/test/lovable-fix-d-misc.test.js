// Fix-agent D (misc server/scripts) regression tests:
// g1 ingest-skills abort, g2 render.yaml, g3 login wording,
// g4 redactSecrets JSON shapes, g5 SSE publicMission, g6 plannerFatal.
// Fake secrets only; ingest runs only against temp dirs via env overrides.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { get as httpGet } from "node:http";
import { createApp } from "../src/server.js";
import { Store } from "../src/db.js";
import { redactSecrets } from "../modules/security/backend.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function serve(env, store = new Store(null), fetchImpl) {
  const app = createApp({ store, env, ...(fetchImpl ? { fetchImpl } : {}) });
  await new Promise((r) => app.server.listen(0, r));
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}` };
}
const post = (base, path, body, key = "test-owner-key") => fetch(base + path, {
  method: "POST",
  headers: { "content-type": "application/json", "x-access-key": key },
  body: JSON.stringify(body),
});

// ---- g4: redactSecrets JSON-quoted shapes --------------------------------
test("g4: redactSecrets redacts JSON-quoted token/password/secret/api_key shapes", () => {
  const fakes = {
    token: "fake-token-value-111", password: "fake-password-value-222",
    secret: "fake-secret-value-333", api_key: "fake-api-key-value-444",
    apiKey: "fake-apikey-value-555", access_token: "fake-access-value-666",
    client_secret: "fake-client-secret-777", authorization: "Bearer fake-auth-value-888",
  };
  const out = redactSecrets(JSON.stringify({ ...fakes, token_type: "Bearer", name: "normal-name" }));
  for (const v of Object.values(fakes))
    assert.ok(!out.includes(v.replace("Bearer ", "")), `leaked JSON secret: ${v} in ${out}`);
  assert.match(out, /\[redacted\]/);
  assert.ok(out.includes('"token_type":"Bearer"'), "non-secret token_type untouched");
  assert.ok(out.includes("normal-name"), "ordinary fields untouched");

  const out2 = redactSecrets(
    `'password': 'fake-single-123' {"token":123456789} token: fake-plain-123 api_key="fake-eq-123"`);
  for (const leak of ["fake-single-123", "123456789", "fake-plain-123", "fake-eq-123"])
    assert.ok(!out2.includes(leak), `leaked: ${leak} in ${out2}`);
  assert.equal(redactSecrets("normal text 503 high demand"), "normal text 503 high demand");
});

// ---- g1: ingest-skills abort ----------------------------------------------
test("g1: ingest-skills aborts non-zero without overwriting registry on missing/empty/unreadable source", () => {
  const script = fileURLToPath(new URL("../scripts/ingest-skills.mjs", import.meta.url));
  const run = (dir, source) => spawnSync(process.execPath, [script], {
    encoding: "utf8", timeout: 15000,
    env: { ...process.env, INGEST_SKILLS_SOURCE: source,
      INGEST_SKILLS_REGISTRY: join(dir, "data", "skills_registry.json"),
      INGEST_SKILLS_DIR: join(dir, "skills") },
  });
  const sentinel = '{"sentinel":"keep-me"}\n';
  const cases = {
    missing: (dir) => join(dir, "does-not-exist.md"),
    empty: (dir) => { const p = join(dir, "empty.md"); writeFileSync(p, ""); return p; },
    unreadable: (dir) => dir, // a directory: readFile fails
    "no-curated-rows": (dir) => {
      const p = join(dir, "other.md");
      writeFileSync(p, "| 1 | Other | desc | https://github.com/example/other/blob/main/SKILL.md |\n");
      return p;
    },
  };
  for (const [name, makeSource] of Object.entries(cases)) {
    const dir = mkdtempSync(join(tmpdir(), "wais-ingest-"));
    mkdirSync(join(dir, "data"), { recursive: true });
    writeFileSync(join(dir, "data", "skills_registry.json"), sentinel);
    const r = run(dir, makeSource(dir));
    assert.notEqual(r.status, 0, `${name}: must exit non-zero (stdout=${r.stdout} stderr=${r.stderr})`);
    assert.equal(readFileSync(join(dir, "data", "skills_registry.json"), "utf8"), sentinel,
      `${name}: registry must be byte-for-byte untouched`);
  }
  // Success path still works (manual-review entry = no network fetch).
  const dir = mkdtempSync(join(tmpdir(), "wais-ingest-ok-"));
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data", "skills_registry.json"), sentinel);
  const src = join(dir, "source.md");
  writeFileSync(src, "| 1 | Plan Delegate | desc | https://github.com/amitchhatbar11/plan-and-delegate-skill |\n");
  const r = run(dir, src);
  assert.equal(r.status, 0, `valid source exits 0 (stderr=${r.stderr})`);
  const registry = JSON.parse(readFileSync(join(dir, "data", "skills_registry.json"), "utf8"));
  assert.equal(registry.skills.length, 1);
  assert.equal(registry.skills[0].status, "manual-review");
});

// ---- g2: render.yaml --------------------------------------------------------
test("g2: render.yaml installs deps and declares DATABASE_URL/GITHUB_TOKEN/WHATSAPP_* env", () => {
  const yaml = readFileSync(new URL("../render.yaml", import.meta.url), "utf8");
  assert.match(yaml, /buildCommand:\s*npm ci --omit=dev/, "build must install pg");
  assert.ok(!yaml.includes('echo "zero dependencies'), "stale zero-deps build removed");
  for (const key of ["DATABASE_URL", "GITHUB_TOKEN", "WHATSAPP_AGENT_API_KEY",
    "WHATSAPP_VERIFY_TOKEN", "WHATSAPP_APP_SECRET", "WHATSAPP_TOKEN",
    "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_ALLOWED_NUMBERS"])
    assert.match(yaml, new RegExp(`- key: ${key}\\n\\s+sync: false`), `${key} declared sync:false`);
});

// ---- g3: login-not-configured wording --------------------------------------
test("g3: login-not-configured wording is platform-neutral/Railway, not Vercel", async () => {
  const app = await serve({ NODE_ENV: "production", BEAST_MOCK: "1" });
  try {
    const r = await fetch(app.base + "/api/state");
    assert.equal(r.status, 503);
    const body = await r.json();
    assert.equal(body.code, "login_not_configured");
    assert.ok(!/Vercel/.test(body.error), `no Vercel wording: ${body.error}`);
    assert.match(body.error, /Railway|server environment/);
    const login = await fetch(app.base + "/api/auth/login", { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "x" }) });
    assert.equal(login.status, 503);
    assert.ok(!/Vercel/.test((await login.json()).error));
  } finally { app.server.close(); }
});

// ---- g5: SSE broadcast uses publicMission ----------------------------------
test("g5: SSE mission broadcasts never carry the lease token", async () => {
  const serverSrc = ["../src/server/planner.js", "../src/server/routes-missions.js", "../src/server/routes-mission-actions.js"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
  const broadcasts = serverSrc.match(/broadcast\("mission",[^;]+;/g) || [];
  assert.ok(broadcasts.length >= 4, `expected >=4 mission broadcasts, got ${broadcasts.length}`);
  for (const b of broadcasts)
    assert.match(b, /broadcast\("mission", publicMission\(/, `raw mission broadcast: ${b}`);

  const store = new Store(null);
  const SECRET = "fake-lease-token-sse-999";
  const lease = { owner: "w1", token: SECRET, fence: 1,
    expiresAt: Date.now() + 60000, heartbeatAt: Date.now() };
  store.insert("missions", { factory: "code", title: "SSE lease", objective: "x",
    status: "running", idempotencyKey: "sse-lease-1", lease });
  const orch = store.insert("missions", { factory: "main-office", title: "SSE orch", objective: "x",
    status: "running", lease,
    orchestration: { state: "blocked", steps: [{ n: 1, status: "pending", requiresApproval: true }] } });
  const app = await serve({ BEAST_ACCESS_KEY: "test-owner-key", BEAST_MOCK: "1" }, store);
  let buf = "";
  const req = httpGet(app.base + "/api/events", { headers: { "x-access-key": "test-owner-key" } },
    (res) => { res.on("data", (c) => { buf += c; }); });
  req.on("error", () => {});
  try {
    await sleep(150); // let the SSE client register
    const dup = await post(app.base, "/api/missions",
      { factory: "code", title: "SSE lease", objective: "x", plan: false, idempotencyKey: "sse-lease-1" });
    assert.ok(!(await dup.text()).includes(SECRET), "plan:false response must not carry lease token");
    const approve = await post(app.base, `/api/missions/${orch.id}/orchestration/approve`,
      { step: 1, decision: "approve" });
    assert.equal(approve.status, 200);
    await approve.text();
    for (let i = 0; i < 30 && !buf.includes(orch.id); i++) await sleep(100);
    assert.ok(buf.includes("event: mission"), `SSE mission event received: ${buf.slice(0, 200)}`);
    assert.ok(buf.includes(orch.id), "orchestration-approve broadcast received");
    assert.ok(!buf.includes(SECRET), "lease token must never leave the server via SSE");
  } finally { req.destroy(); app.server.close(); }
});

// ---- g6: plannerFatal / planning flush -> storage_wait ---------------------
// Flush sequence on POST /api/missions (sync planning): #1 durable card,
// #2 cross-instance dedupe gate, #3 planning-state, #4 planner
// quota-ledger, #5 json() response flush. (Renumbered when the dedupe
// gate landed; assertions unchanged.)
// Failing exactly one flush proves which stage surfaces storage_wait.
async function plannerFlushScenario(failAt) {
  const store = new Store(null);
  let flushes = 0;
  store.flush = async () => { flushes++; if (flushes === failAt) throw new Error("fake storage flush failure"); };
  let fetchCalls = 0;
  const app = await serve(
    { BEAST_ACCESS_KEY: "test-owner-key", GEMINI_API_KEY: "fake-gemini-key-for-planner" },
    store, async () => { fetchCalls++; throw new Error("provider must not be called"); });
  try {
    const r = await post(app.base, "/api/missions",
      { factory: "main-office", title: `Flush ${failAt}`, objective: "build a small page",
        idempotencyKey: `flush-scenario-${failAt}` });
    const body = await r.json();
    const mission = store.all("missions")[0];
    return { status: r.status, body, mission, fetchCalls,
      ledger: store.all("quotaLedger") };
  } finally { app.server.close(); }
}

test("g6: planning-state flush failure surfaces storage_wait, no planner spend, not planned", async () => {
  const { status, body, mission, fetchCalls, ledger } = await plannerFlushScenario(3);
  assert.equal(status, 202);
  assert.equal(body.reason, "storage_wait");
  assert.equal(body.plan, null);
  assert.equal(fetchCalls, 0, "no provider call on non-durable planning state");
  assert.equal(ledger.length, 0, "no ledger row before planning-state is durable");
  assert.equal(mission.submission.state, "planning", "mission stays planning, never planned");
  assert.ok(!mission.plan, "no deterministic plan persisted");
});

test("g6: planner ledger flush failure (plannerFatal) surfaces storage_wait, not deterministic planned", async () => {
  const { status, body, mission, fetchCalls, ledger } = await plannerFlushScenario(4);
  assert.equal(status, 202);
  assert.equal(body.reason, "storage_wait");
  assert.equal(body.plan, null);
  assert.equal(fetchCalls, 0, "no provider call when ledger is not durable");
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].status, "released", "ledger row released, not spent");
  assert.equal(mission.submission.state, "planning", "mission stays planning, never planned");
  assert.ok(!mission.plan, "plannerFatal must not become a deterministic planned mission");
});
