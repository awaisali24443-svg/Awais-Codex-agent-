// Hydrogen UI audit + overhaul (2026-12-26), owner-review merge #4:
// tabs/mobile nav instead of scroll wall, net-error != login, drafts,
// filters, copy/show-hide, voice lifecycle, double-tap guards.
import test from "node:test";
import { APP_JS_MODULES, readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApp } from "../src/server.js";
import { Store } from "../src/db.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = readAppJs();
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

test("ui-audit: simple main UI, menu tabs, net-error, filters, labels, no dead controls", () => {
  // Clean front: Studio/Projects/Settings tabs+panels only.
  for (const m of ["netError", "netRetryBtn", "mobileNav",
    'data-tab="work"', 'data-tab="projects"', 'data-tab="setup"',
    'data-panel="work"', 'data-panel="projects"', 'data-panel="setup"',
    "boardFilter", "boardFilterClear",
    "projectOutWrap", "projectOutTitle", "projectOutSummary", "projectOutClose",
    'data-toggle-password="globalKeyInput"', 'data-toggle-password="globalKeyInput"',
    'for="voiceLang"', 'for="boardFilter"'])
    assert.ok(html.includes(m), `html marker ${m}`);
  assert.match(html, /<textarea[^>]+id="missionObjective"/, "objective is a textarea");
  assert.ok(!html.includes("Per-factory key — inactive"), "dead per-factory key input removed");
  assert.ok(!/<button disabled>Inactive phase<\/button>/.test(html), "dead inactive button removed");
  // Per-agent keys are live for organization only, one quota ledger.
  assert.match(html, /Per-agent keys are for organization only/, "organization-only honestly explained");
  assert.ok(!html.includes("Separate keys are inactive"), "old inactive-keys text gone");
  // Kept surfaces intact; clutter surfaces gone.
  for (const m of ["projectsCard", "settingsCard", "agentKeys", "globalKeyForm", "previewModal", "voiceLang"])
    assert.ok(html.includes(m), `kept marker ${m}`);
  for (const gone of ["teamCard", "voiceCard", "whatsappPanel", "skillSearch", "logToggle",
    'data-tab="team"', 'data-tab="skills"', 'data-panel="team"', 'data-panel="skills"'])
    assert.ok(!html.includes(gone), `clean front removed ${gone}`);
});

test("ui-audit: mobile css — bottom nav safe-area, toast above nav, touch targets", () => {
  for (const m of ["env(safe-area-inset-bottom)", "#mobileNav{position:fixed", ".toast{bottom:calc(84px",
    "font-variant-numeric:tabular-nums", ".agent-key-row", ".preview-modal", ".evidence-line",
    "min-height:44px", "font-size:16px"])
    assert.ok(css.includes(m), `css marker ${m}`);
  for (const gone of [".meter.warn", ".meter.danger", ".factory-strip"])
    assert.ok(!css.includes(gone), `clean front removed ${gone}`);
});

test("ui-audit: js behaviour — tabs, error classes, drafts, guards, voice lifecycle", () => {
  for (const m of ["setActiveTab", "showNetError", "classifyApiError", "withBusy", "crDrafts",
    "voiceCommandBusy", "let settled = false", "projectOutClose",
    "renderAgentKeys", "openPreview", "missionEvidenceLine"])
    assert.ok(js.includes(m), `js marker ${m}`);
  for (const gone of ["data-copy-webhook", "data-team-node", "data-team-timeline", "teamNodeFilter"])
    assert.ok(!js.includes(gone), `clean front removed ${gone}`);
  assert.ok(js.includes("showLogin") && html.includes('id="loginForm"'), "login screen present (Step 1)");
  // classifyApiError for real
  const fn = js.match(/function classifyApiError\(status\) \{[^}]*\}/)[0];
  const classify = new Function(`${fn}; return classifyApiError;`)();
  assert.equal(classify(429), "rate"); assert.equal(classify(401), "auth");
  for (const st of [0, 403, 404, 500, 503, undefined]) assert.equal(classify(st), "net", String(st));
  // runVoiceCommand error handling kept
  assert.match(js, /That voice command did not run/);
});

test("ui-audit: boot smoke — HTML markers served, login required", async () => {
  const { server } = createApp({ store: new Store(null), env: { BEAST_ACCESS_KEY: "k", BEAST_MOCK: "1" } });
  await new Promise((res) => server.listen(0, res));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await (await fetch(base + "/")).text();
    for (const m of ["mobileNav", "netError", "boardFilter", "agentKeys", "previewModal"])
      assert.ok(page.includes(m), `served marker ${m}`);
    const appJs = (await Promise.all(APP_JS_MODULES.map(async (n) => (await fetch(base + "/app-js/" + n)).text()))).join("\n"); // frontend modules (was /app.js)
    assert.ok(appJs.includes("setActiveTab") && appJs.includes("showNetError"));
    const cssRes = await fetch(base + "/styles.css");
    assert.equal(cssRes.status, 200);
    assert.ok((await cssRes.text()).includes("safe-area-inset-bottom"));
    assert.equal((await fetch(base + "/api/state")).status, 401, "login required, no key refused");
    const health = await (await fetch(base + "/healthz", { headers: { "x-access-key": "k" } })).json();
    assert.deepEqual(health, { ok: true, service: "beast-factory", skillRegistryLoaded: 25 });
  } finally { server.close(); }
});
