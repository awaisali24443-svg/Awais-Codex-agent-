// Audit P0/P1 regressions (2026-12-28). Auth NOT re-added (owner decision;
// risk noted in STRATEGY). No live calls: mock/fake fetch only.
import { test } from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store, mergeStates, emptyState } from "../modules/storage/backend.js";
import { Engine } from "../modules/missions/backend.js";
import { registerArtifact, validateEvidence, ARTIFACT_CONTENT_CAP } from "../modules/evidence/backend.js";
import { deployArtifact, exportBundle, previewRepoName, previewRepoMarker } from "../modules/preview-deploy/backend.js";
import { createClientProject, pushProjectArtifactsToGitHub, pushGateMissing } from "../modules/pipeline/backend.js";
import { planTask, isNonRetryablePlannerError } from "../modules/planner/backend.js";
import { estimateCostUsd, circuitState } from "../modules/reliability/backend.js";
import { registryStatus } from "../modules/skill-loader/backend.js";
import { createApp } from "../src/server.js";

const HTML = `<!doctype html><html><body><h1>Shop</h1>${"<p>x</p>".repeat(60)}</body></html>`;
const js = readAppJs();
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
const serverSrc = ["../src/server/http-helpers.js", "../src/server/routes-whatsapp.js"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
const tmpStore = () => new Store(null);
async function serve(opts = {}) {
  const store = opts.store || tmpStore();
  const { server } = createApp({ store, env: { BEAST_MOCK: "1", ...(opts.env || {}) }, fetchImpl: opts.fetchImpl });
  await new Promise((r) => server.listen(0, r));
  return { store, server, base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
const post = (base, path, body) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const planJson = JSON.stringify({ goal: "g", summary: "s", steps: [
  { title: "Scope", owner: "main-office", detail: "scope", check: "ok" },
  { title: "Build artifact", owner: "code", detail: "build html file", check: "exists" },
  { title: "Verify", owner: "qa", detail: "check", check: "passes" }] });
const geminiOk = (text) => ({ ok: true, status: 200, headers: { get: () => null },
  json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }), text: async () => "" });

test("P0-1: Send locked by id + in-flight guard, same key on double tap", () => {
  assert.ok(html.includes('id="sendBtn"'));
  assert.ok(js.includes('const btn = $("#sendBtn")'));
  assert.ok(!js.includes('form?.querySelector("button.primary'), "hidden voice-confirm selector gone");
  assert.ok(js.includes("submitInFlight") && js.includes("second tap joins the first"));
});

function projectWithBodies({ bodies = true, spec = true } = {}) {
  const store = tmpStore();
  const { project } = createClientProject(store, { clientName: "C", projectName: "Shop", intake: { features: ["Home"] } });
  let code;
  for (const factory of ["code", "qa", "security", "video", "deploy"]) {
    const m = store.insert("missions", { projectId: project.id, factory, title: factory, status: "done",
      evidence: { status: "done", summary: "ok", artifacts: ["index.html"] } });
    if (factory === "code") code = m;
  }
  if (spec) store.insert("approvals", { projectId: project.id, gate: "spec", decision: "approved", byWhom: "Awais" });
  store.insert("approvals", { projectId: project.id, gate: "deploy", decision: "approved", byWhom: "Awais" });
  if (bodies) {
    store.insert("artifacts", { name: "index.html", content: HTML, summary: "v1", missionId: code.id, projectId: project.id, version: 1 });
    store.insert("artifacts", { name: "index.html", content: HTML + "<!--v2-->", summary: "v2", missionId: code.id, projectId: project.id, version: 2 });
  } else {
    store.insert("artifacts", { name: "index.html", content: "", summary: "only summary", summaryOnly: true, missionId: code.id, projectId: project.id, version: 1 });
  }
  return { store, project };
}

test("P0-2: push includes latest real artifact bodies; summary-only blocked/labelled; gate needs spec+code body", async () => {
  const { store, project } = projectWithBodies();
  const preview = await pushProjectArtifactsToGitHub(store, project.id, { env: {}, dryRun: true });
  assert.deepEqual(preview.files, ["README.md", "WAIS-ARTIFACTS.md", "index.html"]);
  assert.equal(preview.summaryOnly, false);
  assert.deepEqual(pushGateMissing(store, project.id), []);

  const s2 = projectWithBodies({ bodies: false });
  assert.ok(pushGateMissing(s2.store, s2.project.id).some((m) => /code artifact body missing/.test(m)));
  const dry = await pushProjectArtifactsToGitHub(s2.store, s2.project.id, { env: {}, dryRun: true });
  assert.equal(dry.summaryOnly, true); assert.match(dry.note, /SUMMARY-ONLY/);
  await assert.rejects(
    () => pushProjectArtifactsToGitHub(s2.store, s2.project.id, { env: { GITHUB_TOKEN: "x".repeat(20) }, fetchImpl: async () => { throw new Error("must not call"); } }),
    (e) => e.code === "summary_only_artifacts" || e.code === "push_gate_incomplete");

  const s3 = projectWithBodies({ spec: false });
  assert.ok(pushGateMissing(s3.store, s3.project.id).includes("spec approval"));
});

test("P0-3: deploy repo unique per lineage, ownership marker, no invented Pages URL", async () => {
  const store = tmpStore();
  const a = registerArtifact(store, { name: "index.html", content: HTML, missionId: "m1" });
  const b = registerArtifact(store, { name: "index.html", content: HTML, missionId: "m2" });
  assert.notEqual(previewRepoName(a), previewRepoName(b));
  const a2 = registerArtifact(store, { name: "index.html", content: HTML + "<!--v2-->", missionId: "m1" });
  assert.equal(previewRepoName(a), previewRepoName(a2)); // versions share one stable repo

  // Existing repo without our marker: refuse overwrite, nothing pushed.
  let pushed = false;
  const foreign = { getRepo: async () => ({ description: "someone else", defaultBranch: "main" }),
    createRepo: async () => { throw new Error("no"); },
    upsertFile: async () => { pushed = true; return {}; }, enablePages: async () => ({}) };
  const rec = await deployArtifact(store, a, { approved: true, github: foreign, owner: "awais" });
  assert.equal(rec.status, "failed"); assert.match(rec.error, /ownership/); assert.equal(pushed, false);

  // Pages returns no htmlUrl: pages-pending, liveUrl null, never invented.
  const noUrl = { getRepo: async () => { const e = new Error("nf"); e.githubStatus = 404; throw e; },
    createRepo: async (o) => { assert.equal(o.description, previewRepoMarker(a)); return { defaultBranch: "main" }; },
    upsertFile: async () => ({ commitSha: "c1" }), enablePages: async () => ({ htmlUrl: null }) };
  const rec2 = await deployArtifact(store, a, { approved: true, github: noUrl, owner: "awais" });
  assert.equal(rec2.status, "pages-pending"); assert.equal(rec2.liveUrl, null);
  assert.ok(!JSON.stringify(rec2).includes("github.io"));
});

test("P0-4: stale planning replans on same-key retry and plan-first on Run; lease-expired reclaim", async () => {
  const app = await serve();
  try {
    const engine = new Engine(app.store);
    const { mission } = engine.createMission({ factory: "main-office", title: "Stale", objective: "Build a landing page", idempotencyKey: "submit-stale-1" });
    app.store.update("missions", mission.id, { submission: { state: "planning", at: new Date(Date.now() - 120000).toISOString() } });
    const retry = await (await post(app.base, "/api/missions", { factory: "main-office", title: "Stale", objective: "Build a landing page", idempotencyKey: "submit-stale-1" })).json();
    assert.equal(retry.deduplicated, true); assert.equal(retry.replanned, true);
    assert.equal(retry.mission.submission.state, "planned"); assert.ok(retry.mission.plan);

    const m2 = engine.createMission({ factory: "code", title: "Stale2", objective: "Build a page" }).mission;
    app.store.update("missions", m2.id, { submission: { state: "planning", at: new Date(Date.now() - 120000).toISOString() } });
    const run = await (await post(app.base, "/api/run-next", { missionId: m2.id })).json();
    assert.equal(run.ok, true, JSON.stringify(run));
    assert.ok(app.store.get("missions", m2.id).plan, "planned before run, never unplanned");

    // Lease-expired running mission reclaims instead of holding forever.
    const m3 = engine.createMission({ factory: "research", title: "Killed", objective: "Research phones" }).mission;
    app.store.update("missions", m3.id, { status: "running", lease: { owner: "dead", token: "t", fence: 1, expiresAt: Date.now() - 1000, heartbeatAt: Date.now() - 2000 } });
    const reclaim = await (await post(app.base, "/api/run-next", { missionId: m3.id })).json();
    assert.equal(reclaim.ok, true, JSON.stringify(reclaim));
    assert.equal(app.store.get("missions", m3.id).status, "verify");
  } finally { app.close(); }
  // Claim never picks a planning mission.
  const store = tmpStore(); const engine = new Engine(store);
  const m = engine.createMission({ factory: "code", title: "P", objective: "Build page" }).mission;
  store.update("missions", m.id, { submission: { state: "planning", at: new Date().toISOString() } });
  assert.equal(engine.claimNext("w1"), null);
  assert.equal(engine.claimMission(m.id, "w1"), null);
});

test("P0-5: vercel includes skill registry + skill files; registry count surfaced", async () => {
  const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
  const inc = vercel.functions["api/index.js"].includeFiles;
  assert.ok(inc.includes("data/skills_registry.json") && inc.includes("skills/*.md"), inc);
  assert.ok(registryStatus().loaded > 0 && registryStatus().cached > 0);
  const app = await serve();
  try {
    const health = await (await fetch(app.base + "/healthz")).json();
    assert.equal(health.skillRegistryLoaded, registryStatus().loaded);
    const state = await (await fetch(app.base + "/api/state?light=1")).json();
    assert.equal(state.server.skillRegistry.loaded, registryStatus().loaded);
  } finally { app.close(); }
});

test("P1 planner: rate-limited, ledger row before call, breaker outcomes, no retry on 403", async () => {
  // Rate limit
  const limited = await serve({ env: { BEAST_RATE_LIMIT_PLANNER_PER_MIN: "2" } });
  try {
    for (let i = 0; i < 2; i++)
      assert.equal((await post(limited.base, "/api/missions", { factory: "main-office", title: `T${i}`, objective: "Research x", idempotencyKey: `rl-${i}` })).status, 201);
    assert.equal((await post(limited.base, "/api/missions", { factory: "main-office", title: "T3", objective: "Research x", idempotencyKey: "rl-3" })).status, 429);
  } finally { limited.close(); }

  // Ledger-before-call + breaker success; then 403 stops ladder after 1 call.
  const store = tmpStore();
  let ledgerDuringCall = null, calls = 0;
  const fetchImpl = async () => { calls++;
    ledgerDuringCall = store.all("quotaLedger", (q) => q.kind === "planner").map((q) => q.status);
    return geminiOk(planJson); };
  const app = await serve({ store, env: { BEAST_MOCK: "0", GEMINI_API_KEY: "test-key-123456" }, fetchImpl });
  try {
    const r = await post(app.base, "/api/missions", { factory: "main-office", title: "Plan", objective: "Build a landing page", idempotencyKey: "plan-1" });
    assert.equal(r.status, 201);
    assert.deepEqual(ledgerDuringCall, ["dispatched"], "spend recorded before provider call");
    const rows = store.all("quotaLedger", (q) => q.kind === "planner");
    assert.equal(rows.length, 1); assert.equal(rows[0].status, "spent"); assert.ok(rows[0].estCostUsd > 0);
  } finally { app.close(); }

  let calls403 = 0;
  const store2 = tmpStore();
  const app2 = await serve({ store: store2, env: { BEAST_MOCK: "0", GEMINI_API_KEY: "test-key-123456" },
    fetchImpl: async () => { calls403++; return { ok: false, status: 403, headers: { get: () => null },
      json: async () => ({}), text: async () => "permission denied" }; } });
  try {
    const r = await post(app2.base, "/api/missions", { factory: "main-office", title: "Plan403", objective: "Build a landing page", idempotencyKey: "plan-403" });
    assert.equal(r.status, 201); // deterministic fallback, honestly labelled
    assert.equal(calls403, 1, "no ladder retry on 403");
    assert.equal(circuitState(store2, "hydrogen").failures, 1, "breaker recorded planner failure");
    assert.equal(store2.all("quotaLedger", (q) => q.kind === "planner").length, 1);
  } finally { app2.close(); }
  assert.equal(isNonRetryablePlannerError(Object.assign(new Error("Gemini API 401: x"), { status: 401 })), true);
  assert.equal(isNonRetryablePlannerError(new Error("Gemini API 503: x")), false);
  // planTask onAttempt fires for fallback success too.
  const attempts = [];
  let n = 0;
  const plan = await planTask({ objective: "Build a landing page", factories: ["main-office", "code", "qa"],
    onAttempt: (m, ok) => attempts.push([m, ok]),
    callModel: async () => { n++; if (n === 1) throw new Error("Gemini API 503: high demand"); return planJson; } });
  // Intentional speed change (fast-path slice, modules/planner/fast-path.js
  // + plan-task.js): a simple one-page build skips Helium (12s timeout
  // window + quota) — Hydrogen -> Flash-Lite, deterministic tailored
  // one-page plan behind it. Complex objectives keep the full ladder
  // (asserted below), so this is a scoped fast path, not a lost fallback.
  assert.equal(plan.planner.used, "flash-lite-3-5");
  assert.deepEqual(attempts, [["hydrogen", false], ["flash-lite-3-5", true]]);
  const attempts2 = []; let n2 = 0;
  const plan2 = await planTask({ objective: "Build a shop app with payment auth", factories: ["main-office", "code", "qa"],
    onAttempt: (m, ok) => attempts2.push([m, ok]),
    callModel: async () => { n2++; if (n2 === 1) throw new Error("Gemini API 503: high demand"); return planJson; } });
  assert.equal(plan2.planner.used, "helium", "complex objective keeps Helium fallback");
  assert.deepEqual(attempts2, [["hydrogen", false], ["helium", true]]);
});

test("P1 settings merge per sub-key; deployments merge as collection", () => {
  const base = emptyState();
  base.settings.agentKeys = { code: { cipher: "a", hint: "1" } };
  const local = structuredClone(base); local.settings.agentKeys.qa = { cipher: "b", hint: "2" };
  const remote = structuredClone(base); remote.settings.agentKeys.design = { cipher: "c", hint: "3" };
  remote.deployments = [{ id: "d1", artifactId: "a1" }];
  local.deployments = [{ id: "d2", artifactId: "a1" }];
  const merged = mergeStates(base, local, remote);
  assert.deepEqual(Object.keys(merged.settings.agentKeys).sort(), ["code", "design", "qa"]);
  assert.deepEqual(merged.deployments.map((d) => d.id).sort(), ["d1", "d2"]);
  // Local deletion of a sub-key deletes, remote others survive.
  const local2 = structuredClone(base); delete local2.settings.agentKeys.code;
  const remote2 = structuredClone(base); remote2.settings.agentKeys.qa = { cipher: "b" };
  assert.deepEqual(Object.keys(mergeStates(base, local2, remote2).settings.agentKeys), ["qa"]);
});

test("P1 WhatsApp ack-fast: json() does not await pending on webhook", () => {
  assert.ok(serverSrc.includes("ackFast = true"));
  assert.ok(serverSrc.includes("!reqCtx.getStore().ackFast"));
});

test("P1 cost estimate non-zero + cap trips; maxModelCalls enforced", () => {
  assert.ok(estimateCostUsd(10000, {}) > 0);
  assert.equal(estimateCostUsd(0, {}), 0);
  const store = tmpStore(); const engine = new Engine(store);
  const m = engine.createMission({ factory: "research", title: "C", objective: "Research" }).mission;
  process.env.WAIS_DAILY_COST_CAP_USD = "0.0000001";
  try {
    const r = engine.reserveQuota(m, { lane: m.lane, modelId: "x" });
    assert.equal(r.ok, false); assert.match(r.reason, /cost cap/);
  } finally { delete process.env.WAIS_DAILY_COST_CAP_USD; }
  const ok = engine.reserveQuota(m, { lane: m.lane, modelId: "x" });
  assert.equal(ok.ok, true); assert.ok(ok.entry.estCostUsd > 0);
});

test("P1 poll focus/load sequencing/preview dead buttons/demo badge (UI source)", () => {
  assert.ok(js.includes("loadSeq") && js.includes("staleNote") && js.includes("Showing saved data — last updated") && js.includes("Reconnecting automatically."));
  assert.ok(js.includes("renderDeferredForFocus") && js.includes("#board, #projects, #agentKeys, #previewModal"));
  assert.ok(!js.includes('if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;'), "composer focus no longer freezes poll");
  assert.ok(js.includes("previewReason") && js.includes("Open full is unavailable") && js.includes("Deploy is unavailable"));
  assert.ok(css.includes("#previewClose{position:sticky"));
  assert.ok(!css.includes("#keyBadge{display:none}"), "demo badge visible on mobile");
  assert.ok(css.includes("#keyBadge{display:inline-flex"));
});

test("P1 artifact truncate warning/400 + bundle name collision", async () => {
  const store = tmpStore();
  const big = registerArtifact(store, { name: "big.txt", content: "x".repeat(ARTIFACT_CONTENT_CAP + 10), missionId: "m1" });
  assert.equal(big.truncated, true); assert.match(big.truncateWarning, /truncated/);
  const app = await serve();
  try {
    const r = await post(app.base, "/api/artifacts", { name: "big.txt", content: "x".repeat(ARTIFACT_CONTENT_CAP + 1) });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /silently truncate/);
  } finally { app.close(); }
  const s2 = tmpStore();
  registerArtifact(s2, { name: "a b.txt", content: "one", missionId: "m1" });
  registerArtifact(s2, { name: "a_b.txt", content: "two", missionId: "m1" });
  registerArtifact(s2, { name: "README.md", content: "# mine", missionId: "m1" });
  const bundle = exportBundle(s2, { missionId: "m1" });
  const names = bundle.files.map((f) => f.name);
  assert.equal(new Set(names.map((n) => n.toLowerCase())).size, names.length, names.join());
  assert.ok(names.includes("WAIS-EXPORT.md") && bundle.warnings.length >= 2);
});

test("P1 deploy/regenerate/push UI idempotency keys + server replay/dedupe", async () => {
  assert.ok(js.includes("actionKey(scope)") && js.includes("github-push:") && js.includes("regenerate:") && js.includes("deploy:"));
  const app = await serve();
  try {
    const stub = registerArtifact(app.store, { name: "stub.html", content: "", summary: "s", missionId: null });
    const body = { idempotencyKey: "ui-regen-1" };
    const r1 = await (await post(app.base, `/api/artifacts/${stub.id}/regenerate`, body)).json();
    const r2 = await (await post(app.base, `/api/artifacts/${stub.id}/regenerate`, body)).json();
    assert.equal(r1.mission.id, r2.mission.id);
    const r3 = await (await post(app.base, `/api/artifacts/${stub.id}/regenerate`, {})).json();
    assert.equal(r3.mission.id, r1.mission.id, "active regen deduped even without key");
    const page = registerArtifact(app.store, { name: "index.html", content: HTML, missionId: null });
    const dbody = { approved: true, idempotencyKey: "ui-deploy-1" };
    const d1 = await (await post(app.base, `/api/artifacts/${page.id}/deploy`, dbody)).json();
    const d2 = await (await post(app.base, `/api/artifacts/${page.id}/deploy`, dbody)).json();
    assert.equal(d1.deployment.id, d2.deployment.id);
    assert.equal(d2.idempotentReplay, true);
    assert.equal(app.store.all("deployments").length, 1);
  } finally { app.close(); }
});

test("P1 partial build with zero artifacts is blocked by evidence gate", () => {
  const mission = { factory: "code", title: "Build landing page", objective: "Build a landing page website" };
  const ev = { status: "partial", summary: "half", artifacts: [], evidence: ["x"], risks: [], next: "n", skills_applied: [] };
  const v = validateEvidence(ev, [], mission);
  assert.equal(v.ok, false);
  assert.match(v.errors.join(), /partial build deliverable missing/);
  const withBody = { ...ev, artifacts: [{ name: "index.html", content: HTML, summary: "s" }] };
  assert.equal(validateEvidence(withBody, [], mission).ok, true);
});
