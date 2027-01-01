// Stranger-fix round (2026-12-28): navigation context, counts single
// source, draft across navigation, complete starter briefs, Ask
// specialist rename, English UI + plain lane labels, Ready badge,
// model picker note once, distinct stepper labels. No access key.
import test from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import fs from "node:fs";
const html = fs.readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const js = readAppJs();
const config = fs.readFileSync(new URL("../src/config.js", import.meta.url), "utf8");
const wa = fs.readFileSync(new URL("../modules/whatsapp/panel.js", import.meta.url), "utf8");

function extractFn(name) {
  const start = js.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} exists`);
  let depth = 0, i = js.indexOf("{", start);
  for (let j = i; j < js.length; j++) {
    if (js[j] === "{") depth++;
    else if (js[j] === "}" && --depth === 0) return js.slice(start, j + 1);
  }
  throw new Error(`unbalanced ${name}`);
}

test("stranger 1: section change updates hero; legacy specialist link lands on Studio", () => {
  for (const m of ["SECTION_CONTEXT", "applySectionContext", 'id="heroTagline"'])
    assert.ok((js + html).includes(m), m);
  for (const h of ["What should Awais Codex do?", "Client projects", "Settings"])
    assert.ok(js.includes(`heading: "${h}"`), h);
  for (const gone of ["Ask specialist", "Skills"])
    assert.ok(!js.includes(`heading: "${gone}"`), `no ${gone} section`);
  assert.ok(js.includes('chips.classList.toggle("hidden", !ctx.chips)'), "chips follow section");
  // goFactory + hashchange both force the Studio panel
  assert.ok(/function goFactory\(slug\) \{\s*\n\s*setActiveTab\("work"\)/.test(js), "goFactory opens work panel");
  assert.ok(js.includes('canonicalizeHash(slug);\n  setActiveTab("work");'), "hashchange opens work panel");
});

test("stranger 2: status line and board counts share one source", () => {
  assert.ok(js.includes("function boardMissions(status)"));
  assert.ok(js.includes("function boardCounts()"));
  assert.ok(js.includes("const all = boardMissions(s);"), "board columns use boardMissions");
  assert.ok(js.includes("const c = boardCounts();"), "status line uses boardCounts");
  // Behaviour: verify count equals Verify column, done consistent, filter
  // applies to both. Clean front has ONE result stream: missions from
  // every lead owner (planner sets factory=lead) must appear — a board
  // filtered to main-office hides code/research/etc. results.
  const missions = [
    { factory: "code", status: "verify", title: "a", objective: "" },
    { factory: "code", status: "verify", title: "b", objective: "" },
    { factory: "qa", status: "verify", title: "c", objective: "" },
    { factory: "code", status: "done", title: "d", objective: "" },
    { factory: "code", status: "blocked", title: "e", objective: "" },
    { factory: "code", status: "running", title: "f", objective: "" },
  ];
  const code = `let state = { missions: ${JSON.stringify(missions)} }; let current = "main-office";
    const $ = () => ({ value: "" });
    ${extractFn("boardMissions")}\n${extractFn("boardCounts")}
    return boardCounts();`;
  const c = new Function(code)();
  // qa verify mission counts too: one stream, no specialist filter.
  assert.deepEqual(c, { queued: 1, running: 1, approval: 0, verify: 3, done: 1, blocked: 1 });
});

test("stranger 3: composer draft persists across navigation", () => {
  assert.ok(js.includes('const DRAFT_KEY = "beastDraft"'));
  assert.ok(/function setActiveTab\(tab\) \{\s*\n\s*if \(draftRestored\) saveDraft\(\)/.test(js), "save before switch, but never before first restore (boot would delete stored draft)");
  assert.ok(js.includes('if (activeTab === "work") { restoreDraft(current); draftRestored = true; }'), "restore on return");
  const el = { value: "", maxLength: 4000 }, count = { textContent: "" };
  const storeMap = new Map();
  const localStorage = { getItem: (k) => storeMap.get(k) ?? null,
    setItem: (k, v) => storeMap.set(k, v), removeItem: (k) => storeMap.delete(k) };
  const $ = (s) => (s === "#missionObjective" ? el : count);
  const code = `let draftFactory = null; const DRAFT_KEY = "beastDraft"; const isLoggedOut = () => false;
    ${extractFn("draftKey")}\n${extractFn("updateDraftCount")}\n${extractFn("saveDraft")}
    ${extractFn("restoreDraft")}\n${extractFn("clearDraft")}
    return { saveDraft, restoreDraft, clearDraft };`;
  const d = new Function("$", "localStorage", code)($, localStorage);
  d.restoreDraft("main-office");
  el.value = "half-written brief"; d.saveDraft();
  el.value = ""; d.restoreDraft("architect"); // navigate away and back in
  assert.equal(el.value, "half-written brief");
  d.clearDraft();
  assert.equal(storeMap.has("beastDraft"), false);
});

test("stranger 4: starter chips are complete briefs, fill not send", () => {
  const starters = [...html.matchAll(/data-starter="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(starters.length, 3);
  for (const s of starters) assert.ok(s.length > 120, `complete brief: ${s.slice(0, 40)}`);
  assert.match(starters[0], /Audience:.*Goal:.*Sections:/s);
  assert.match(starters[1], /Compare 5 options.*sources.*recommendation/s);
  assert.match(starters[2], /severity.*exact fix/s);
  assert.ok(js.includes("el.value = b.dataset.starter; saveDraft();"), "fill + save, never auto-send");
});

test("stranger 5: no Help/Ask-specialist section on clean front", () => {
  // Superseded 2026-12-28: Ask specialist section removed entirely;
  // the composer is the only way in, backend routes the task.
  assert.ok(!html.includes("<span>Ask specialist</span>"));
  assert.ok(!html.includes("<h2>Ask specialist</h2>"));
  assert.ok(!js.includes('{ label: "Ask specialist"'));
  assert.ok(!html.includes("<span>Help</span>") && !html.includes("Ask for help"));
  assert.ok(js.includes('{ label: "Studio — give a task"'), "palette leads to the composer");
});

test("stranger 6: English UI, plain lane labels, no internal ids", () => {
  const romanUrdu = ["kya chahiye", "nahi ho rahi", "dobara try karo", "sirf is specialist",
    "Abhi koi", "khaali hai", "kabhi nahi", "card par wajah", "Panel load nahi",
    "pehla route", "encrypted nahi", "status batao", "Listening… bolo"];
  for (const phrase of romanUrdu)
    assert.ok(!(html + js).includes(phrase), `Roman Urdu gone: ${phrase}`);
  assert.ok(config.includes('label: "Deep"') && config.includes('label: "Fast"'));
  assert.ok(!config.includes('label: "Brain"') && !config.includes('label: "Workhorse"'));
  // Clean front shows no lanes at all (no picker/log/quota clutter);
  // plain Deep/Fast labels remain the backend lane names in config.
  assert.ok(!js.includes('workhorse: "Fast"') && !js.includes("laneQuotaDisplay"), "no lane UI on clean front");
  assert.ok(!js.includes("${esc(x.lane)} lane"), "raw lane id not shown");
  assert.ok(!js.includes("(${esc(x.qualifiedId)})"), "internal service id hidden");
  assert.ok(!js.includes("triage-brief") && !js.includes("collect-reports"), "internal tags hidden");
  // WhatsApp settings panel is gone from the clean front; backend setup
  // steps (API/state) are English too.
  assert.ok(!html.includes("whatsappPanel"), "no WhatsApp settings clutter");
  assert.ok(wa.includes("Create an app on Meta for Developers"));
  assert.ok(!wa.includes("Meta for Developers par app banao"));
});

test("stranger 7: badge says Ready, not Key configured", () => {
  assert.ok(!js.includes("Key configured") && !html.includes("Key configured"));
  assert.ok(js.includes('state.settings.keyConfigured ? "Ready" : "Setup needed"'));
  assert.ok(html.includes('id="keyBadge" class="badge">Connecting…</span>'));
});

test("stranger 8: no quota/picker clutter, one-ledger note once, Helium/Hydrogen kept", () => {
  assert.ok(!js.includes("free quota unconfirmed"), "no picker rows at all");
  assert.equal((html.match(/free quota for some models is not confirmed/g) || []).length, 0,
    "no model picker, no picker quota note");
  assert.equal((html.match(/do not multiply free quota/g) || []).length, 1,
    "one honest one-ledger note on the Settings keys page");
  assert.ok(!html.includes('id="quotaBox"'), "no quota panel clutter");
  const models = fs.readFileSync(new URL("../modules/models/backend.js", import.meta.url), "utf8");
  assert.ok(models.includes("Gemini Helium") && models.includes("Gemini 4 Hydrogen"),
    "owner model names unchanged");
});

test("stranger 9: stepper labels distinct and clear", () => {
  for (const label of ["Intake", "Spec", "Approve spec", "Build", "QA check",
    "Approve deploy", "Handover", "Maintenance"])
    assert.ok(js.includes(`"${label}"`), label);
  assert.ok(!js.includes('st.replace("-approval", " ✓")'), "no duplicate spec/spec ✓");
});

test("stranger: login screen present (Step 1, 2026-12-30)", () => {
  assert.ok(html.includes('id="loginForm"') && html.includes('id="accessKey"'));
  assert.ok(js.includes("showLogin") && !js.includes('localStorage.setItem("beastAccessKey"'), "key never stored");
});
