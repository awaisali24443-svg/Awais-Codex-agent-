// Cycle UI/speed audit 2026-12-30 (2): active-panel render, load
// coalescing, filter debounce, card content-visibility, light-poll trim.
import test from "node:test"; import assert from "node:assert";
import { readFileSync } from "node:fs";
import { createApp } from "../src/server.js";
const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

test("light poll drops per-mission effectiveModel, full state keeps it", async () => {
  const { server } = createApp({ env: { BEAST_MOCK: "1", BEAST_DATA: "/tmp/wais-cycle-panel-test.json" } });
  await new Promise((r) => server.listen(0, r));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const H = { "content-type": "application/json" };
    const created = await fetch(base + "/api/missions", { method: "POST", headers: H,
      body: JSON.stringify({ factory: "code", title: "Speed probe", objective: "Probe the light poll payload shape" }) });
    assert.ok(created.ok, `mission create ${created.status}`);
    const light = await (await fetch(base + "/api/state?light=1")).json();
    assert.ok(light.missions.length >= 1);
    for (const m of light.missions) assert.equal(m.effectiveModel, undefined, "light poll must not ship effectiveModel");
    const full = await (await fetch(base + "/api/state")).json();
    assert.ok(full.missions[0].effectiveModel?.modelId, "full state keeps effectiveModel (compat)");
  } finally { server.close(); }
});

test("UI: only active panel renders, tab switch paints it", () => {
  assert.match(app, /if \(activeTab === "work"\) \{/);
  assert.match(app, /if \(activeTab === "setup"\) \{/);
  assert.match(app, /if \(activeTab === "projects"\) renderProjects\(\)/);
  // setActiveTab must render, else a hidden panel stays stale/empty
  const setTab = app.slice(app.indexOf("function setActiveTab"), app.indexOf("const closeDrawer"));
  assert.match(setTab, /if \(state\) render\(\)/);
});

test("UI: load coalescing + filter debounce + card content-visibility", () => {
  assert.match(app, /let loadInFlight = null, loadQueued = null/);
  assert.match(app, /async function loadOnce\(\)/);
  assert.match(app, /boardFilterTimer = setTimeout/);
  assert.match(css, /\.mission\{[^}]*content-visibility:auto/);
});
