// BUGFIX3 agent 5/12 — editor/preview partition (bugs-2 H6, L8, L4, M6/M11 class).
import test from "node:test"; import assert from "node:assert";
import { handleEditorRoutes } from "../src/server/routes-editor.js";
import { handlePreviewRoutes } from "../src/server/routes-preview.js";
import { lineageKey, stablePath } from "../modules/preview-deploy/backend.js";
import { versionHistory } from "../modules/factories/deploy/publish.js";

const HTML = `<html><head><title>t</title></head><body><section id="hero">hi</section></body></html>`;
let seq = 0;
function fakeStore(artifacts = [], missions = []) {
  const data = { artifacts: [...artifacts], missions: [...missions], deployments: [] };
  return { data, logs: [],
    get: (c, id) => data[c].find((x) => x.id === id) || null,
    all: (c, f) => data[c].filter(f || (() => true)),
    insert(c, rec) { const full = { id: `id-${++seq}`, createdAt: new Date(Date.now() + seq).toISOString(), ...rec };
      data[c].push(full); return full; },
    log(kind, rec) { this.logs.push({ kind, ...rec }); } };
}
function fakeRes() {
  return { status: null, headers: null, body: undefined,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(body) { this.body = body; } };
}
function ctxFor(store, payload = {}, extra = {}) {
  return { store, body: async () => payload,
    json(res, code, obj, headers = {}) { res.status = code; res.headers = headers; res.body = obj; return obj; },
    storageUnavailableBody: (e) => ({ error: String(e.message || e) }), ...extra };
}
const req = (method, headers = {}) => ({ method, headers });

test("H6: project-only editor save keeps project lineage (not orphaned to solo)", async () => {
  const src = { id: "a1", name: "index.html", content: HTML, version: 1, missionId: null,
    projectId: "proj-9", factory: "code", producer: "model-x", status: "done", sha256: "x" };
  const store = fakeStore([src]);
  const res = fakeRes();
  await handleEditorRoutes(ctxFor(store, { palette: { accent: "#ff0000" } }),
    req("POST"), res, new URL("http://x/"), "/api/artifacts/a1/editor");
  assert.equal(res.status, 201);
  const saved = store.data.artifacts[1];
  assert.equal(saved.projectId, "proj-9");
  assert.equal(saved.missionId, null);
  assert.equal(saved.factory, "code");
  assert.equal(saved.parentId, "a1");
  assert.equal(saved.editedFromId, "a1");
  assert.equal(saved.sourceProducer, "model-x");
  assert.equal(saved.status, "verify"); // fresh edit is unverified
  assert.equal(saved.version, 2);
  assert.equal(lineageKey(saved), lineageKey(src)); // same stable /app link
  assert.equal(res.body.stablePath, stablePath(src));
  assert.equal(res.body.previewPath, `/preview/${saved.id}`);
  assert.deepEqual(versionHistory(store, saved).map((v) => v.id), ["a1", saved.id]);
});

test("H6/L8: mission+project fields copied; editing old version versions past the tip, no duplicate", async () => {
  const v1 = { id: "a1", name: "index.html", content: HTML, version: 1, missionId: "m1", projectId: "p1", factory: "code", producer: "model-x", status: "verify" };
  const v2 = { id: "a2", name: "index.html", content: HTML.replace("hi", "yo"), version: 2, missionId: "m1", projectId: "p1", factory: "code", producer: "model-x", status: "verify" };
  const store = fakeStore([v1, v2], [{ id: "m1", objective: "coffee site", projectId: "p1", factory: "code" }]);
  const res = fakeRes();
  await handleEditorRoutes(ctxFor(store, { font: "serif" }), req("POST"), res,
    new URL("http://x/"), "/api/artifacts/a1/editor");
  assert.equal(res.status, 201);
  const saved = store.data.artifacts[2];
  assert.equal(saved.version, 3); // was source+1 = duplicate v2
  assert.equal(saved.missionId, "m1"); assert.equal(saved.projectId, "p1"); assert.equal(saved.factory, "code");
  assert.equal(saved.parentId, "a2"); assert.equal(saved.editedFromId, "a1"); assert.equal(saved.editedFromVersion, 1);
  assert.equal(new Set(store.data.artifacts.map((a) => a.version)).size, 3);
});

test("L8: palette/font/density/sectionsOff injection rejected, nothing saved", async () => {
  const src = { id: "a1", name: "index.html", content: HTML, version: 1, missionId: "m1" };
  // accent2 invalid + accent crafted: applyEditor would insert accent raw.
  for (const payload of [
    { palette: { accent: "red}</style><script>alert(1)</script>", accent2: "bad" } },
    { palette: { accent: "#fff" } },
    { palette: "red" },
    { font: "x;evil" }, { density: "huge" },
    { sectionsOff: ["hero;evil"] }, { sectionsOff: "hero" },
    { sectionsOff: Array(25).fill("hero") },
    { variantId: 42 },
  ]) {
    const store = fakeStore([{ ...src }]); const res = fakeRes();
    await handleEditorRoutes(ctxFor(store, payload), req("POST"), res,
      new URL("http://x/"), "/api/artifacts/a1/editor");
    assert.equal(res.status, 400, JSON.stringify(payload));
    assert.equal(store.data.artifacts.length, 1);
  }
  const store = fakeStore([{ ...src }]); const res = fakeRes();
  await handleEditorRoutes(ctxFor(store, { palette: { accent: "#A3E635" }, font: "sans", density: "compact", sectionsOff: ["hero"] }),
    req("POST"), res, new URL("http://x/"), "/api/artifacts/a1/editor");
  assert.equal(res.status, 201);
  assert.ok(store.data.artifacts[1].content.includes("#hero"));
});

test("editor: identical re-save dedupes; wrong method 405; unknown variant 400", async () => {
  const src = { id: "a1", name: "index.html", content: HTML, version: 1, missionId: "m1", projectId: null };
  const store = fakeStore([src]);
  const payload = { palette: { accent: "#ff0000" } };
  let res = fakeRes();
  await handleEditorRoutes(ctxFor(store, payload), req("POST"), res, new URL("http://x/"), "/api/artifacts/a1/editor");
  const firstId = res.body.artifact.id;
  res = fakeRes(); // re-apply same opts to the saved version: no new version spam
  await handleEditorRoutes(ctxFor(store, payload), req("POST"), res, new URL("http://x/"), `/api/artifacts/${firstId}/editor`);
  assert.equal(res.body.artifact.id, firstId);
  assert.equal(store.data.artifacts.length, 2);
  res = fakeRes();
  await handleEditorRoutes(ctxFor(store, {}), req("GET"), res, new URL("http://x/"), "/api/artifacts/a1/editor");
  assert.equal(res.status, 405); assert.equal(res.headers.allow, "POST");
  res = fakeRes();
  await handleEditorRoutes(ctxFor(store, { variantId: "v9-nope" }), req("POST"), res, new URL("http://x/"), "/api/artifacts/a1/editor");
  assert.equal(res.status, 400);
});

test("preview: spoofed forwarded headers cannot poison paths; hardened headers; version sanitized", async () => {
  const src = { id: "a1", name: "index.html", content: HTML, version: "2\r\nx-evil: 1", missionId: "m1" };
  const store = fakeStore([src]);
  const res = fakeRes();
  await handlePreviewRoutes(ctxFor(store, {}, { refreshStore: async () => {} }),
    req("GET", { host: "evil.example", "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" }),
    res, new URL("http://x/"), "/preview/a1");
  assert.equal(res.status, 200);
  assert.equal(res.body, HTML);
  for (const v of Object.values(res.headers)) assert.ok(!String(v).includes("evil.example"), String(v));
  assert.equal(res.headers["x-wais-preview-path"], "/preview/a1");
  assert.equal(res.headers["x-wais-stable-path"], stablePath(src));
  assert.equal(res.headers["x-wais-version-path"], `${stablePath(src)}/v/1`);
  assert.equal(res.headers["x-wais-artifact-version"], "1");
  assert.match(res.headers["content-security-policy"], /frame-ancestors 'self'/);
  assert.match(res.headers["content-security-policy"], /base-uri 'none'/);
  assert.equal(res.headers["referrer-policy"], "no-referrer");
  assert.equal(res.headers["x-frame-options"], "SAMEORIGIN");
  assert.equal(res.headers["content-length"], Buffer.byteLength(HTML));
});

test("preview: HEAD has headers only, POST 405, /app v/0 404, trailing slash ok", async () => {
  const src = { id: "a1", name: "index.html", content: HTML, version: 1, missionId: "m1" };
  const store = fakeStore([src]);
  const extra = { refreshStore: async () => {} };
  let res = fakeRes();
  await handlePreviewRoutes(ctxFor(store, {}, extra), req("HEAD"), res, new URL("http://x/"), "/preview/a1/");
  assert.equal(res.status, 200); assert.equal(res.body, undefined);
  assert.equal(res.headers["content-length"], Buffer.byteLength(HTML));
  res = fakeRes();
  await handlePreviewRoutes(ctxFor(store, {}, extra), req("POST"), res, new URL("http://x/"), "/preview/a1");
  assert.equal(res.status, 405); assert.equal(res.headers.allow, "GET, HEAD");
  res = fakeRes();
  await handlePreviewRoutes(ctxFor(store, {}, extra), req("GET"), res, new URL("http://x/"), `/app/${lineageKey(src)}/v/0`);
  assert.equal(res.status, 404);
  res = fakeRes();
  await handlePreviewRoutes(ctxFor(store, {}, extra), req("GET"), res, new URL("http://x/"), `/app/${lineageKey(src)}/v/1`);
  assert.equal(res.status, 200); assert.equal(res.body, HTML);
});

test("M6: concurrent preview refreshes coalesce to one; later hit refreshes again", async () => {
  const src = { id: "a1", name: "index.html", content: HTML, version: 1, missionId: "m1" };
  const store = fakeStore([src]);
  let refreshes = 0;
  const refreshStore = async () => { refreshes++; await new Promise((r) => setTimeout(r, 20)); };
  const ctx = ctxFor(store, {}, { refreshStore });
  await Promise.all(Array.from({ length: 5 }, () =>
    handlePreviewRoutes(ctx, req("GET"), fakeRes(), new URL("http://x/"), "/preview/a1")));
  assert.equal(refreshes, 1);
  await handlePreviewRoutes(ctx, req("GET"), fakeRes(), new URL("http://x/"), "/preview/a1");
  assert.equal(refreshes, 2); // no stale caching after completion
});
