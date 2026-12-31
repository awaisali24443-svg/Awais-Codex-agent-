// Backend hardening batch 1 (2026-12-27) + bounded provider-retry ladder.
// Fake fetch / injected sleep+clock only — no live calls, no real delays.
import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { Engine, recoveryEligible, providerRetryWaiting, PROVIDER_RETRY_CAP } from "../modules/missions/backend.js";
import { runNext, classifyProviderError, isAutoRecoverableError } from "../modules/workers/backend.js";
import { validateEvidence } from "../modules/evidence/backend.js";
import { createClientProject, approveGate, pushProjectArtifactsToGitHub, planMissions, runProjectPipeline } from "../modules/pipeline/backend.js";
import { createGitHubClient, pushProjectToGitHub, } from "../modules/github/backend.js";
import { processInbound } from "../modules/whatsapp/backend.js";
import { missionTimeline } from "../modules/team-bus/backend.js";
import { createApp, clientIpFor } from "../src/server.js";

const noSleep = async () => {};
async function serve(env, store = new Store(null), fetchImpl) {
  const app = createApp({ store, env, fetchImpl });
  await new Promise((r) => app.server.listen(0, r));
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}`, close: () => app.server.close() };
}
function evidenceText(prompt) {
  const skills = [...prompt.matchAll(/\{"skill":"([^"]+)","how"/g)].map((m) => m[1]);
  return JSON.stringify({ status: "done", summary: "ok", artifacts: ["a"], evidence: ["proof"],
    risks: [], next: "none", skills_applied: skills.map((s) => ({ skill: s, how: `applied ${s}` })) });
}
// outcomes: array consumed per generateContent call; item = 503 | {status, body} | "ok"
function scriptedGemini(outcomes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(String(url));
    const o = outcomes[calls.length - 1] ?? "ok";
    const body = opts.body ? JSON.parse(opts.body) : {};
    const prompt = body.contents?.[0]?.parts?.[0]?.text || "";
    const jsonRes = (status, obj, headers = {}) => ({ ok: status < 300, status,
      json: async () => obj, text: async () => JSON.stringify(obj),
      headers: { get: (k) => headers[k.toLowerCase()] || null } });
    if (o === "ok") return jsonRes(200, { candidates: [{ content: { parts: [{ text: evidenceText(prompt) }] } }] });
    if (typeof o === "object") return jsonRes(o.status, o.body, o.headers);
    return jsonRes(o, { error: { message: o === 503 ? "This model is experiencing high demand" : "err" } });
  };
  return { fetchImpl, calls };
}
const jsonRes = (status, obj) => ({ ok: status < 300, status, statusText: "", text: async () => JSON.stringify(obj) });
function githubMock(handler) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const call = { method: opts.method || "GET", path: u.pathname, search: u.search,
      body: opts.body ? JSON.parse(opts.body) : null, signal: opts.signal };
    calls.push(call);
    return handler(call) || jsonRes(404, { message: "Not Found" });
  };
  return { calls, fetchImpl };
}
function projectWith(store, doneFactories) {
  const { project } = createClientProject(store, { clientName: "C", projectName: "Clinic Manager", intake: { features: ["Patients"] } });
  store.update("projects", project.id, { stage: "deploy-approval" });
  let codeMission;
  for (const factory of doneFactories) {
    const m = store.insert("missions", { projectId: project.id, factory, title: `${factory} t`, status: "done",
      evidence: { status: "done", summary: "ok", artifacts: ["app.js"] } });
    if (factory === "code") codeMission = m;
  }
  store.insert("approvals", { projectId: project.id, gate: "spec", decision: "approved", byWhom: "Awais" });
  if (codeMission) store.insert("artifacts", { name: "app.js", content: "console.log('clinic');\n", summary: "app",
    summaryOnly: false, missionId: codeMission.id, projectId: project.id, factory: "code", version: 1, bytes: 22 });
  approveGate(store, project.id, "deploy", "Awais");
  return project;
}
const ALL_DONE = ["code", "qa", "security", "video", "deploy"];
const GH_ENV = { GITHUB_TOKEN: "fake-test-token" };

// ---- 1. open access / healthz / clientIp ---------------------------------
test("hardening1: healthz liveness only, no key oracle; clientIp last hop", async () => {
  const app = await serve({ BEAST_MOCK: "1" });
  try {
    for (const headers of [{}, { "x-access-key": "anything" }]) {
      const r = await fetch(app.base + "/healthz", { headers });
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { ok: true, service: "beast-factory", skillRegistryLoaded: 25 }, "no diagnostics/config leak");
    }
    assert.equal((await fetch(app.base + "/api/state")).status, 200, "open access");
  } finally { app.close(); }
  assert.equal(clientIpFor({ headers: { "x-forwarded-for": "1.1.1.1, 2.2.2.2, 3.3.3.3" }, socket: {} }, { VERCEL: "1" }), "3.3.3.3");
});

// ---- 2. gate integrity -----------------------------------------------------
test("hardening2: run-pipeline autoApprove/autoVerify rejected without demo flag / in prod", async () => {
  const store = new Store(null);
  const { project } = createClientProject(store, { clientName: "C", projectName: "P", intake: {} });
  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" }, store);
  try {
    for (const flags of [{ autoApprove: true }, { autoVerify: true }]) {
      const r = await fetch(`${app.base}/api/projects/${project.id}/run-pipeline`,
        { method: "POST", headers: { "x-access-key": "k", "content-type": "application/json" }, body: JSON.stringify(flags) });
      assert.equal(r.status, 400); assert.match((await r.json()).error, /autoApprove\/autoVerify refused/);
    }
  } finally { app.close(); }
  const prod = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", VERCEL: "1", BEAST_ALLOW_DEMO_FLAGS: "1" }, store);
  try {
    const r = await fetch(`${prod.base}/api/projects/${project.id}/run-pipeline`,
      { method: "POST", headers: { "x-access-key": "k", "content-type": "application/json" }, body: JSON.stringify({ autoApprove: true }) });
    assert.equal(r.status, 400, "demo flag never works in production");
  } finally { prod.close(); }
  const demo = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", BEAST_ALLOW_DEMO_FLAGS: "1" }, store);
  try {
    const r = await fetch(`${demo.base}/api/projects/${project.id}/run-pipeline`,
      { method: "POST", headers: { "x-access-key": "k", "content-type": "application/json" }, body: JSON.stringify({ autoApprove: true, step: true }) });
    assert.equal(r.status, 200, "explicit demo flag outside production still works");
  } finally { demo.close(); }
});

test("hardening2: BEAST_MOCK + unsigned webhook refused in production", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "x" });
  const r = await runNext(engine, { factory: "research", env: { BEAST_MOCK: "1", VERCEL: "1" }, sleepImpl: noSleep });
  assert.equal(r.ok, false);
  assert.match(store.get("missions", mission.id).blockedReason, /BEAST_MOCK is refused in production/);
  const app = await serve({ BEAST_ACCESS_KEY: "k", VERCEL: "1", WHATSAPP_ALLOW_UNSIGNED_WEBHOOK: "1" });
  try {
    const res = await fetch(app.base + "/api/whatsapp/webhook", { method: "POST",
      headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /refused in production/);
  } finally { app.close(); }
});

// ---- 3/4/5. GitHub blast radius, PR, collision -----------------------------
test("hardening3: push blocked when security not done; dry-run partial lists it", async () => {
  const store = new Store(null);
  const project = projectWith(store, ["code", "qa", "video", "deploy"]); // security missing
  store.insert("missions", { projectId: project.id, factory: "security", title: "Security", status: "blocked", blockedReason: "503" });
  const { fetchImpl, calls } = githubMock(() => null);
  await assert.rejects(() => pushProjectArtifactsToGitHub(store, project.id, { env: GH_ENV, fetchImpl }),
    (e) => e.statusCode === 409 && e.code === "push_gate_incomplete" && e.missing.some((m) => /security not verified/.test(m)));
  assert.equal(calls.length, 0, "no GitHub call when gate incomplete");
  const preview = await pushProjectArtifactsToGitHub(store, project.id, { env: GH_ENV, fetchImpl, dryRun: true });
  assert.equal(preview.dryRun, true); assert.equal(preview.partial, true);
  assert.ok(preview.missing.some((m) => /security not verified/.test(m)), preview.missing.join());
  assert.match(preview.note, /partial preview/);
});

test("hardening3: secret scan + blocked paths + default branch refused, path only", async () => {
  const store = new Store(null);
  const project = projectWith(store, ALL_DONE);
  const approval = (s, id) => s.all("approvals", (a) => a.projectId === id && a.gate === "deploy").length > 0;
  await assert.rejects(() => pushProjectToGitHub(store, project.id, { env: GH_ENV, hasDeployApproval: approval,
    files: [{ path: ".github/workflows/ci.yml", content: "on: push" }] }), /refused push path: \.github\/workflows\/ci\.yml/);
  await assert.rejects(() => pushProjectToGitHub(store, project.id, { env: GH_ENV, hasDeployApproval: approval,
    files: [{ path: ".git/config", content: "x" }] }), /refused push path/);
  const secret = "github_pat_" + "A".repeat(30);
  await assert.rejects(() => pushProjectToGitHub(store, project.id, { env: GH_ENV, hasDeployApproval: approval,
    files: [{ path: "src/config.js", content: `const k = "${secret}";` }] }),
    (e) => /secret scan refused push: src\/config\.js/.test(e.message) && !e.message.includes(secret));
  await assert.rejects(() => pushProjectToGitHub(store, project.id, { env: GH_ENV, hasDeployApproval: approval,
    files: [{ path: ".env", content: "GEMINI_API_KEY=AIza" + "B".repeat(30) }] }), /secret scan refused/);
  // default branch
  const { fetchImpl } = githubMock((c) => {
    if (c.path === "/user") return jsonRes(200, { login: "awais" });
    if (c.method === "GET" && c.path === "/repos/awais/clinic-manager")
      return jsonRes(200, { name: "clinic-manager", private: true, description: "WAIS Studio client project: Clinic Manager",
        html_url: "https://github.com/awais/clinic-manager", default_branch: "main", owner: { login: "awais" } });
    return null;
  });
  await assert.rejects(() => pushProjectToGitHub(store, project.id, { env: GH_ENV, fetchImpl, hasDeployApproval: approval,
    branch: "main", files: [{ path: "a.txt", content: "x" }] }), /refused push to default branch/);
});

test("hardening3: github fetch has 10s timeout signal; data.errors preserved", async () => {
  let seenSignal = null;
  const gh = createGitHubClient({ env: GH_ENV, fetchImpl: async (url, opts) => {
    seenSignal = opts.signal;
    return jsonRes(422, { message: "Validation Failed", errors: [{ resource: "PullRequest", code: "custom", message: "already exists" }] });
  } });
  await assert.rejects(() => gh.createPullRequest("o", "r", { title: "t", head: "b", base: "main" }),
    (e) => e.githubStatus === 422 && e.errors?.[0]?.message === "already exists");
  assert.ok(seenSignal instanceof AbortSignal);
});

function pushMock({ repoExists = null, prList = [], prCreate = null } = {}) {
  return githubMock((c) => {
    if (c.path === "/user") return jsonRes(200, { login: "awais" });
    if (c.method === "GET" && /^\/repos\/awais\/[^/]+$/.test(c.path)) {
      const name = c.path.split("/").at(-1);
      const info = typeof repoExists === "function" ? repoExists(name) : repoExists;
      return info ? jsonRes(200, { name, private: true, description: info.description ?? "",
        html_url: `https://github.com/awais/${name}`, default_branch: "main", owner: { login: "awais" } })
        : jsonRes(404, { message: "Not Found" });
    }
    if (c.method === "POST" && c.path === "/user/repos")
      return jsonRes(201, { name: c.body.name, private: true, description: c.body.description,
        html_url: `https://github.com/awais/${c.body.name}`, default_branch: "main", owner: { login: "awais" } });
    if (c.method === "GET" && c.path.endsWith("/pulls")) return jsonRes(200, typeof prList === "function" ? prList() : prList);
    if (c.method === "POST" && c.path.endsWith("/pulls")) return prCreate || jsonRes(201, { number: 9, html_url: "https://github.com/awais/x/pull/9", state: "open" });
    if (c.method === "GET" && c.path.includes("/branches/")) return jsonRes(404, { message: "Branch not found" });
    if (c.method === "POST" && c.path.endsWith("/git/refs")) return jsonRes(201, { ref: c.body.ref, object: { sha: "base" } });
    if (c.method === "GET" && c.path.includes("/contents/")) return jsonRes(404, { message: "Not Found" });
    if (c.method === "PUT" && c.path.includes("/contents/")) return jsonRes(201, { commit: { sha: "c1" }, content: {} });
    // branch create needs base branch lookup
    return null;
  });
}
// getBranch(main) for createBranch: patch handler order — branches GET returns
// 404 above, which would break createBranch; so wrap: main branch exists.
function pushMock2(opts) {
  const inner = pushMock(opts);
  const fetchImpl = async (url, o = {}) => {
    const u = new URL(url);
    if ((o.method || "GET") === "GET" && u.pathname.endsWith("/branches/main")) {
      inner.calls.push({ method: "GET", path: u.pathname });
      return jsonRes(200, { name: "main", commit: { sha: "base" } });
    }
    return inner.fetchImpl(url, o);
  };
  return { calls: inner.calls, fetchImpl };
}

test("hardening4: PR existing reused; 422 relists; PR failure is partial prError, push still recorded", async () => {
  { // existing open PR
    const store = new Store(null); const project = projectWith(store, ALL_DONE);
    const { fetchImpl, calls } = pushMock2({ prList: [{ number: 5, html_url: "https://github.com/awais/clinic-manager/pull/5", state: "open" }] });
    const r = await pushProjectArtifactsToGitHub(store, project.id, { env: GH_ENV, fetchImpl });
    assert.deepEqual(r.pr, { number: 5, url: "https://github.com/awais/clinic-manager/pull/5", state: "open", existing: true });
    assert.ok(!calls.some((c) => c.method === "POST" && c.path.endsWith("/pulls")), "no duplicate PR create");
    const listCall = calls.find((c) => c.method === "GET" && c.path.endsWith("/pulls"));
    assert.match(decodeURIComponent(listCall.search), /head=awais:wais-studio\/clinic-manager/);
    assert.match(listCall.search, /base=main/);
  }
  { // 422 then relist finds it
    const store = new Store(null); const project = projectWith(store, ALL_DONE);
    let listed = 0;
    const { fetchImpl } = pushMock2({
      prList: () => (++listed === 1 ? [] : [{ number: 6, html_url: "u6", state: "open" }]),
      prCreate: jsonRes(422, { message: "Validation Failed", errors: [{ message: "already exists" }] }),
    });
    const r = await pushProjectArtifactsToGitHub(store, project.id, { env: GH_ENV, fetchImpl });
    assert.equal(r.pr.number, 6); assert.equal(r.pr.existing, true);
  }
  { // PR create hard-fails: files pushed, record saved with prError
    const store = new Store(null); const project = projectWith(store, ALL_DONE);
    const { fetchImpl } = pushMock2({ prCreate: jsonRes(500, { message: "boom" }) });
    const r = await pushProjectArtifactsToGitHub(store, project.id, { env: GH_ENV, fetchImpl });
    assert.equal(r.dryRun, false); assert.ok(r.prError); assert.equal(r.pr, undefined);
    assert.equal(store.get("projects", project.id).github.prError, r.prError);
    assert.equal(store.get("projects", project.id).github.commitSha, "c1");
  }
});

test("hardening5: duplicate repo collision suffixes; recorded repo kept on re-push", async () => {
  const store = new Store(null); const project = projectWith(store, ALL_DONE);
  // clinic-manager exists but belongs to someone/something else
  const { fetchImpl, calls } = pushMock2({ repoExists: (name) =>
    name === "clinic-manager" ? { description: "someone else's repo" } : null });
  const r = await pushProjectArtifactsToGitHub(store, project.id, { env: GH_ENV, fetchImpl });
  assert.equal(r.repo, `clinic-manager-${project.id.slice(0, 6)}`);
  assert.ok(!calls.some((c) => c.method === "PUT" && c.path.startsWith("/repos/awais/clinic-manager/")),
    "never pushed into the colliding repo");
  // re-push keeps recorded suffixed repo even though base name now matches desc
  const second = pushMock2({ repoExists: () => ({ description: "WAIS Studio client project: Clinic Manager" }) });
  const r2 = await pushProjectArtifactsToGitHub(store, project.id, { env: GH_ENV, fetchImpl: second.fetchImpl });
  assert.equal(r2.repo, r.repo);
});

test("hardening3: HTTP github-push ignores client owner/repo/branch/files", async () => {
  const store = new Store(null); const project = projectWith(store, ALL_DONE);
  const { fetchImpl, calls } = pushMock2({});
  const app = await serve({ BEAST_ACCESS_KEY: "k", ...GH_ENV }, store, fetchImpl);
  try {
    const r = await fetch(`${app.base}/api/projects/${project.id}/github-push`, { method: "POST",
      headers: { "x-access-key": "k", "content-type": "application/json" },
      body: JSON.stringify({ owner: "evil", repo: "evil-repo", branch: "main",
        files: [{ path: ".github/workflows/x.yml", content: "evil" }] }) });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.repo, "clinic-manager"); assert.equal(j.owner, "awais");
    assert.deepEqual(j.files, ["README.md", "WAIS-ARTIFACTS.md", "app.js"]);
    assert.ok(!JSON.stringify(calls).includes("evil"));
  } finally { app.close(); }
});

// ---- 6. caps / validation / stripping --------------------------------------
test("hardening6: evidence caps reject oversize with clear errors", () => {
  const base = { status: "done", summary: "s", artifacts: ["a"], evidence: ["e"], risks: [],
    skills_applied: [{ skill: "x", how: "y" }] };
  assert.equal(validateEvidence(base).ok, true);
  assert.match(validateEvidence({ ...base, summary: "s".repeat(8001) }).errors.join(), /summary too long \(max 8000/);
  assert.match(validateEvidence({ ...base, artifacts: Array(101).fill("a") }).errors.join(), /artifacts\[\] too many/);
  // >500-char artifact bodies are the deliverable now (2026-12-28): a
  // 501-char (and full HTML) body validates; only the 200k registry cap
  // and the 500-char summary cap still reject oversize.
  assert.equal(validateEvidence({ ...base, artifacts: ["a".repeat(501)] }).ok, true);
  assert.equal(validateEvidence({ ...base, artifacts: [{ name: "index.html", content: "<!doctype html>" + "x".repeat(5000), summary: "page" }] }).ok, true);
  assert.match(validateEvidence({ ...base, artifacts: ["a".repeat(200001)] }).errors.join(), /artifacts\[\] entry too long \(max 200000/);
  assert.match(validateEvidence({ ...base, artifacts: [{ name: "index.html", content: "x".repeat(200001) }] }).errors.join(), /artifacts\[\] content too long \(max 200000/);
  assert.match(validateEvidence({ ...base, artifacts: [{ name: "index.html", content: "ok", summary: "s".repeat(501) }] }).errors.join(), /artifacts\[\] summary must be text \(max 500/);
  assert.match(validateEvidence({ ...base, evidence: [42] }).errors.join(), /evidence\[\] entries must be text/);
});

test("hardening6: voice cap 20, artifact id validation, state+timeline strip lease/dataUrl", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "research", title: "R", objective: "x" });
  store.update("missions", mission.id, { status: "running",
    lease: { owner: "w1", token: "SECRET-LEASE-TOKEN", fence: 1, expiresAt: Date.now() + 60000 },
    voiceNotes: Array.from({ length: 20 }, (_, i) => ({ id: `n${i}`, dataUrl: "data:audio/webm;base64,AAAA", transcript: "t" })) });
  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" }, store);
  const H = { "x-access-key": "k", "content-type": "application/json" };
  try {
    let r = await fetch(`${app.base}/api/missions/${mission.id}/voice-notes`,
      { method: "POST", headers: H, body: JSON.stringify({ transcript: "one more" }) });
    assert.equal(r.status, 409); assert.match((await r.json()).error, /max 20/);
    r = await fetch(app.base + "/api/artifacts", { method: "POST", headers: H,
      body: JSON.stringify({ name: "a", projectId: "nope" }) });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /projectId not found/);
    r = await fetch(app.base + "/api/artifacts", { method: "POST", headers: H,
      body: JSON.stringify({ name: "a", missionId: "nope" }) });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /missionId not found/);
    const state = await (await fetch(app.base + "/api/state", { headers: H })).json();
    const m = state.missions.find((x) => x.id === mission.id);
    assert.ok(!JSON.stringify(state).includes("SECRET-LEASE-TOKEN"), "lease token stripped from state");
    assert.equal(m.lease.owner, "w1");
    assert.equal(m.providerRetryCap, PROVIDER_RETRY_CAP);
    assert.equal(m.nextRetryAt, null); assert.equal(m.providerRetryCount, 0);
    assert.ok(m.voiceNotes.every((n) => !("dataUrl" in n) && n.hasAudio === true));
  } finally { app.close(); }
  const tl = missionTimeline(store, mission.id);
  assert.ok(!JSON.stringify(tl).includes("SECRET-LEASE-TOKEN"));
  assert.ok(!JSON.stringify(tl.mission.voiceNotes).includes("dataUrl"));
});

// ---- 7/8/A. structured recovery, delayed fallback, ladder ------------------
test("hardening7: verify-reject notes containing 503 never grant recovery", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "security", title: "S", objective: "audit", modelId: "helium" });
  const ok = scriptedGemini(["ok", "ok"]);
  const env = { GEMINI_API_KEY: "fake" };
  await runNext(engine, { factory: "security", env, fetchImpl: ok.fetchImpl, sleepImpl: noSleep });
  engine.verifyMission(mission.id, { pass: false, notes: "looks like a 503 high demand page, redo" });
  await runNext(engine, { factory: "security", env, fetchImpl: ok.fetchImpl, sleepImpl: noSleep });
  const failed = engine.verifyMission(mission.id, { pass: false, notes: "still wrong, 503 everywhere" });
  assert.equal(failed.status, "failed"); assert.equal(failed.requestCount, 2);
  assert.equal(recoveryEligible(failed), false, "verify-reject 503 text must not grant recovery");
  assert.throws(() => engine.requeueMission(mission.id), /request cap/);
  // legacy crafted verify-reject text alone also refused
  store.update("missions", mission.id, { verifyRejectedAt: null,
    blockedReason: "verification failed after repair round: got 503 high demand" });
  assert.equal(recoveryEligible(store.get("missions", mission.id)), false);
});

test("hardening7/8: 429-short delayed fallback; PerDay rotates model, never same-model retry; classify", async () => {
  assert.equal(classifyProviderError(Object.assign(new Error("Gemini API 429: x"), { status: 429, retryDelaySec: 2 })).kind, "429-short");
  assert.equal(classifyProviderError(Object.assign(new Error("Gemini API 429: PerDay"), { status: 429, perDayQuota: true })).kind, "429-perday");
  assert.equal(isAutoRecoverableError(Object.assign(new Error("Gemini API 429: x"), { status: 429, retryDelaySec: 2 })), "429-short");
  const env = { GEMINI_API_KEY: "fake" };
  { // 429-short -> delayed fallback completes, ledger exactly 2
    const store = new Store(null); const engine = new Engine(store);
    const { mission } = engine.createMission({ factory: "architect", title: "S", objective: "x", modelId: "helium" });
    const delays = [];
    const { fetchImpl, calls } = scriptedGemini([
      { status: 429, body: { error: { message: "rate", details: [{ retryDelay: "2s", quotaId: "GenerateRequestsPerMinute" }] } } },
      "ok"]);
    const r = await runNext(engine, { factory: "architect", env, fetchImpl, sleepImpl: async (ms) => delays.push(ms) });
    assert.equal(r.ok, true); assert.equal(calls.length, 2);
    assert.deepEqual(delays, [2000], "slept the retryDelay before fallback");
    assert.equal(store.get("missions", mission.id).requestCount, 2);
    assert.equal(engine.quotaEntriesFor(mission.id).length, 2);
  }
  { // PerDay 429 -> different fallback model once, within caps
    const store = new Store(null); const engine = new Engine(store);
    const { mission } = engine.createMission({ factory: "architect", title: "S", objective: "x", modelId: "helium" });
    store.update("missions", mission.id, { requestCount: 1, requests: [{ n: 1, modelId: "helium" }] });
    store.insert("quotaLedger", { missionId: mission.id, lane: "brain", units: 1, day: "2026-12-27",
      status: "spent", requestNumber: 1, idempotencyKey: `quota:${mission.id}:req1` });
    const { fetchImpl, calls } = scriptedGemini([
      { status: 429, body: { error: { message: "quota", details: [{ quotaId: "GenerateRequestsPerDayPerProject", retryDelay: "30s" }] } } }, "ok"]);
    const r = await runNext(engine, { factory: "architect", env, fetchImpl, sleepImpl: noSleep });
    assert.equal(r.ok, true); assert.equal(calls.length, 2, "PerDay rotates to fallback, never retries same model");
    const m = store.get("missions", mission.id);
    assert.equal(m.status, "verify");
    assert.equal(m.autoRecovery.cause, "429-perday");
    assert.notEqual(m.autoRecovery.toModelId, "helium");
  }
  { // 503 switch to a different model sleeps 0.5-1.5s (Phase0 fast switch)
    const store = new Store(null); const engine = new Engine(store);
    engine.createMission({ factory: "architect", title: "S", objective: "x", modelId: "helium" });
    const delays = [];
    const { fetchImpl } = scriptedGemini([503, "ok"]);
    const r = await runNext(engine, { factory: "architect", env, fetchImpl,
      sleepImpl: async (ms) => delays.push(ms), random: () => 0.5 });
    assert.equal(r.ok, true);
    assert.equal(delays.length, 1); assert.ok(delays[0] >= 500 && delays[0] <= 1500, `delay ${delays[0]}`);
  }
});

test("ladderA: rotation + backoff + hard cap 6, ledger reasons provider-retry-N", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const { mission } = engine.createMission({ factory: "security", title: "Security", objective: "audit", modelId: "helium" });
  // Requests 1-2 already spent on provider 503 (live shape), structured flag set.
  store.update("missions", mission.id, { status: "blocked", requestCount: 2,
    resolvedModelId: "flash-lite-3-5",
    requests: [{ n: 1, modelId: "helium" }, { n: 2, modelId: "flash-lite-3-5" }],
    providerFailure: { kind: "503", at: new Date().toISOString(), requestCount: 2 },
    blockedReason: "model request failed: Gemini API 503 high demand — auto-recovery also failed" });
  for (const n of [1, 2]) store.insert("quotaLedger", { missionId: mission.id, lane: "brain", units: 1,
    day: "2026-12-27", status: "spent", requestNumber: n, idempotencyKey: `quota:${mission.id}:req${n}` });
  const env = { GEMINI_API_KEY: "fake" };
  const expectedModels = ["flash-lite-3-1", "flash-lite-3-1"]; // in-run fallback was 3-5, ladder rotates back to 3-1
  let now = Date.now();
  for (let i = 0; i < 2; i++) {
    const m0 = store.get("missions", mission.id);
    assert.equal(recoveryEligible(m0, { now }), true, `eligible before retry ${i + 1}`);
    const rq = engine.requeueMission(mission.id, { now });
    assert.equal(rq.modelId, expectedModels[i], `rotation step ${i + 1}`);
    assert.equal(rq.providerRetryCount, i * 2 + 1); // in-run rotation also counts
    const { fetchImpl, calls } = scriptedGemini([503, 503]);
    const r = await runNext(engine, { factory: "security", env, fetchImpl, sleepImpl: noSleep,
      random: () => 0, now: () => now });
    assert.equal(r.ok, false); assert.equal(calls.length, 2, "503 rotates in-run to next model");
    const m = store.get("missions", mission.id);
    assert.equal(m.status, "blocked"); assert.equal(m.requestCount, 4 + i * 2);
    assert.equal(m.providerFailure.kind, "503", "structured flag from provider path only");
    if (i < 1) {
      const backoff = [15_000, 45_000][i]; // retry count advanced by in-run rotation // Phase0 speed: rotation inside 20m window
      assert.equal(Date.parse(m.nextRetryAt) - now, backoff, `backoff ${backoff}ms (jitter 0 injected)`);
      assert.equal(recoveryEligible(m, { now }), false, "in backoff");
      assert.equal(providerRetryWaiting(m, { now }), true);
      assert.throws(() => engine.requeueMission(mission.id, { now }), /provider retry waiting/);
      now = Date.parse(m.nextRetryAt) + 1; // advance injected clock
    } else {
      assert.equal(m.nextRetryAt, null, "cap reached: no next retry");
    }
  }
  const m = store.get("missions", mission.id);
  assert.equal(m.requestCount, PROVIDER_RETRY_CAP);
  assert.equal(recoveryEligible(m, { now: now + 10 ** 9 }), false, "hard cap 6, never infinite");
  assert.throws(() => engine.requeueMission(mission.id, { now: now + 10 ** 9 }), /request cap/);
  const reasons = engine.quotaEntriesFor(mission.id).map((q) => q.reason);
  assert.ok(reasons.some((x) => /^provider-retry-3:/.test(x)), reasons.join(" | "));
  assert.ok(reasons.some((x) => /^auto-recovery: .* 503$/.test(x)), reasons.join(" | "));
});

test("ladderA: pipeline reports waiting provider retry instead of dead-end", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const { project } = createClientProject(store, { clientName: "T", projectName: "proj-wait", intake: { features: ["Core"] } });
  planMissions(engine, store.get("projects", project.id));
  const retryAt = new Date(Date.now() + 180_000).toISOString();
  for (const m of store.all("missions", (x) => x.projectId === project.id)) {
    if (["architect", "code", "qa", "video"].includes(m.factory))
      store.update("missions", m.id, { status: "done", evidence: { status: "done", summary: "ok", artifacts: ["a"], evidence: ["e"] } });
    if (m.factory === "security")
      store.update("missions", m.id, { status: "blocked", requestCount: 3, providerRetryCount: 1,
        providerFailure: { kind: "503", requestCount: 3 }, nextRetryAt: retryAt,
        blockedReason: "model request failed: Gemini API 503 high demand" });
  }
  store.update("projects", project.id, { stage: "qa" });
  store.insert("approvals", { projectId: project.id, gate: "spec", decision: "approved", byWhom: "Awais" });
  const report = await runProjectPipeline(engine, project.id, { env: { GEMINI_API_KEY: "fake" },
    fetchImpl: async () => { throw new Error("must not call model during backoff"); }, step: true });
  assert.ok(report.steps.some((s) => s.includes(`waiting: provider retry at ${retryAt}`)), report.steps.join(" | "));
  assert.match(report.nextAction, /waiting: provider retry at/);
  const sec = store.all("missions", (m) => m.projectId === project.id && m.factory === "security")[0];
  assert.equal(sec.status, "blocked", "not requeued during backoff");
});

// ---- 9. WhatsApp cap --------------------------------------------------------
test("hardening9: webhook payload capped at 20 messages", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const messages = Array.from({ length: 25 }, (_, i) => ({ from: "923001234567", id: `w${i}`,
    type: "text", text: { body: "status" } }));
  const payload = { entry: [{ changes: [{ value: { messages } }] }] };
  const r = await processInbound(engine, payload, { env: { WHATSAPP_ALLOWED_NUMBERS: "923001234567" } });
  assert.equal(r.processed, 20); assert.equal(r.truncated, 5);
});

// ---- 10. run-by-mission ------------------------------------------------------
test("hardening10: run-next missionId claims that mission; 409 if not queued", async () => {
  const store = new Store(null); const engine = new Engine(store);
  const a = engine.createMission({ factory: "research", title: "First", objective: "a" }).mission;
  const b = engine.createMission({ factory: "research", title: "Second", objective: "b" }).mission;
  const app = await serve({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" }, store);
  const H = { "x-access-key": "k", "content-type": "application/json" };
  try {
    let r = await fetch(app.base + "/api/run-next", { method: "POST", headers: H,
      body: JSON.stringify({ missionId: b.id }) });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.mission.id, b.id, "ran the named mission, not queue head");
    assert.equal(store.get("missions", a.id).status, "queued");
    r = await fetch(app.base + "/api/run-next", { method: "POST", headers: H,
      body: JSON.stringify({ missionId: b.id }) });
    assert.equal(r.status, 409, "verify mission is not queued");
    r = await fetch(app.base + "/api/run-next", { method: "POST", headers: H,
      body: JSON.stringify({ missionId: "does-not-exist" }) });
    assert.equal(r.status, 404);
  } finally { app.close(); }
});

test("legacy live Security mission at request 3 enters ladder on exact provider prefix only", () => {
  const base = { status: "blocked", requestCount: 3, providerFailure: null, nextRetryAt: null };
  assert.equal(recoveryEligible({ ...base,
    blockedReason: "model request failed: Gemini API 503 — The model is overloaded. Please try again later." }), true);
  assert.equal(recoveryEligible({ ...base,
    blockedReason: "verification failed: model request failed: Gemini API 503" }), false);
  assert.equal(recoveryEligible({ ...base, blockedReason: "some 503 high demand note" }), false);
  assert.equal(recoveryEligible({ ...base, requestCount: PROVIDER_RETRY_CAP,
    blockedReason: "model request failed: Gemini API 503 — overloaded" }), false);
});
