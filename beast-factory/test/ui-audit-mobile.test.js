// Hydrogen UI audit + overhaul (2026-12-26), owner-review merge #4:
// tabs/mobile nav instead of scroll wall, net-error != login, drafts,
// filters, copy/show-hide, voice lifecycle, double-tap guards.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApp } from "../src/server.js";
import { Store } from "../src/db.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

test("ui-audit: tabs, factory strip, net-error, filters, labels, no dead controls", () => {
  for (const m of ["netError", "netRetryBtn", "factoryStrip", "mobileNav",
    'data-tab="work"', 'data-tab="team"', 'data-tab="projects"', 'data-tab="skills"', 'data-tab="setup"',
    'data-panel="work"', 'data-panel="team"', 'data-panel="projects"', 'data-panel="skills"', 'data-panel="setup"',
    "boardFilter", "boardFilterClear", "skillSearchClear", "skillStateFilter",
    "projectOutWrap", "projectOutTitle", "projectOutSummary", "projectOutClose",
    "teamTimeline", "teamTimelineClose",
    'data-toggle-password="accessKey"', 'data-toggle-password="globalKeyInput"', 'data-toggle-password="waAgentKeyInput"',
    'for="ttsRate"', 'for="ttsPitch"', 'for="voiceLang"', 'for="boardFilter"'])
    assert.ok(html.includes(m), `html marker ${m}`);
  assert.match(html, /<textarea[^>]+id="missionObjective"/, "objective is a textarea");
  assert.ok(!html.includes("Per-factory key — inactive"), "dead per-factory key input removed");
  assert.ok(!/<button disabled>Inactive phase<\/button>/.test(html), "dead inactive button removed");
  assert.match(html, /Per-factory key phase inactive/, "inactive phase still honestly explained");
  // existing features intact
  for (const m of ["teamCard", "voiceCard", "projectsCard", "settingsCard", "whatsappPanel", "skillSearch", "logToggle"])
    assert.ok(html.includes(m), `kept marker ${m}`);
});

test("ui-audit: mobile css — bottom nav safe-area, toast above nav, touch, quota states", () => {
  for (const m of ["env(safe-area-inset-bottom)", "#mobileNav{position:fixed", ".toast{bottom:calc(84px",
    "font-variant-numeric:tabular-nums", ".meter.warn", ".meter.danger", ".factory-strip", ".tab-bar",
    "min-height:44px", "font-size:16px"])
    assert.ok(css.includes(m), `css marker ${m}`);
});

test("ui-audit: js behaviour — tabs, 401 vs net, drafts, guards, voice lifecycle", () => {
  for (const m of ["setActiveTab", "showNetError", "classifyApiError", "withBusy", "crDrafts",
    "data-copy-webhook", "navigator.clipboard.writeText", "data-team-node", "data-team-timeline",
    "keepLang", "voiceCommandBusy", "let settled = false", "renderVoiceSettings._langCtx",
    "teamNodeFilter", "projectOutClose"])
    assert.ok(js.includes(m), `js marker ${m}`);
  assert.ok(!js.includes("load().catch(showLogin)"), "network failure no longer dumps to login");
  // classifyApiError for real
  const fn = js.match(/function classifyApiError\(status\) \{[^}]*\}/)[0];
  const classify = new Function(`${fn}; return classifyApiError;`)();
  assert.equal(classify(401), "login");
  for (const st of [0, 403, 404, 500, 503, undefined]) assert.equal(classify(st), "net", String(st));
  // runVoiceCommand error handling kept
  assert.match(js, /Voice command failed/);
});

test("ui-audit: boot smoke — HTML markers served, state still auth-gated", async () => {
  const { server } = createApp({ store: new Store(null), env: { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" } });
  await new Promise((res) => server.listen(0, res));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await (await fetch(base + "/")).text();
    for (const m of ["mobileNav", "factoryStrip", "netError", "boardFilter", "teamCard"])
      assert.ok(page.includes(m), `served marker ${m}`);
    const appJs = await (await fetch(base + "/app.js")).text();
    assert.ok(appJs.includes("setActiveTab") && appJs.includes("showNetError"));
    const cssRes = await fetch(base + "/styles.css");
    assert.equal(cssRes.status, 200);
    assert.ok((await cssRes.text()).includes("safe-area-inset-bottom"));
    assert.equal((await fetch(base + "/api/state")).status, 401, "auth gate intact");
    const health = await (await fetch(base + "/healthz", { headers: { "x-access-key": "k" } })).json();
    assert.equal(health.ok, true); assert.equal(health.factories, 10);
  } finally { server.close(); }
});
