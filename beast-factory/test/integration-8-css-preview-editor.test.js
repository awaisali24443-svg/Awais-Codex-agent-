// INTEGRATION 8/10: .md-table CSS, preview href encoding, editor
// idempotency + single pending-key path (BUGFIX-5/6 residuals).
import test from "node:test"; import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleEditorRoutes } from "../src/server/routes-editor.js";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const appJs = (n) => read(`../public/app-js/${n}`);

test("md-table CSS exists on both surfaces (web .answer + beast)", () => {
  const web = read("../../web/components.css");
  for (const frag of [".answer .md-table {", ".answer .md-table thead th",
    ".answer .md-table tbody tr:nth-child(even)", "overflow-x: auto",
    "var(--brand-lime)", "var(--accent-soft)"])
    assert.ok(web.includes(frag), `web css: ${frag}`);
  const beast = read("../public/styles.css");
  for (const frag of [".md-table{", ".md-table thead th",
    ".md-table tbody tr:nth-child(even)", "var(--accent)"])
    assert.ok(beast.includes(frag), `beast css: ${frag}`);
  // generator side still emits the class the CSS styles
  assert.ok(read("../../web/app.js").includes('<table class="md-table">'));
});

test("preview hrefs URL-encode the id segment (client + server paths)", () => {
  const preview = appJs("preview.js");
  assert.ok(preview.includes('href="/preview/${esc(encodeURIComponent(a.id))}"'));
  assert.ok(preview.includes("window.open(`/preview/${encodeURIComponent(previewArtifact.id)}`"));
  assert.ok(!preview.includes('href="/preview/${esc(a.id)}"'), "raw-id href gone");
  for (const [rel, frag] of [
    ["../modules/preview-deploy/backend.js", "`/preview/${encodeURIComponent(v.id)}`"],
    ["../modules/factories/deploy/publish.js", "`/preview/${encodeURIComponent(v.id)}`"],
    ["../modules/orchestration/qa-gate.js", "`/preview/${encodeURIComponent(reg.id)}`"],
    ["../src/server/routes-artifacts.js", "`/preview/${encodeURIComponent(a.id)}`"],
    ["../src/server/routes-editor.js", "`/preview/${encodeURIComponent(saved.id)}`"],
  ]) assert.ok(read(rel).includes(frag), `${rel}: ${frag}`);
  // no unencoded previewPath template remains in those generators
  for (const rel of ["../modules/preview-deploy/backend.js",
    "../modules/factories/deploy/publish.js", "../modules/orchestration/qa-gate.js",
    "../src/server/routes-artifacts.js"])
    assert.ok(!/`\/preview\/\$\{(v|a|reg)\.id\}`/.test(read(rel)), rel);
});

test("single pending-key path: only api.js owns a pending-key map", () => {
  const api = appJs("api.js");
  assert.ok(api.includes("const pendingActionKeys = new Map()"));
  assert.ok(api.includes("export { act, actionKey,"));
  for (const name of ["publish.js", "preview.js", "variants-editor.js",
    "projects.js", "render.js"]) {
    const src = appJs(name);
    assert.ok(!src.includes("pendingKeys"), `${name}: no local pendingKeys`);
    assert.ok(!src.includes("pendingActionKeys"), `${name}: no local map`);
    assert.ok(!src.includes("function actionKey"), `${name}: no local actionKey`);
    assert.ok(!src.includes("function pendingKey"), `${name}: no local pendingKey`);
    assert.ok(/import \{[^}]*actionKey[^}]*\} from "\.\/api\.js"/.test(src),
      `${name}: imports actionKey from api.js`);
    assert.ok(!/from "\.\/preview\.js"/.test(src) || !src.includes("actionKey, claimPreviewGen"),
      `${name}: actionKey not via preview.js`);
  }
  // editor apply sends the pending key and clears only on success
  const ve = appJs("variants-editor.js");
  assert.ok(ve.includes("idempotencyKey: actionKey(scope)"));
  assert.ok(ve.includes("clearActionKey(scope)"));
  assert.ok(ve.indexOf("await api(") < ve.indexOf("clearActionKey(scope)"),
    "clear after successful api call");
});

// ---- server /editor idempotency claim ----
const HTML = `<html><head><title>t</title></head><body><section id="hero">hi</section></body></html>`;
let seq = 0;
function fakeStore() {
  const data = { artifacts: [{ id: "a1", name: "index.html", content: HTML,
      version: 1, missionId: "m1", projectId: null }],
    missions: [{ id: "m1", objective: "coffee" }], deployments: [], idempotencyKeys: [] };
  return { data, logs: [],
    get: (c, id) => data[c].find((x) => x.id === id) || null,
    all: (c, f) => (data[c] || []).filter(f || (() => true)),
    insert(c, rec) { const full = { id: `id-${++seq}`,
      createdAt: new Date(Date.now() + seq).toISOString(), ...rec };
      (data[c] ??= []).push(full); return full; },
    update(c, id, patch) { const r = data[c].find((x) => x.id === id);
      if (!r) return null; Object.assign(r, patch); return r; },
    log(kind, rec) { this.logs.push({ kind, ...rec }); } };
}
const ctxFor = (store, payload) => ({ store, body: async () => payload,
  json(res, code, obj, headers = {}) { res.status = code; res.headers = headers; res.body = obj; return obj; } });
const post = async (store, payload) => {
  const res = { status: null, headers: null, body: undefined };
  await handleEditorRoutes(ctxFor(store, payload), { method: "POST", headers: {} },
    res, new URL("http://x/"), "/api/artifacts/a1/editor");
  return res;
};

test("editor: same key+payload replays, no second version; mismatch 409", async () => {
  const store = fakeStore();
  const payload = { palette: { accent: "#ff0000" }, idempotencyKey: "editor:a1:testkey" };
  const first = await post(store, payload);
  assert.equal(first.status, 201);
  assert.equal(store.data.artifacts.length, 2);
  const replay = await post(store, payload); // retry after timeout
  assert.equal(replay.status, 200);
  assert.equal(replay.body.idempotentReplay, true);
  assert.equal(replay.body.artifact.id, first.body.artifact.id);
  assert.equal(store.data.artifacts.length, 2, "replay mints no new version");
  const mismatch = await post(store,
    { palette: { accent: "#00ff00" }, idempotencyKey: "editor:a1:testkey" });
  assert.equal(mismatch.status, 409);
  assert.equal(store.data.artifacts.length, 2);
  // a fresh key is a new logical apply
  const fresh = await post(store,
    { palette: { accent: "#00ff00" }, idempotencyKey: "editor:a1:otherkey" });
  assert.equal(fresh.status, 201);
  assert.equal(store.data.artifacts.length, 3);
});

test("editor: keyless apply still works (claim is a no-op without key)", async () => {
  const store = fakeStore();
  const res = await post(store, { palette: { accent: "#ff0000" } });
  assert.equal(res.status, 201);
  assert.equal(store.data.artifacts.length, 2);
});
