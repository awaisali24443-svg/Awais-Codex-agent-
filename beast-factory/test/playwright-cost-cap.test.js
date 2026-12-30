import test from "node:test";
import assert from "node:assert/strict";
import { playwrightGate, loadPlaywright, BROWSER_VIEWPORTS } from "../modules/orchestration/browser-gate.js";
import { taskCostCapUsd, costLedgerForTask, DEFAULT_TASK_COST_CAP_USD } from "../modules/reliability/backend.js";
import { budgetCheck } from "../modules/orchestration/gaps.js";

const page = (body) => [{ name: "index.html", content: `<!doctype html><html lang="en"><head><title>T</title></head><body>${body}</body></html>` }];
// Fake Playwright driver: proves gate logic (viewports, console, CTA,
// screenshot, overflow) without Chromium in the unit suite. Real
// Chromium runs via scripts/browser-gate.mjs in CI/local.
function fakeDriver({ errors = [], metrics = { sw: 390, iw: 390, text: 100, small: 0 } } = {}) {
  const seen = [];
  return { seen, lib: { chromium: { launch: async () => ({
    newPage: async ({ viewport }) => { seen.push(viewport.width); const handlers = {};
      return { on: (t, fn) => { handlers[t] = fn; },
        setContent: async () => { for (const e of errors) handlers.pageerror?.(new Error(e)); },
        waitForTimeout: async () => {},
        evaluate: async () => ({ ...metrics, iw: viewport.width, sw: metrics.sw === 390 ? viewport.width : metrics.sw }),
        locator: () => ({ first: () => ({ count: async () => 1, innerText: async () => "Order", click: async () => {} }) }),
        screenshot: async () => Buffer.from("png-bytes"),
        close: async () => {} }; },
    close: async () => {} }) } } };
}

test("playwright gate: honest unavailable, never fake pass", async () => {
  const r = await playwrightGate(page("<h1>Hi there friend</h1>"), { loadDriver: async () => null });
  assert.equal(r.available, false); assert.equal(r.browserRun, false); assert.equal(r.ok, null);
  assert.match(r.note, /NOT run/);
});
test("playwright gate: BEAST_BROWSER_GATE=off keeps unit suite deterministic in CI", async () => {
  // CI browser-gate job installs Playwright before npm test; without this
  // switch orchestration tests launch real Chromium and go flaky/red.
  assert.equal(await loadPlaywright({ BEAST_BROWSER_GATE: "off" }), null);
  assert.equal(await loadPlaywright({ BEAST_BROWSER_GATE: "OFF" }), null);
});
test("playwright gate: mobile+desktop, CTA, screenshot, clean page passes", async () => {
  const f = fakeDriver();
  const r = await playwrightGate(page("<h1>Shop</h1><button>Order</button>"), { loadDriver: async () => f.lib });
  assert.equal(r.ok, true); assert.equal(r.browserRun, true);
  assert.deepEqual(f.seen, BROWSER_VIEWPORTS.map((v) => v.width));
  assert.equal(r.screenshots.length, 2); assert.ok(r.screenshots[0].dataUrl.startsWith("data:image/png;base64,"));
});
test("playwright gate: broken page (console error + overflow) blocks", async () => {
  const f = fakeDriver({ errors: ["boom is not defined"], metrics: { sw: 1400, iw: 390, text: 100, small: 2 } });
  const r = await playwrightGate(page("<h1>Bad</h1>"), { loadDriver: async () => f.lib });
  assert.equal(r.ok, false);
  assert.ok(r.findings.some((x) => x.check === "browser:console-error" && x.severity === "blocker"));
  assert.ok(r.findings.some((x) => x.check === "browser:h-overflow"));
});
test("cost cap: every task capped by default, env overrides, typo cannot disable", () => {
  assert.equal(taskCostCapUsd({}), DEFAULT_TASK_COST_CAP_USD);
  assert.equal(taskCostCapUsd({ WAIS_TASK_COST_CAP_USD: "0.5" }), 0.5);
  assert.equal(taskCostCapUsd({ WAIS_TASK_COST_CAP_USD: "0" }), DEFAULT_TASK_COST_CAP_USD);
  assert.equal(taskCostCapUsd({ WAIS_TASK_COST_CAP_USD: "abc" }), DEFAULT_TASK_COST_CAP_USD);
});
test("cost cap: root+children ledger summed once, budgetCheck trips", () => {
  const store = { data: {}, all: (c, fn) => (store.data[c] || []).filter(fn || (() => true)) };
  store.data.missions = [{ id: "root" }, { id: "c1", rootMissionId: "root" }, { id: "other" }];
  store.data.quotaLedger = [
    { id: "1", missionId: "root", status: "spent", estTokens: 1000, estCostUsd: 0.03, idempotencyKey: "k1" },
    { id: "2", missionId: "c1", status: "spent", estTokens: 1000, estCostUsd: 0.03, idempotencyKey: "k2" },
    { id: "3", missionId: "c1", status: "spent", estTokens: 1000, estCostUsd: 0.03, idempotencyKey: "k2" },
    { id: "4", missionId: "other", status: "spent", estTokens: 1000, estCostUsd: 9, idempotencyKey: "k4" }];
  const led = costLedgerForTask(store, { id: "c1", rootMissionId: "root" });
  assert.equal(led.estCostUsd, 0.06); assert.equal(led.requests, 2);
  const b = budgetCheck({ budget: { maxCostUsd: 0.05 }, costUsd: led.estCostUsd, modelCalls: 1 });
  assert.equal(b.ok, false); assert.equal(b.reason, "task_cost_cap");
});
