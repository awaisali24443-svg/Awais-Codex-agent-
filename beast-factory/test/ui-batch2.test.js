// UI Beast batch 2 (2026-12-27): Run-by-id, provider retry ladder UI,
// mobile nav/main CSS, auth-locked 429 + key persistence, api timeout,
// quota honesty, handover DRAFT, push gate/PR, GitHub test, polling
// cadence + state slice, dead code, voice language in Settings, drafts.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApp } from "../src/server.js";
import { Store } from "../src/db.js";
import { createClientProject, generateHandover } from "../modules/pipeline/backend.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

// Extract a top-level function (brace-matched) and run it for real.
function extractFn(name) {
  let start = js.indexOf(`function ${name}(`);
  if (js.slice(start - 6, start) === "async ") start -= 6;
  assert.ok(start >= 0, `${name} present in app.js`);
  let depth = 0, i = js.indexOf(") {", start) + 2; // body brace (skips default-param {})
  for (; i < js.length; i++) {
    if (js[i] === "{") depth++;
    else if (js[i] === "}" && --depth === 0) break;
  }
  return js.slice(start, i + 1);
}
function extract(name, sandbox = {}, prelude = "") {
  return new Function(...Object.keys(sandbox),
    `${prelude}\n${extractFn(name)}; return ${name};`)(...Object.values(sandbox));
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

test("batch2-1/2: Run-by-id, requeue auto-run, retry ladder card behaviour", () => {
  for (const m of ["data-run=", "runMissionById", "requeueAndRun",
    'body: JSON.stringify({ missionId: id })', "await runMissionById(r.mission.id)",
    "missionRetryLine", "missionActs", "waiting: provider retry at"])
    assert.ok(js.includes(m), `js marker ${m}`);
  assert.ok(!js.includes('body: JSON.stringify({ factory: current }) }); await load(); toast(rr.ok'),
    "composer no longer runs whatever is next in the factory");

  const retryWaitMs = extract("retryWaitMs");
  const retryCountdown = extract("retryCountdown");
  const future = new Date(Date.now() + 12 * 60000).toISOString();
  assert.ok(retryWaitMs(future) > 0 && retryWaitMs(new Date(Date.now() - 1000).toISOString()) === 0);
  assert.match(retryCountdown(future), /next retry .*in ~1[12] min/);
  assert.match(retryCountdown(new Date(Date.now() - 1000).toISOString()), /guzar gaya/);

  const prelude = `${extractFn("retryWaitMs")}\n${extractFn("retryCountdown")}`;
  const missionActs = extract("missionActs", { esc }, prelude);
  const missionRetryLine = extract("missionRetryLine", { esc }, prelude);
  // Queued card gets a contextual Run button.
  assert.match(missionActs({ id: "m1", status: "queued", requestCount: 0 }), /data-run="m1"[^>]*>▶ Run</);
  // Blocked in backoff: retry count/cap + countdown + waiting line, and
  // both retry buttons disabled with an honest "Retry at" label.
  const blocked = { id: "m2", status: "blocked", requestCount: 3, recoveryEligible: false,
    providerRetryCount: 1, providerRetryCap: 6, nextRetryAt: future, blockedReason: "model request failed: Gemini API 503" };
  const line = missionRetryLine(blocked);
  assert.match(line, /Provider retry 1\/6/);
  assert.match(line, /waiting: provider retry at/);
  const acts = missionActs(blocked);
  assert.match(acts, /data-requeue="m2" disabled title="Provider backoff/);
  assert.match(acts, /data-recover="m2"[^>]*disabled/);
  assert.match(acts, /Retry at /);
  // Backoff passed + eligible: buttons enabled again.
  const ready = { ...blocked, nextRetryAt: new Date(Date.now() - 1000).toISOString(), recoveryEligible: true };
  assert.doesNotMatch(missionActs(ready), /disabled/);
  assert.match(missionActs(ready), /Requeue &amp; run/);
});

test("batch2-3: mobile nav fixed-bottom under 859px, main clears sidebar >=860px (360/1024 reasoning)", () => {
  assert.ok(!css.includes("#mobileNav{position:static}"), "final static override gone");
  const mobile = css.slice(css.lastIndexOf("@media(max-width:859px)"));
  assert.match(mobile, /#mobileNav\{position:fixed;left:0;right:0;bottom:0/, "fixed bottom nav on phones");
  assert.match(mobile, /env\(safe-area-inset-bottom\)/, "safe-area padding kept");
  const desktop = css.slice(css.lastIndexOf("@media(min-width:860px)"));
  // Hardening round 2 superseded the 760px cap (white-void evidence):
  // main starts after the 300px sidebar and uses the remaining width.
  assert.match(desktop, /#main\{margin-left:300px;margin-right:0;max-width:1180px;width:calc\(100% - 300px\)/);
  assert.equal(1024 - 300, 724); assert.ok(300 + 724 <= 1024);
  // Nav lives OUTSIDE the transformed drawer, else fixed resolves against it.
  const sidebarAt = html.indexOf('id="sidebar"'), navAt = html.indexOf('id="mobileNav"');
  assert.ok(sidebarAt >= 0 && navAt > sidebarAt);
  assert.ok(html.slice(sidebarAt, navAt).includes("</nav>"), "sidebar closed before mobileNav (not nested)");
});

test("batch2-4/5: 429 = auth-locked, key persisted only after success, api timeout + requestId", async () => {
  const classify = extract("classifyApiError");
  assert.equal(classify(401), "login");
  assert.equal(classify(429), "locked");
  for (const st of [0, 403, 500, 503, undefined]) assert.equal(classify(st), "net", String(st));
  assert.ok(js.includes("pendingAccessKey"), "pending key in memory");
  const loginSeg = js.slice(js.indexOf('$("#loginForm").onsubmit'), js.indexOf('$("#missionObjective")'));
  assert.ok(!loginSeg.includes('localStorage.setItem("beastAccessKey"'), "login submit does not persist before success");
  assert.match(js, /state = await api\(catalogue \? "\/api\/state\?light=1" : "\/api\/state"\);\n  if \(pendingAccessKey\) \{ localStorage\.setItem\("beastAccessKey", pendingAccessKey\)/,
    "persisted only after successful /api/state (light poll after catalogue)");
  assert.ok(js.includes("AUTH_LOCKED_MSG") && js.includes("locked for 5 minutes"));
  assert.ok(js.includes("AbortController") && js.includes("API_TIMEOUT_MS = 65000"));
  assert.ok(js.includes("(request ${e.requestId})"), "error toast carries requestId");

  // Run api() for real with stubbed fetch/localStorage.
  const removed = [];
  const sandbox = {
    key: () => "candidate", showLogin: () => {},
    localStorage: { removeItem: (k) => removed.push(k) },
    AUTH_LOCKED_MSG: "locked-msg", API_TIMEOUT_MS: 10,
    fetch: null, // set per case below via closure object
  };
  const holder = { impl: null };
  sandbox.fetch = (...a) => holder.impl(...a);
  const api = extract("api", sandbox, "let pendingAccessKey = 'candidate';");
  const resp = (status, body) => ({ status, ok: status < 400, json: async () => body, headers: { get: () => null } });

  holder.impl = async () => resp(429, { error: "too many failed access-key attempts — locked for 5 minutes", requestId: "req-429" });
  await assert.rejects(api("/api/state"), (e) => e.status === 429 && e.message === "locked-msg" && e.requestId === "req-429");

  holder.impl = async () => resp(500, { error: "boom", requestId: "req-500" });
  await assert.rejects(api("/api/state"), (e) => e.status === 500 && e.requestId === "req-500");

  holder.impl = async () => resp(401, { error: "access key required" });
  await assert.rejects(api("/api/state"), (e) => e.status === 401);
  assert.deepEqual(removed, ["beastAccessKey"], "wrong key removed, never kept saved");

  // Timeout: fetch that only settles when the AbortController fires.
  holder.impl = (path, opts) => new Promise((_, reject) => {
    opts.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
  });
  await assert.rejects(api("/api/run-next", { method: "POST" }),
    (e) => e.code === "timeout" && /Still running/.test(e.message) && /Card check karo/.test(e.message));
});

test("batch2-6: quota honesty — usage in Settings, no Bulk 28800/Router/Memory as usable", () => {
  const quotaAt = html.indexOf('id="quotaBox"');
  assert.ok(quotaAt > html.indexOf('id="settingsCard"'), "usage panel inside Settings");
  assert.ok(!html.includes("quota-wrap hidden"), "hidden hero quota panel gone");
  assert.ok(js.includes("This chat runs on"), "effective model + remaining shown");
  assert.ok(!js.includes("q.budget.toLocaleString()"), "summed lane budget never advertised");

  const laneDefault = js.match(/const LANE_DEFAULT_MODEL_ID = \{[^}]*\};/)[0];
  const laneQuotaDisplay = extract("laneQuotaDisplay", {}, laneDefault);
  const models = [
    { id: "flash-lite-3-5", name: "Gemini 3.5 Flash Lite", callable: true, rpd: 500, usedToday: 37 },
    { id: "decision-2", name: "Gemini Decision 2", callable: false, rpd: 10000, usedToday: 0 },
    { id: "embedding-2", name: "Gemini Embedding 2", callable: false, rpd: 1000, usedToday: 0 },
  ];
  const bulk = laneQuotaDisplay({ lane: "bulk", label: "Bulk", budget: 28800 }, models);
  assert.equal(bulk.usable, true);
  assert.equal(bulk.rpd, 500, "Bulk shows default Flash Lite 500/day, not 28,800");
  assert.equal(bulk.remaining, 463);
  for (const lane of ["router", "memory"]) {
    const d = laneQuotaDisplay({ lane, label: lane, budget: 20000 }, models);
    assert.equal(d.usable, false, `${lane} not usable`);
    assert.match(d.note, /no usable quota/);
  }
});

test("batch2-7/8: handover DRAFT, push missing list, PR/prError rendering", () => {
  const stages = js.match(/const PROJECT_STAGES = \[[^\]]*\];/)[0];
  const handoverDraftLabel = extract("handoverDraftLabel", {}, stages);
  assert.equal(handoverDraftLabel({ stage: "build" }, 2, 7), "DRAFT · 2/7 done");
  assert.equal(handoverDraftLabel({ stage: "handover" }, 7, 7), null);
  assert.equal(handoverDraftLabel({ stage: "maintenance" }, 7, 7), null);

  const pushMissingFor = extract("pushMissingFor");
  const ms = [
    { factory: "qa", status: "done" }, { factory: "security", status: "queued" },
    { factory: "video", status: "verify" },
  ];
  assert.deepEqual(pushMissingFor(ms, false),
    ["security not verified (queued)", "video not verified (verify)", "deploy not verified (no mission)", "deploy approval"]);
  const allDone = ["qa", "security", "video", "deploy"].map((factory) => ({ factory, status: "done" }));
  assert.deepEqual(pushMissingFor(allDone, true), []);
  for (const m of ["Push locked — missing:", "p.github.pr", "PR #", "p.github.prError",
    "githubTestBtn", "/api/github/test", "Test connection"])
    assert.ok((js + html).includes(m), `marker ${m}`);

  // Server bundle label.
  const store = new Store(null);
  const { project } = createClientProject(store, { clientName: "C", projectName: "P", intake: { features: ["A"] } });
  const draft = generateHandover(store, project.id);
  assert.equal(draft.draft, true);
  assert.match(draft.label, /^DRAFT — 0\/0 missions done, stage intake/);
  store.update("projects", project.id, { stage: "handover" });
  const final = generateHandover(store, project.id);
  assert.equal(final.draft, false);
  assert.match(final.label, /^Final handover/);
});

test("batch2-8/9: /api/github/test (authed, login/redacted error) + state slice 200/total + poll cadence", async () => {
  const pollDelayMs = extract("pollDelayMs");
  assert.equal(pollDelayMs({ missions: [{ status: "running" }] }), 20000);
  assert.equal(pollDelayMs({ missions: [{ status: "verify" }] }), 20000);
  assert.equal(pollDelayMs({ missions: [{ status: "done" }, { status: "queued" }] }), 60000);
  assert.equal(pollDelayMs(null), 60000);
  assert.ok(js.includes("schedulePoll") && !js.includes("}, 20000);"), "no fixed 20s interval");

  const ghResp = (status, body) => ({ ok: status < 400, status, statusText: "", text: async () => JSON.stringify(body) });
  async function boot(env, fetchImpl) {
    const store = new Store(null);
    const { server } = createApp({ store, env, fetchImpl });
    await new Promise((res) => server.listen(0, res));
    return { store, server, base: `http://127.0.0.1:${server.address().port}` };
  }
  const H = { "x-access-key": "k" };

  // Configured + good token -> login, token never in body; unauth -> 401.
  let app = await boot({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", GITHUB_TOKEN: "fake-test-token" },
    async (url) => { assert.match(String(url), /api\.github\.com\/user$/); return ghResp(200, { login: "awais-test", id: 1 }); });
  try {
    assert.equal((await fetch(app.base + "/api/github/test")).status, 401, "authed only");
    const r = await (await fetch(app.base + "/api/github/test", { headers: H })).json();
    assert.deepEqual(r, { ok: true, configured: true, login: "awais-test" });
    assert.ok(!JSON.stringify(r).includes("fake-test-token"));
    // State slice: 205 missions -> latest 200 + total.
    for (let i = 0; i < 205; i++)
      app.store.insert("missions", { factory: "research", title: `T${i}`, objective: "o", status: "done", voiceNotes: [] });
    const st = await (await fetch(app.base + "/api/state", { headers: H })).json();
    assert.equal(st.missions.length, 200);
    assert.equal(st.missionsTotal, 205);
    assert.equal(st.missions.at(-1).title, "T204", "newest kept");
    assert.equal(st.missions[0].title, "T5", "oldest sliced off");
  } finally { app.server.close(); }

  // Not configured -> honest ok:false.
  app = await boot({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" }, async () => { throw new Error("must not be called"); });
  try {
    const r = await (await fetch(app.base + "/api/github/test", { headers: H })).json();
    assert.equal(r.ok, false); assert.equal(r.configured, false);
    assert.match(r.error, /GITHUB_TOKEN is not set/);
  } finally { app.server.close(); }

  // Bad token -> redacted error, token value never leaks.
  app = await boot({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", GITHUB_TOKEN: "fake-test-token" },
    async () => ghResp(401, { message: "Bad credentials fake-test-token" }));
  try {
    const r = await (await fetch(app.base + "/api/github/test", { headers: H })).json();
    assert.equal(r.ok, false); assert.equal(r.configured, true);
    assert.ok(!r.error.includes("fake-test-token"), "error redacted");
  } finally { app.server.close(); }
});

test("batch2-10: dead code gone, voice language in Settings, per-chat draft + char count", () => {
  assert.ok(!js.includes("factoryStrip") && !html.includes("factoryStrip"), "factoryStrip remnants removed");
  assert.ok(!html.includes('id="runNext"') && !js.includes('$("#runNext")'), "dead hidden Run button removed");
  assert.equal((html.match(/Separate keys are inactive/g) || []).length, 1, "duplicate per-factory-keys text removed");
  assert.ok(!html.includes("Phase built"), "duplicate inactive-keys paragraph gone");
  // Voice language select: exactly one, inside Settings voice section.
  assert.equal((html.match(/id="voiceLang"/g) || []).length, 1);
  assert.ok(html.indexOf('id="voiceLang"') > html.indexOf("<h3>Voice</h3>"), "voice language in Settings voice section");
  assert.ok(html.includes('id="draftCount"') && html.includes("0 / 4000"), "char count vs limit");

  // Draft behaviour for real: save in one chat, switch, switch back.
  const el = { value: "", maxLength: 4000 };
  const count = { textContent: "" };
  const storeMap = new Map();
  const localStorage = {
    getItem: (k) => storeMap.get(k) ?? null,
    setItem: (k, v) => storeMap.set(k, v),
    removeItem: (k) => storeMap.delete(k),
  };
  const $ = (s) => (s === "#missionObjective" ? el : count);
  const code = `let draftFactory = null;\n${extractFn("draftKey")}\n${extractFn("updateDraftCount")}\n${extractFn("saveDraft")}\n${extractFn("restoreDraft")}\n${extractFn("clearDraft")}\nreturn { saveDraft, restoreDraft, clearDraft };`;
  const draft = new Function("$", "localStorage", code)($, localStorage);
  draft.restoreDraft("code");
  el.value = "build the thing"; draft.saveDraft();
  assert.equal(count.textContent, "15 / 4000");
  draft.restoreDraft("qa");
  assert.equal(el.value, "", "other chat starts with its own (empty) draft");
  el.value = "test it"; draft.saveDraft();
  draft.restoreDraft("code");
  assert.equal(el.value, "build the thing", "draft preserved across chat switch");
  draft.clearDraft();
  assert.equal(storeMap.has("beastDraft:code"), false, "sent draft cleared");
});
