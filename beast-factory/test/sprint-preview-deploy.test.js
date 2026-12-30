import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../modules/storage/backend.js";
import { registerArtifact, registerEvidenceArtifacts, publicArtifact } from "../modules/evidence/backend.js";
import { artifactVersions, buildZip, crc32, deployArtifact, rollbackDeploy, exportBundle, hasBody } from "../modules/preview-deploy/backend.js";
import { classifyIntent, clarifyBrief, deterministicPlan, STANDARD_BRIEFS } from "../modules/planner/backend.js";
import { runTrace, evalChecklist, finalReportMarkdown } from "../modules/evals/backend.js";
import { createApp } from "../src/server.js";

const HTML = `<!doctype html><html><head><title>GTA 6 Secrets Hub</title><style>body{background:#000;color:gold}</style></head><body><h1>GTA 6 Secrets Hub</h1>${"<p>story</p>".repeat(80)}</body></html>`;
const tmpStore = () => new Store(`/tmp/wais-sprint-${Date.now()}-${Math.random()}.json`);

test("P1/P2: HTML body separate from summary; summary-only has no body", () => {
  const store = tmpStore();
  const mission = { id: "m1", factory: "code" };
  const ev = { summary: "Built the page", evidence: ["ok"], artifacts: [
    { name: "index.html", content: HTML, summary: "landing page" }, "notes.md"] };
  registerEvidenceArtifacts(store, mission, ev);
  const arts = store.all("artifacts");
  const page = arts.find((a) => a.name === "index.html");
  assert.equal(page.content, HTML); assert.equal(page.summary, "landing page");
  assert.equal(hasBody(page), true); assert.ok(page.bytes > 896);
  const notes = arts.find((a) => a.name === "notes.md");
  assert.equal(notes.content, ""); assert.equal(notes.summaryOnly, true);
  assert.equal(publicArtifact(notes).hasContent, false);
  assert.ok(!JSON.stringify(ev.artifacts).includes("<h1>")); // body out of evidence
});

test("P1: versions carry diff summaries", () => {
  const store = tmpStore();
  registerArtifact(store, { name: "index.html", content: HTML, missionId: "m1" });
  const v2 = registerArtifact(store, { name: "index.html", content: HTML + "\n<!-- v2 -->", missionId: "m1" });
  const vs = artifactVersions(store, v2);
  assert.equal(vs.length, 2); assert.match(vs[1].diff, /\+1 \/ -0 lines/);
});

test("P2: ZIP bundle has full files + README, warns summary-only", () => {
  const store = tmpStore();
  registerArtifact(store, { name: "index.html", content: HTML, missionId: "m1" });
  registerArtifact(store, { name: "style.css", content: "body{margin:0}", missionId: "m1" });
  registerArtifact(store, { name: "plan.md", content: "", summary: "only summary", missionId: "m1" });
  const b = exportBundle(store, { missionId: "m1" });
  assert.equal(b.zip.readUInt32LE(0), 0x04034b50);
  assert.ok(b.zip.includes(Buffer.from("index.html")) && b.zip.includes(Buffer.from("GTA 6 Secrets Hub")));
  assert.ok(b.files.some((f) => f.name === "README.md"));
  assert.equal(b.warnings.length, 1);
  assert.equal(crc32(Buffer.from("123456789")), 0xcbf43926);
  assert.ok(buildZip([{ name: "a.txt", content: "hi" }]).length > 50);
});

test("P3: deploy needs approval; no token = deploy-ready, no fake URL", async () => {
  const store = tmpStore();
  const a = registerArtifact(store, { name: "index.html", content: HTML, missionId: "m1" });
  await assert.rejects(() => deployArtifact(store, a, {}), /approval/);
  const rec = await deployArtifact(store, a, { approved: true });
  assert.equal(rec.status, "deploy-ready"); assert.equal(rec.liveUrl, null);
  assert.ok(rec.bundle.files.length >= 1);
});

test("P3: deploy via GitHub Pages + rollback to previous version", async () => {
  const store = tmpStore();
  registerArtifact(store, { name: "index.html", content: HTML, missionId: "m1" });
  const v2 = registerArtifact(store, { name: "index.html", content: HTML + "<!--2-->", missionId: "m1" });
  const pushed = [];
  const github = {
    getRepo: async () => { const e = new Error("nf"); e.githubStatus = 404; throw e; },
    createRepo: async () => ({ defaultBranch: "main" }),
    upsertFile: async (o, r, f) => { pushed.push(f); return { commitSha: "abc123" }; },
    enablePages: async () => ({ htmlUrl: "https://awais.github.io/wais-preview-index/" }),
  };
  const rec = await deployArtifact(store, v2, { approved: true, github, owner: "awais" });
  assert.equal(rec.status, "live"); assert.match(rec.liveUrl, /github\.io/);
  const paths = pushed.map((f) => f.path);
  assert.ok(paths.includes(".nojekyll"), "Pages .nojekyll pushed");
  assert.ok(paths.includes("v/2/index.html") && paths.includes("index.html"));
  assert.ok(pushed.find((f) => f.path === "v/2/index.html").content.includes("GTA 6"));
  assert.match(rec.liveUrl, /\/v\/2\/$/); assert.ok(rec.stableUrl);
  const before = pushed.length;
  const rb = await rollbackDeploy(store, v2, { approved: true, github, owner: "awais" });
  assert.equal(rb.version, 1);
  assert.ok(!pushed.slice(before).find((f) => f.path === "index.html").content.includes("<!--2-->"));
  assert.match(rb.liveUrl, /\/v\/1\/$/);
});

test("P4: intent router + fuzzy max 3 questions + 5 standard briefs", () => {
  assert.equal(classifyIntent("Build a website for a shop").lead, "code");
  assert.equal(classifyIntent("Research and compare phones").lead, "research");
  assert.equal(classifyIntent("Write a PRD plan for an app").lead, "architect");
  const fuzzy = clarifyBrief("Make an app");
  assert.ok(fuzzy.questions.length <= 3 && fuzzy.proceed && fuzzy.assumptions.length);
  for (const b of STANDARD_BRIEFS) {
    const plan = deterministicPlan({ objective: b.objective, factories: ["main-office", "code", "research", "architect", "design", "qa"] });
    assert.ok(plan.steps.length >= 3 && plan.intent && plan.clarify.questions.length <= 3, b.name);
  }
  const build = deterministicPlan({ objective: STANDARD_BRIEFS[0].objective, factories: ["main-office", "code", "qa"] });
  assert.equal(build.steps.find((s) => s.owner !== "main-office").owner, "code");
});

test("P5: trace, cost, eval score, MD report", () => {
  const store = tmpStore();
  const m = store.insert("missions", { title: "Build page", objective: "Build a landing page", factory: "code", status: "done",
    evidence: { summary: "done", evidence: ["rendered"], artifacts: [], risks: ["none"] } });
  registerArtifact(store, { name: "index.html", content: HTML, missionId: m.id });
  store.insert("missionEvents", { missionId: m.id, seq: 1, type: "run", factory: "code", detail: "built" });
  store.insert("quotaLedger", { missionId: m.id, factory: "code", status: "used", estTokens: 1000, estCostUsd: 0 });
  const trace = runTrace(store, m);
  assert.equal(trace.cost.calls, 1); assert.equal(trace.cost.byAgent.code.estTokens, 1000);
  const ev = evalChecklist(store, m);
  assert.equal(ev.score, 100);
  assert.match(finalReportMarkdown(store, m), /Eval score: 100\/100/);
});

test("P1 acceptance: /preview renders HTML body, download is full file", async () => {
  const store = tmpStore();
  const a = registerArtifact(store, { name: "index.html", content: HTML, summary: "summary text only here", missionId: "m1" });
  const stub = registerArtifact(store, { name: "stub.html", content: "", summary: "no body", missionId: "m1" });
  const { server } = createApp({ store, env: { ...process.env, BEAST_MOCK: "1" } });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const prev = await fetch(`${base}/preview/${a.id}`);
    assert.equal(prev.status, 200);
    const body = await prev.text();
    assert.ok(body.includes("<h1>GTA 6 Secrets Hub</h1>")); // rendered page, not summary
    assert.match(prev.headers.get("content-security-policy"), /sandbox/);
    const dl = await fetch(`${base}/api/artifacts/${a.id}/download`);
    assert.equal(await dl.text(), HTML);
    assert.match(dl.headers.get("content-disposition"), /filename="index\.html"/);
    assert.equal((await fetch(`${base}/preview/${stub.id}`)).status, 409);
    assert.equal((await fetch(`${base}/api/artifacts/${stub.id}/download`)).status, 409);
    const bundle = await fetch(`${base}/api/artifacts/${a.id}/bundle`);
    assert.equal(bundle.status, 200); assert.match(bundle.headers.get("content-type"), /zip/);
    const dep = await fetch(`${base}/api/artifacts/${a.id}/deploy`, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ approved: true }) });
    const dj = await dep.json();
    assert.equal(dj.deployment.liveUrl, null); // no token in test env: honest, no fake URL
  } finally { server.close(); }
});
