// Fix-agent E (live frontend) regressions h1-h5 for public/app-js/*.js.
// Browser code is tested WITHOUT a browser by extracting the real
// functions from the app-js modules and running them against minimal DOM/API stubs
// (same approach as stranger-fixes/ui-batch2 draft tests). These are
// real behavior tests of the shipped function bodies, not copies.
// Only the click-handler wiring that claims a preview generation
// before fetching a body is source-asserted (handlers live inside
// render()/modal wiring that needs a full DOM); the generation-token
// behavior itself is behavior-tested via openPreview/closePreview.
import test from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";

const js = readAppJs();

// Extract one top-level function declaration by name, scanning braces
// while skipping strings, template literals (incl. ${} nesting) and
// comments. Extracted functions must not contain regex literals.
function extractFn(name) {
  const start = js.search(new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`));
  assert.ok(start >= 0, `function ${name} found`);
  // Skip the parameter list (may contain destructuring braces).
  let i = js.indexOf("(", start), parens = 0;
  for (; i < js.length; i++) {
    if (js[i] === "(") parens++;
    else if (js[i] === ")" && --parens === 0) { i++; break; }
  }
  i = js.indexOf("{", i);
  assert.ok(i > start, `${name} body found`);
  let depth = 0, mode = "code";
  const tplStack = []; // brace depth at which } returns to template mode
  for (; i < js.length; i++) {
    const c = js[i], n = js[i + 1];
    if (mode === "line") { if (c === "\n") mode = "code"; continue; }
    if (mode === "block") { if (c === "*" && n === "/") { mode = "code"; i++; } continue; }
    if (mode === "sq" || mode === "dq") {
      if (c === "\\") i++;
      else if (c === (mode === "sq" ? "'" : '"')) mode = "code";
      continue;
    }
    if (mode === "tpl") {
      if (c === "\\") i++;
      else if (c === "`") mode = "code";
      else if (c === "$" && n === "{") { depth++; tplStack.push(depth); mode = "code"; i++; }
      continue;
    }
    if (c === "/" && n === "/") { mode = "line"; i++; continue; }
    if (c === "/" && n === "*") { mode = "block"; i++; continue; }
    if (c === "'") { mode = "sq"; continue; }
    if (c === '"') { mode = "dq"; continue; }
    if (c === "`") { mode = "tpl"; continue; }
    if (c === "{") { depth++; continue; }
    if (c === "}") {
      if (tplStack.length && depth === tplStack[tplStack.length - 1]) {
        tplStack.pop(); depth--; mode = "tpl"; continue;
      }
      if (--depth === 0) return js.slice(start, i + 1);
    }
  }
  throw new Error(`unbalanced ${name}`);
}
const lineStarting = (prefix) => {
  const line = js.split("\n").find((l) => l.startsWith(prefix));
  assert.ok(line, `line starting ${prefix}`);
  return line;
};
// esc is a single-line declaration in app-js/state.js; safeUrl is a
// multi-line const arrow there, so slice the whole declaration through
// its terminating "};".
const safeUrlStart = js.indexOf("const safeUrl =");
assert.ok(safeUrlStart >= 0, "const safeUrl = found");
const safeUrlEnd = js.indexOf("\n};", safeUrlStart);
assert.ok(safeUrlEnd > safeUrlStart, "safeUrl declaration terminates");
const escSafe = lineStarting("function esc(") + "\n" + js.slice(safeUrlStart, safeUrlEnd + 3);

// ---- h1: dictation must not duplicate final transcript -------------------
function makeListener() {
  let rec = null;
  class FakeSR { constructor() { rec = this; } start() {} stop() {} }
  const texts = [], states = [];
  const listenOnce = new Function("canListen", "SR", "voiceSupportText",
    `${extractFn("listenOnce")}\nreturn listenOnce;`)(true, FakeSR, () => "unsupported");
  listenOnce({ lang: "en-US",
    onText: (t, isFinal) => texts.push([t, isFinal]),
    onState: (m) => states.push(m) });
  return { get rec() { return rec; }, texts, states };
}
const sres = (transcript, isFinal) => ({ isFinal, 0: { transcript } });

test("h1 dictation: cumulative SpeechRecognition finals are not re-added", () => {
  const h = makeListener();
  // Real browsers re-list every earlier final in each new event.
  h.rec.onresult({ resultIndex: 0, results: [sres("hello ", true)] });
  h.rec.onresult({ resultIndex: 1, results: [sres("hello ", true), sres("wor", false)] });
  h.rec.onresult({ resultIndex: 1, results: [sres("hello ", true), sres("world", true)] });
  h.rec.onresult({ resultIndex: 2,
    results: [sres("hello ", true), sres("world", true), sres(" again", true)] });
  assert.deepEqual(h.texts, [
    ["hello", true], ["hello wor", true],
    ["hello world", true], ["hello world again", true],
  ], "each final appears exactly once");
  h.rec.onend();
  assert.match(h.states.at(-1), /Heard: “hello world again”/);
});

test("h1 dictation: interim replaced by final in the same slot, interim-only is not final", () => {
  const h = makeListener();
  h.rec.onresult({ resultIndex: 0, results: [sres("hel", false)] });
  h.rec.onresult({ resultIndex: 0, results: [sres("hello", true)] });
  assert.deepEqual(h.texts, [["hel", false], ["hello", true]]);
});

// ---- h4: liveUrl/stableUrl scheme validation ------------------------------
test("h4 safeUrl: https (plus loopback http / root-relative), everything else becomes #", () => {
  const { safeUrl } = new Function(`${escSafe}\nreturn { safeUrl };`)();
  assert.equal(safeUrl("https://example.com/x?a=1&b=2"), "https://example.com/x?a=1&amp;b=2");
  for (const bad of ["javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<b>x</b>",
    "http://example.com/", "//evil.example/", " https://example.com/", "", null, undefined])
    assert.equal(safeUrl(bad), "#", `blocked: ${String(bad)}`);
  assert.ok(!safeUrl('https://e.com/" onclick="x').includes('" onclick'),
    "quote breakout escaped");
  // Intended allowances in the current safeUrl: local liveUrl and
  // same-origin preview paths stay usable.
  assert.equal(safeUrl("http://localhost:3000/preview/1"), "http://localhost:3000/preview/1");
  assert.equal(safeUrl("/preview/art1"), "/preview/art1");
  for (const bad of ["http://localhost.evil.example/", "\\evil.example", "/\\evil.example"])
    assert.equal(safeUrl(bad), "#", `blocked: ${bad}`);
  // Source: no deploy/live href bypasses safeUrl any more.
  for (const raw of ['href="${esc(live.liveUrl)}"', 'href="${esc(live.stableUrl)}"',
    'href="${esc(d.liveUrl)}"', 'href="${esc(d.stableUrl)}"'])
    assert.ok(!js.includes(raw), `raw href gone: ${raw}`);
  for (const ok of ["safeUrl(live.liveUrl)", "safeUrl(live.stableUrl)",
    "safeUrl(d.liveUrl)", "safeUrl(d.stableUrl)"])
    assert.ok(js.includes(ok), `validated href: ${ok}`);
});

async function deployBoxHtml(deployment, duringFetch) {
  const els = {}, toasts = [];
  const mk = () => ({ innerHTML: "", onclick: null,
    classList: { add() {}, remove() {} } });
  const $ = (s) => els[s] ??= mk();
  const harness = new Function(
    "$", "act", "api", "actionKey", "clearActionKey", "toast",
    // deployWithApproval now re-checks previewArtifact (the artifact
    // open in the modal) before publishing; seed it as the real
    // openPreview would have.
    `${escSafe}\nlet previewGen = 0;\nlet previewArtifact = { id: "art1", name: "art1" };\n${extractFn("deployWithApproval")}\n`
    + "return { deployWithApproval, bumpGen: () => ++previewGen };")(
    $, async (fn) => fn(),
    async () => { duringFetch?.(harness); return { deployment }; },
    (scope) => `${scope}:key`, () => {}, (m) => toasts.push(m));
  await harness.deployWithApproval("art1");
  await els["#deployApprove"].onclick();
  return { html: els["#previewDeployBox"].innerHTML, toasts };
}

test("h4 deploy result: javascript:/http live URLs render as inert # links", async () => {
  const { html } = await deployBoxHtml({ version: 2,
    liveUrl: "javascript:alert(1)", stableUrl: "http://example.com/" });
  assert.ok(html.includes('href="#"'), "unsafe schemes neutralised");
  assert.ok(!html.includes('href="javascript:'), "no javascript: href");
  assert.ok(!html.includes('href="http:'), "no http: href");
  const good = await deployBoxHtml({ version: 2,
    liveUrl: "https://awais.github.io/wais-app/v/2/",
    stableUrl: "https://awais.github.io/wais-app/" });
  assert.ok(good.html.includes('href="https://awais.github.io/wais-app/v/2/"'), "https live link kept");
  assert.ok(good.html.includes('href="https://awais.github.io/wais-app/"'), "https stable link kept");
});

test("h5 deploy: result resolving after preview switch does not overwrite the deploy box, toast still reports", async () => {
  const { html, toasts } = await deployBoxHtml(
    { version: 2, liveUrl: "https://a.example/v/2/" },
    (harness) => harness.bumpGen()); // user closed/switched during deploy fetch
  assert.ok(!html.includes("a.example"), "stale deploy result not written into current preview");
  assert.ok(toasts.some((m) => /Deployed/.test(m)), "real deploy outcome still reported");
});

// ---- h5: preview modal race (generation token) ----------------------------
function makePreview() {
  const els = {};
  const mk = () => {
    const classes = new Set(["hidden"]);
    return { textContent: "", innerHTML: "", disabled: false, title: "",
      isConnected: true, srcdoc: undefined, focused: false,
      classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c) },
      removeAttribute(k) { this[k] = undefined; },
      focus() { this.focused = true; } };
  };
  // #deployApprove must read as absent until a deploy prompt is really
  // rendered: openPreview checks it to avoid clobbering that prompt, and
  // an auto-created stub would suppress the live-link deploy box.
  const $ = (s) => s === "#deployApprove" ? (els[s] ?? null) : (els[s] ??= mk());
  const pending = new Map();
  const api = (url) => new Promise((resolve, reject) =>
    pending.set(decodeURIComponent(url.split("/").pop()), { resolve, reject }));
  const document = { activeElement: { isConnected: true, focus() {} },
    body: { style: {} } };
  const decl = (re) => { const m = js.match(re); assert.ok(m, String(re)); return m[0]; };
  const code = [escSafe,
    decl(/let previewArtifact[^\n]*/), decl(/let previewOpener[^\n]*/),
    decl(/let previewGen[^\n]*/),
    extractFn("openPreview"), extractFn("closePreview"),
    "return { openPreview, closePreview, claim: () => ++previewGen,",
    "  get artifact() { return previewArtifact; } };",
  ].join("\n");
  const pv = new Function("$", "api", "document", "location", "isHtmlArtifact", "previewSrcdoc", code)(
    $, api, document, { origin: "https://studio.example" },
    (name, body) => /\.html?$/i.test(name || "") || /^\s*</.test(body || ""),
    (body) => body); // anchor-guard wrap tested in t2-failure-fix.test.js
  return { els, pending, pv };
}
const artifactReply = (id, size, deployments = []) => ({ artifact: {
  versions: [{ id, version: 1, size, diff: "+1" }], size,
  stablePath: `/preview/${id}`, versionPath: `/preview/${id}/v/1`, deployments } });

test("h5 preview: closing during metadata fetch, stale reply cannot reopen/overwrite", async () => {
  const h = makePreview();
  const p = h.pv.openPreview("a.html", "<h1>A</h1>", "idA");
  assert.equal(h.els["#previewModal"].classList.contains("hidden"), false,
    "modal still shows immediately");
  h.pv.closePreview();
  assert.equal(h.pv.artifact, null);
  h.pending.get("idA").resolve(artifactReply("idA", "1 KB",
    [{ version: 1, liveUrl: "https://a.example/" }]));
  await p;
  assert.equal(h.els["#previewModal"].classList.contains("hidden"), true, "stays closed");
  assert.equal(h.els["#previewFrame"].srcdoc, undefined, "stale body never rendered");
  assert.equal(h.pv.artifact, null, "previewArtifact not resurrected");
  assert.ok(!h.els["#previewDeployBox"].innerHTML.includes("Live"), "no stale deploy box");
  assert.ok(!h.els["#previewNote"].textContent.includes("Rendered preview ·"),
    "stale note not written");
  // Rejected fetch after close is likewise inert (and does not throw).
  const h2 = makePreview();
  const p2 = h2.pv.openPreview("a.html", "<h1>A</h1>", "idA");
  h2.pv.closePreview();
  h2.pending.get("idA").reject(new Error("boom"));
  await p2;
  assert.equal(h2.els["#previewModal"].classList.contains("hidden"), true);
  assert.equal(h2.els["#previewFrame"].srcdoc, undefined);
});

test("h5 preview: reopening a different artifact wins; earlier fetch resolving last is dropped (+h4 live link)", async () => {
  const h = makePreview();
  const pA = h.pv.openPreview("a.html", "<h1>A</h1>", "idA");
  const pB = h.pv.openPreview("b.html", "<h1>B</h1>", "idB");
  h.pending.get("idB").resolve(artifactReply("idB", "2 KB",
    [{ version: 2, liveUrl: "javascript:alert(1)", stableUrl: "https://example.com/stable" }]));
  await pB;
  assert.equal(h.els["#previewFrame"].srcdoc, "<h1>B</h1>");
  assert.equal(h.els["#previewTitle"].textContent, "b.html");
  assert.equal(h.pv.artifact.id, "idB");
  const dep = h.els["#previewDeployBox"].innerHTML;
  assert.ok(dep.includes('href="#"') && !dep.includes('href="javascript:'),
    "h4: preview liveUrl scheme-validated");
  assert.ok(dep.includes('href="https://example.com/stable"'), "https stable link kept");
  // A's slow fetch resolves last: nothing about B may change.
  h.pending.get("idA").resolve(artifactReply("idA", "1 KB",
    [{ version: 1, liveUrl: "https://a.example/" }]));
  await pA;
  assert.equal(h.els["#previewFrame"].srcdoc, "<h1>B</h1>", "frame still B");
  assert.equal(h.els["#previewTitle"].textContent, "b.html", "title still B");
  assert.equal(h.pv.artifact.id, "idB", "artifact still B");
  assert.ok(h.els["#previewNote"].textContent.includes("2 KB"), "note still B");
  assert.ok(!h.els["#previewDeployBox"].innerHTML.includes("a.example"),
    "deploy box still B");
});

test("h5 preview: body-fetch continuation with a superseded generation claim is inert", async () => {
  // Simulates the data-art-preview handler: it claims ++previewGen
  // BEFORE fetching the body, then passes that claim to openPreview.
  // If the user closed meanwhile (gen bumped), the late continuation
  // must not open anything.
  const h = makePreview();
  const claimedGen = h.pv.claim();
  h.pv.closePreview(); // user closed another preview during the fetch
  await h.pv.openPreview("a.html", "<h1>A</h1>", "idA", claimedGen);
  assert.equal(h.els["#previewModal"].classList.contains("hidden"), true);
  assert.equal(h.pv.artifact, null);
  assert.equal(h.pending.has("idA"), false, "no metadata fetch for a dead preview");
});

test("h5 wiring (source): fetch-first handlers claim a generation before awaiting", () => {
  assert.match(js, /data-art-preview[\s\S]{0,300}const gen = claimPreviewGen\(\)/);
  assert.match(js, /data-art-deploy[\s\S]{0,300}const gen = claimPreviewGen\(\)/);
  assert.match(js, /previewRefresh[\s\S]{0,300}const gen = \+\+previewGen, cur = previewArtifact/);
  assert.match(js, /previewVersion[\s\S]{0,400}const gen = \+\+previewGen/);
});

// ---- h2 + h3: submit queue, dedupe, draft preservation --------------------
function makeSubmit() {
  const composer = { value: "" }, btn = { dataset: {}, disabled: false, textContent: "Send" };
  let resets = 0, clearDrafts = 0;
  const form = { reset() { resets++; composer.value = ""; } };
  const els = { "#missionObjective": composer, "#missionForm": form, "#sendBtn": btn,
    "#boardFilter": { value: "search" }, "#board": { scrollIntoView() {} } };
  const $ = (s) => els[s] ?? null;
  const calls = [], toasts = [], upserts = [], removed = [];
  const api = (url, opts) => {
    const body = JSON.parse(opts.body);
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    calls.push({ url, body, resolve, reject });
    return promise;
  };
  const segStart = js.indexOf("let submitInFlight");
  const segEnd = js.indexOf("async function submitObjectiveInner");
  assert.ok(segStart >= 0 && segEnd > segStart, "submit declarations segment");
  const code = js.slice(segStart, segEnd) + "\n" + extractFn("submitObjectiveInner")
    + "\nreturn { submitObjective };";
  const { submitObjective } = new Function(
    "$", "toast", "api", "load", "state", "upsertSubmission", "removeSubmission",
    "clearDraft", "clearVoiceConfirm", "setStatusLine", "updateStatusLine",
    "runMissionById", "requeueAndRun", code)(
    $, (m, e) => toasts.push([m, Boolean(e)]), api, async () => {}, { missions: [] },
    (r) => upserts.push(r), (id) => removed.push(id), () => { clearDrafts++; },
    () => {}, () => {}, () => {}, async () => {}, async () => {});
  return { composer, btn, calls, toasts, upserts, removed, submitObjective,
    get resets() { return resets; }, get clearDrafts() { return clearDrafts; } };
}
const okMission = (id) => ({ mission: { id, status: "done", title: id } });

test("h3+h2: different submission while one is in flight queues, sends after, new draft survives", async () => {
  const h = makeSubmit();
  h.composer.value = "Task A";
  const pA = h.submitObjective(null);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].body.objective, "Task A");

  h.composer.value = "Task B";
  const pB = h.submitObjective(null);
  assert.equal(h.calls.length, 1, "B not sent yet, and not merged into A");
  assert.ok(h.toasts.some(([m]) => /Queued — “Task B” sends next\./.test(m)),
    "user told B is queued");
  const queuedRow = h.upserts.find((r) => r.objective === "Task B" && r.state === "pending");
  assert.ok(queuedRow, "queued B has a visible pending card");

  // Same-objective repeats join their existing entry (queue or in-flight).
  const pB2 = h.submitObjective(null); // composer still "Task B"
  h.composer.value = "Task A";
  const pA2 = h.submitObjective(null);
  assert.equal(h.calls.length, 1, "no duplicate sends");

  // User starts a fresh draft while A is still sending.
  h.composer.value = "Draft C unsent";
  h.calls[0].resolve(okMission("mA"));
  await pA; await pA2;
  assert.equal(h.calls.length, 2, "queued B sends once A finishes");
  assert.equal(h.calls[1].body.objective, "Task B", "B sends its snapshotted objective");
  assert.equal(h.calls[1].body.idempotencyKey, queuedRow.id, "B keeps its own key");
  assert.notEqual(h.calls[1].body.idempotencyKey, h.calls[0].body.idempotencyKey);
  assert.equal(h.composer.value, "Draft C unsent", "h2: A success did not wipe draft C");
  assert.equal(h.resets, 0); assert.equal(h.clearDrafts, 0);

  h.calls[1].resolve(okMission("mB"));
  await pB; await pB2;
  assert.equal(h.composer.value, "Draft C unsent", "h2: B success did not wipe draft C");
  assert.equal(h.resets, 0); assert.equal(h.clearDrafts, 0);
});

test("h2: matching composer is cleared on success; Retry of old card preserves a new draft", async () => {
  const h = makeSubmit();
  h.composer.value = "Task D";
  const pD = h.submitObjective(null);
  h.calls[0].resolve(okMission("mD"));
  await pD;
  assert.equal(h.composer.value, "", "submitted text cleared");
  assert.equal(h.resets, 1); assert.equal(h.clearDrafts, 1);

  h.composer.value = "Unsent draft E";
  const pRetry = h.submitObjective(
    { id: "old-1", title: "Old task F", objective: "Old task F", at: "2026-12-30T00:00:00Z" });
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].body.objective, "Old task F");
  assert.equal(h.calls[1].body.idempotencyKey, "old-1", "retry keeps its original key");
  h.calls[1].resolve(okMission("mF"));
  await pRetry;
  assert.equal(h.composer.value, "Unsent draft E", "retry success must not wipe draft E");
  assert.equal(h.resets, 1, "no extra form.reset");
  assert.equal(h.clearDrafts, 1, "saved draft not cleared");
});

test("h3: same-objective double-tap dedupes to one send; empty composer sends nothing", async () => {
  const h = makeSubmit();
  h.composer.value = "   ";
  await h.submitObjective(null);
  assert.equal(h.calls.length, 0);
  assert.ok(h.toasts.some(([m, e]) => m === "Write your task first." && e));

  h.composer.value = "Task G";
  const p1 = h.submitObjective(null);
  const p2 = h.submitObjective(null);
  assert.equal(h.calls.length, 1, "double-tap = one task, one key");
  h.calls[0].resolve(okMission("mG"));
  await p1; await p2;
  assert.equal(h.composer.value, "", "matching composer cleared once");
  assert.equal(h.resets, 1);
});

test("h3: Retry clicked while another task sends queues with its original idempotency key", async () => {
  const h = makeSubmit();
  h.composer.value = "Task A";
  const pA = h.submitObjective(null);
  const pRetry = h.submitObjective(
    { id: "retry-9", title: "Retry task", objective: "Retry task", at: "2026-12-30T00:00:00Z" });
  assert.equal(h.calls.length, 1, "retry waits instead of vanishing");
  assert.ok(h.toasts.some(([m]) => /Queued — “Retry task” sends next\./.test(m)));
  h.composer.value = "Another draft";
  h.calls[0].resolve(okMission("mA"));
  await pA;
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1].body.objective, "Retry task");
  assert.equal(h.calls[1].body.idempotencyKey, "retry-9");
  h.calls[1].resolve(okMission("mR"));
  await pRetry;
  assert.equal(h.composer.value, "Another draft");
});
