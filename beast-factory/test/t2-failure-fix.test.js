// T2 failure 2026-12-31: storage false-failure race, budget burned by
// waits, QA claim starvation, CDN artifact unstyled in preview, anchor
// breaking srcdoc preview. See hidden_files/failure-t2-plan.md.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresStore } from "../modules/storage/backend.js";
import { extendBudgetOnResume, fullQaGate } from "../modules/orchestration/backend.js";
import { previewSrcdoc } from "../public/app-js/preview-srcdoc.js";

const SUPA = "postgresql://postgres.abc:s3cret-pw@aws-0.pooler.supabase.com:6543/postgres";
const fallback = () => join(mkdtempSync(join(tmpdir(), "wais-t2-")), "fallback.json");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

function fakePg({ onUpdate = null, failUpdate = null } = {}) {
  const db = { row: null };
  const poolFactory = async () => ({
    on() {}, async end() {},
    async query(sql, params = []) {
      if (sql.startsWith("CREATE TABLE")) return { rows: [] };
      if (sql.startsWith("INSERT INTO beast_store")) {
        if (!db.row) db.row = { value: JSON.parse(params[1]), version: 1 };
        return { rows: [] };
      }
      if (sql.startsWith("SELECT value, version")) return { rows: db.row ? [{ value: db.row.value, version: db.row.version }] : [] };
      if (sql.startsWith("SELECT version")) return { rows: db.row ? [{ version: db.row.version }] : [] };
      if (sql.startsWith("UPDATE beast_store")) {
        if (failUpdate) throw failUpdate;
        if (!db.row || db.row.version !== params[2]) return { rows: [] };
        db.row = { value: JSON.parse(params[0]), version: db.row.version + 1 };
        if (onUpdate) onUpdate(); // concurrent mutation during flush
        return { rows: [{ version: db.row.version }] };
      }
      throw new Error("unexpected query " + sql);
    },
  });
  return { db, poolFactory };
}

test("flush: mutation during write does not false-fail 'did not land'", async () => {
  let store, mutated = false;
  const { db, poolFactory } = fakePg({ onUpdate: () => {
    if (mutated) return; mutated = true;
    store.insert("missions", { factory: "qa", title: "concurrent", status: "queued" });
  } });
  store = new PostgresStore(SUPA, { pgPoolFactory: poolFactory, fallbackPath: fallback() });
  await store.ready();
  store.insert("missions", { factory: "code", title: "first", status: "queued" });
  await store.flush(); // must resolve, re-persisting the concurrent edit
  assert.equal(store.dirty, false);
  assert.ok(db.row.value.missions.some((m) => m.title === "concurrent"));
  const st = store.status();
  assert.equal(typeof st.stateBytes, "number");
  assert.equal(st.conflictCount, 0);
  assert.ok(st.version >= 2);
  await store.close();
});

test("flush: real DB error surfaces cause + diagnostics, never generic", async () => {
  const err = Object.assign(new Error("password authentication failed for user"), { code: "28P01" });
  const { poolFactory } = fakePg({ failUpdate: err });
  const store = new PostgresStore(SUPA, { pgPoolFactory: poolFactory, fallbackPath: fallback() });
  await store.ready();
  store.insert("missions", { factory: "code", title: "x", status: "queued" });
  await assert.rejects(store.flush(), /Postgres write failed: .*password authentication failed.*version=.*stateBytes=/);
  await store.close();
});

test("budget: wait-resumes do not burn no-progress guard; work resumes do", () => {
  const orch = { modelCalls: 25, repairs: 0, budget: { maxModelCalls: 25, maxWallMs: 1000, maxRepairs: 12 },
    steps: [{ status: "done" }, { status: "done" }, { status: "done" }, { status: "pending" }] , budgetExt: { count: 1, lastDone: 3, noProgress: 0 } };
  const wallBefore = orch.budget.maxWallMs;
  for (let i = 0; i < 8; i++) {
    const w = extendBudgetOnResume(orch, { countNoProgress: false, reason: "window_resume" });
    assert.equal(w.ok, true); assert.equal(w.extended, false, "Phase0: waits never extend budget");
  }
  assert.equal(orch.budget.maxWallMs, wallBefore);
  let r;
  for (let i = 0; i < 6; i++) r = extendBudgetOnResume(orch, {});
  assert.equal(r.ok, false);
  assert.equal(r.reason, "no_progress_budget");
  // supervisor passes the wait exemption
  assert.match(read("modules/orchestration/supervisor.js"), /countNoProgress: !waitResume/);
});

test("QA gate blocks CDN-dependent artifact, passes inline CSS", () => {
  const cdn = { name: "index.html", owner: "code", step: 2, content:
    `<!doctype html><html><head><script src="https://cdn.tailwindcss.com"></script>` +
    `<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet"></head>` +
    `<body class="bg-cream-100"><header><nav><a href="#menu">Menu</a></nav></header>` +
    `<section id="menu"><h1>Noor Coffee</h1><p>Espresso 300, latte 450, open 8am-10pm daily, call us.</p>` +
    `<button onclick="alert('order')">Order</button></section></body></html>` };
  const r1 = fullQaGate([cdn], "landing page website for Noor Coffee");
  assert.ok(r1.findings.some((f) => f.check === "cdn-dependent-artifact" && f.severity === "blocker"));
  const inline = { ...cdn, content: cdn.content
    .replace(/<script src="[^"]+"><\/script>/, "<style>body{background:#fff8ec;font-family:Georgia,serif}</style>")
    .replace(/<link href="[^"]+" rel="stylesheet">/, "") };
  const r2 = fullQaGate([inline], "landing page website for Noor Coffee");
  assert.ok(!r2.findings.some((f) => f.check === "cdn-dependent-artifact"));
});

test("preview: CSP allows https script/style in sandbox; anchor guard injected", () => {
  const routes = read("src/server/routes-preview.js");
  assert.match(routes, /sandbox allow-scripts/);
  assert.match(routes, /script-src 'unsafe-inline' https:/);
  assert.match(routes, /style-src 'unsafe-inline' https:/);
  assert.doesNotMatch(routes, /allow-same-origin/);
  const out = previewSrcdoc(`<html><body><a href="#menu">Menu</a><section id="menu">x</section></body></html>`);
  assert.match(out, /scrollIntoView/);
  assert.ok(out.indexOf("scrollIntoView") < out.indexOf("</body>"));
  assert.match(read("public/index.html"), /sandbox="allow-scripts allow-popups"/);
  assert.doesNotMatch(read("public/index.html"), /allow-same-origin/);
});

test("generation contract forbids CDN; QA child claim ignores parallel cap", () => {
  assert.match(read("modules/evidence/context.js"), /NEVER use CDN scripts\/styles, Tailwind CDN, Google Fonts/);
  assert.match(read("modules/orchestration/step-runner.js"),
    /step\.gateRepair \|\| step\.gate \|\| \["qa", "security"\]\.includes\(step\.owner\)\) \? \{ ignoreParallelCap: true \}/);
});
