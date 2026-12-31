// UI Beast batch 2 (2026-12-27): Run-by-id, provider retry ladder UI,
// mobile nav/main CSS, open access (no sign-in), api timeout,
// quota honesty, handover DRAFT, push gate/PR, GitHub test, polling
// cadence + state slice, dead code, voice language in Settings, drafts.
import test from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApp } from "../src/server.js";
import { Store } from "../src/db.js";
import { createClientProject, generateHandover } from "../modules/pipeline/backend.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = readAppJs();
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
    'body: JSON.stringify({ missionId: id, manual: true })', "await runMissionById(r.mission.id)",
    "missionRetryLine", "missionActs", "waiting: provider retry at"])
    assert.ok(js.includes(m), `js marker ${m}`);
  assert.ok(!js.includes('body: JSON.stringify({ factory: current }) }); await load(); toast(rr.ok'),
    "composer no longer runs whatever is next in the factory");

  const retryWaitMs = extract("retryWaitMs");
  const retryCountdown = extract("retryCountdown");
  const future = new Date(Date.now() + 12 * 60000).toISOString();
  assert.ok(retryWaitMs(future) > 0 && retryWaitMs(new Date(Date.now() - 1000).toISOString()) === 0);
  assert.match(retryCountdown(future), /next retry .*in ~1[12] min/);
  assert.match(retryCountdown(new Date(Date.now() - 1000).toISOString()), /has passed/);

  const prelude = `${extractFn("retryWaitMs")}\n${extractFn("retryCountdown")}`;
  const missionActs = extract("missionActs", { esc, leaseExpired: (m) => m.status === "running" && (!m.lease || !(Number(m.lease.expiresAt) >= Date.now())) }, prelude);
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

test("batch2-3: mobile nav fixed-bottom under 859px, desktop centred pill + wide main (no sidebar)", () => {
  const mobile = css.slice(css.indexOf("@media(max-width:859px)")); // first 859 block = bottom nav; later ones are layout tweaks
  assert.match(mobile, /#mobileNav\{position:fixed;left:0;right:0;bottom:0/, "fixed bottom nav on phones");
  assert.match(mobile, /env\(safe-area-inset-bottom\)/, "safe-area padding kept");
  const desktop = css.slice(css.lastIndexOf("@media(min-width:860px)"));
  // Clean front: no sidebar to clear at 1024px; centred 980px main,
  // sticky pill nav. 360px phone: bottom nav, main padding clears it.
  assert.match(desktop, /#main\{max-width:980px;padding:24px 28px 56px\}/);
  assert.match(desktop, /#mobileNav\{position:sticky/);
  assert.ok(!css.includes("margin-left:300px"), "no sidebar offset");
  assert.ok(!html.includes('id="sidebar"') && !html.includes('id="factoryList"'), "no sidebar/specialist list");
  assert.ok(html.indexOf('id="mobileNav"') < html.indexOf('id="main"'), "nav before main, not nested in a drawer");
});

test("batch2-4/5: login screen, key never stored, api timeout + requestId", async () => {
  const classify = extract("classifyApiError");
  assert.equal(classify(429), "rate");
  assert.equal(classify(401), "auth");
  for (const st of [0, 403, 500, 503, undefined]) assert.equal(classify(st), "net", String(st));
  for (const gone of ["pendingAccessKey", "AUTH_LOCKED_MSG"])
    assert.ok(!js.includes(gone), `no ${gone} in app.js`);
  for (const marker of ['id="login"', 'id="loginForm"', 'id="accessKey"', 'id="logoutBtn"'])
    assert.ok(html.includes(marker), `login marker ${marker} in index.html`);
  assert.ok(js.includes("showLogin"), "401 shows login");
  assert.ok(html.includes("Write your task — Awais Codex completes it."), "one-line what-it-is on first screen");
  assert.ok(html.includes("starter-chip"), "starter chips visible immediately");
  assert.ok(js.includes('localStorage.removeItem("beastAccessKey")'), "stale saved key forgotten");
  assert.ok(js.includes("AbortController") && js.includes("API_TIMEOUT_MS = 65000"));
  assert.ok(js.includes("(request ${e.requestId})"), "error toast carries requestId");

  const sandbox = { API_TIMEOUT_MS: 10, fetch: null };
  const holder = { impl: null };
  sandbox.fetch = (...a) => holder.impl(...a);
  const api = extract("api", sandbox);
  const resp = (status, body) => ({ status, ok: status < 400, json: async () => body, headers: { get: () => null } });

  holder.impl = async () => resp(429, { error: "rate limit: run operations are capped", requestId: "req-429" });
  await assert.rejects(api("/api/state"), (e) => e.status === 429 && /rate limit/.test(e.message) && e.requestId === "req-429");

  holder.impl = async () => resp(500, { error: "boom", requestId: "req-500" });
  await assert.rejects(api("/api/state"), (e) => e.status === 500 && e.requestId === "req-500");

  // No auth header is ever sent.
  let sentHeaders = null;
  holder.impl = async (path, opts) => { sentHeaders = opts.headers; return resp(200, { ok: true }); };
  await api("/api/state");
  assert.ok(!("x-access-key" in sentHeaders), "no access-key header");

  const timeoutApi = extract("api", { API_TIMEOUT_MS: 10,
    fetch: (path, opts) => new Promise((_, reject) => {
      opts.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }) });
  await assert.rejects(timeoutApi("/api/run-next", { method: "POST" }),
    (e) => e.code === "timeout" && /Timed out/.test(e.message) && /Retry button/.test(e.message));
});

test("batch2-6: quota honesty — no quota/lane clutter, one-ledger note, no Bulk 28800 as usable", () => {
  // Clean front removed the quota panel + lane/model picker entirely.
  // Quota caps themselves are backend-enforced (audit/hardening tests);
  // the UI must not advertise summed lane budgets as usable quota.
  assert.ok(!html.includes('id="quotaBox"'), "no quota panel");
  assert.ok(!html.includes("28800") && !js.includes("28800"), "Bulk 28800 never advertised");
  assert.ok(!js.includes("laneQuotaDisplay") && !js.includes("q.budget.toLocaleString()"),
    "no lane quota display / summed budget");
  assert.ok(!html.includes("quota-wrap hidden"), "hidden hero quota panel gone");
  // The one honest quota statement left: per-agent keys, one ledger.
  assert.equal((html.match(/do not multiply free quota/g) || []).length, 1);
  assert.ok(html.includes("one quota ledger"), "one-ledger honesty in Settings");
  assert.ok(html.indexOf('id="agentKeys"') > html.indexOf('id="settingsCard"'),
    "agent keys inside Settings");
});

test("batch2-7/8: handover DRAFT, push missing list, PR/prError rendering", () => {
  const stages = js.match(/const PROJECT_STAGES = \[[^\]]*\];/)[0];
  const handoverDraftLabel = extract("handoverDraftLabel", {}, stages);
  assert.equal(handoverDraftLabel({ stage: "build" }, 2, 7), "DRAFT · 2/7 done");
  assert.equal(handoverDraftLabel({ stage: "handover" }, 7, 7), null);
  assert.equal(handoverDraftLabel({ stage: "maintenance" }, 7, 7), null);

  const agentNames = { qa: "QA", security: "Security", video: "Video", deploy: "Deploy" };
  const pushMissingFor = extract("pushMissingFor", { agentName: (s) => agentNames[s] || s });
  const ms = [
    { factory: "qa", status: "done" }, { factory: "security", status: "queued" },
    { factory: "video", status: "verify" },
  ];
  assert.deepEqual(pushMissingFor(ms, false),
    ["spec approval", "Code not verified (no mission)", "Security not verified (queued)", "Video not verified (verify)", "Deploy not verified (no mission)", "deploy approval"]);
  const allDone = ["code", "qa", "security", "video", "deploy"].map((factory) => ({ factory, status: "done" }));
  assert.deepEqual(pushMissingFor(allDone, true, { specApproved: true, hasCodeBody: true }), []);
  assert.deepEqual(pushMissingFor(allDone, true, { specApproved: true, hasCodeBody: false }),
    ["code artifact body missing (summary-only — regenerate the real file)"]);
  for (const m of ["Push locked — missing:", "p.github.pr", "PR #", "p.github.prError"])
    assert.ok((js + html).includes(m), `marker ${m}`);
  // Clean front: GitHub test button was Settings clutter (API still
  // covered in batch2-8/9); push gating stays in Projects.
  assert.ok(!html.includes("githubTestBtn") && !html.includes("Test connection"),
    "no GitHub settings clutter");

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

test("batch2-8/9: /api/github/test (open, login/redacted error) + state slice 200/total + poll cadence", async () => {
  const pollDelayMs = extract("pollDelayMs");
  assert.equal(pollDelayMs({ missions: [{ status: "running" }] }), 2500);
  assert.equal(pollDelayMs({ missions: [{ status: "running", liveThinking: { live: true } }] }), 2000, "live thinking polls 2s (quota/mobile-data audit 2026-12-30)");
  assert.equal(pollDelayMs({ missions: [{ status: "verify" }] }), 15000);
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

  // Configured + good token -> login, token never in body; open access.
  let app = await boot({ BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1", GITHUB_TOKEN: "fake-test-token" },
    async (url) => { assert.match(String(url), /api\.github\.com\/user$/); return ghResp(200, { login: "awais-test", id: 1 }); });
  try {
    assert.equal((await fetch(app.base + "/api/github/test")).status, 401, "login required, token never in body");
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

test("batch2-10: dead code gone, voice language in Settings, one draft across navigation + char count", () => {
  assert.ok(!js.includes("factoryStrip") && !html.includes("factoryStrip"), "factoryStrip remnants removed");
  assert.ok(!html.includes('id="runNext"') && !js.includes('$("#runNext")'), "dead hidden Run button removed");
  assert.equal((html.match(/Separate keys are inactive/g) || []).length, 0, "old inactive-keys text gone");
  assert.equal((html.match(/Per-agent keys are for organization only/g) || []).length, 1,
    "organization-only note exactly once");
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
  const code = `let draftFactory = null; const DRAFT_KEY = "beastDraft"; const isLoggedOut = () => false;\n${extractFn("draftKey")}\n${extractFn("updateDraftCount")}\n${extractFn("saveDraft")}\n${extractFn("restoreDraft")}\n${extractFn("clearDraft")}\nreturn { saveDraft, restoreDraft, clearDraft };`;
  const draft = new Function("$", "localStorage", code)($, localStorage);
  draft.restoreDraft("code");
  el.value = "build the thing"; draft.saveDraft();
  assert.equal(count.textContent, "15 / 4,000 characters");
  draft.restoreDraft("qa");
  assert.equal(el.value, "build the thing", "draft follows the user across navigation");
  draft.restoreDraft("code");
  assert.equal(el.value, "build the thing", "draft restored on return");
  draft.clearDraft();
  assert.equal(storeMap.has("beastDraft"), false, "sent draft cleared");
});
