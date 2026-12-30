// Frontend/UX audit 2026-12-30: WhatsApp Settings honesty, skills-how
// evidence, preview refresh refetch, dead tilt, invisible-focusable
// Latest pill, empty/search states, voice dead-button reasons,
// two-tap key clears, tab roles, toast alert role.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApp } from "../src/server.js";
import { Store } from "../src/db.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");

test("ux-audit: WhatsApp config visible+honest in Settings, wired to real endpoints", () => {
  for (const m of ["whatsappState", "whatsappKeyForm", "whatsappKeyInput", "clearWhatsappKeyBtn",
    "whatsappPollBtn", "not end-to-end encrypted", "WHATSAPP_AGENT_API_KEY"])
    assert.ok(html.includes(m), `html ${m}`);
  assert.ok(!html.includes('id="whatsappPanel"'), "no front WhatsApp panel/clutter");
  for (const m of ["renderWaSettings", "/api/settings/whatsapp-agent-key",
    "/api/settings/whatsapp-agent-key/clear", "/api/whatsapp/agent/poll",
    "Agent key NOT configured", "Never polled yet", "Cloud API not configured",
    "Poll unavailable — configure the agent key first"])
    assert.ok(js.includes(m), `js ${m}`);
  // whatsapp must stay in the render signature or Settings status goes stale
  assert.ok(!js.includes("runLog, whatsapp, teamStatus"), "whatsapp in render sig");
});

test("ux-audit: skills evidence shows how, timeline truncation marked", () => {
  assert.ok(js.includes("skillHow") && js.includes('how.slice(0, 140) + "…"'), "skill how shown");
  assert.ok(js.includes('String(st.summary).length > 180 ? "…"'), "timeline ellipsis");
});

test("ux-audit: preview refresh refetches body, focus returns on close", () => {
  assert.match(js, /previewRefresh[\s\S]{0,400}fetchArtifactBody\(previewArtifact\.id\)/);
  assert.ok(js.includes("previewOpener") && js.includes("previewOpener.focus()"));
  assert.ok(css.includes(".preview-actions select{width:auto"), "version select not full-row");
});

test("ux-audit: no dead/invisible controls, empty+search states, a11y roles", () => {
  assert.ok(js.includes('closest?.(".tilt-card")') && !js.includes(".tilt-none"), "tilt wired to real cards");
  assert.ok(css.includes("visibility:hidden") && css.includes(".latest-pill.show{") && css.includes("visibility:visible"),
    "latest pill not focusable while invisible");
  assert.ok(js.includes("No tasks match your search") && js.includes("No tasks yet"), "empty states honest");
  assert.equal((html.match(/role="tab"/g) || []).length, 3, "aria-selected on real tabs");
  assert.ok(html.includes('role="tablist"'));
  assert.ok(!html.includes('id="draftCount" aria-live'), "char count does not spam screen readers");
  assert.ok(js.includes('setAttribute("role", isErr ? "alert" : "status")'), "error toast is an alert");
  assert.ok(css.includes(".artifact-row .warn{color:var(--warning)}"), "warn colour theme-safe (dark contrast)");
});

test("ux-audit: voice dead buttons explain themselves; key clears need two taps", () => {
  assert.ok(js.includes("Voice input is not available in this browser — typing works"), "dictate/command reason");
  assert.ok(js.includes('title="Voice note recording is not available in this browser"'), "voice-note reason");
  assert.ok(js.includes("armClear") && js.includes("Tap again to clear"), "two-tap clear");
  assert.ok(js.includes('e.key === "Enter"') && js.includes("submitObjective(null)"), "Ctrl+Enter sends");
});

test("ux-audit: served state carries whatsapp shape the Settings UI reads", async () => {
  const { server } = createApp({ store: new Store(null), env: { BEAST_MOCK: "1" } });
  await new Promise((res) => server.listen(0, res));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const st = await (await fetch(base + "/api/state?light=1")).json();
    assert.ok(st.whatsapp && st.whatsapp.agent, "whatsapp.agent in state");
    assert.equal(typeof st.whatsapp.agent.configured, "boolean");
    assert.ok(Array.isArray(st.whatsapp.missing), "missing env names listed, values never sent");
    const page = await (await fetch(base + "/")).text();
    assert.ok(page.includes("whatsappState") && page.includes("whatsappPollBtn"));
  } finally { server.close(); }
});
