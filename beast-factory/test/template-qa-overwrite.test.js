import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { templateFallbackPage, extractSuppliedFacts, businessName } from "../modules/workers/template-fallback.js";
import { selectPrimaryArtifact } from "../modules/orchestration/handoff.js";
import { Store } from "../src/db.js";
import { registerEvidenceArtifacts } from "../modules/evidence/artifacts.js";

const ROOT = "Build a landing page for Al-Madina Chai Dhaba, menu exactly Doodh Patti Rs 150, Kashmiri Chai Rs 250, Bun Kebab Rs 200, WhatsApp order 0333 9810267";
const child = {
  title: "Step 5: Fix executable gate defects",
  objective: "Fix executable gate defects. Return the complete corrected index.html: menu prices",
  context: `ORCHESTRATED TASK (Main Office supervisor): ${ROOT}\nYOUR STEP 5/6 (code)\n--- artifact index.html from step 2 ---\nGeneric Soup Rs 999, Template Burger Rs 1`,
};

test("template: root objective supplies name, exact menu, WhatsApp — no step/handoff leak", () => {
  const page = templateFallbackPage(child);
  assert.match(page, /<title>Al-Madina Chai Dhaba<\/title>/);
  for (const item of ["Doodh Patti", "Kashmiri Chai", "Bun Kebab"]) assert.ok(page.includes(item), item);
  for (const price of ["Rs 150", "Rs 250", "Rs 200"]) assert.ok(page.includes(price), price);
  assert.ok(page.includes("https://wa.me/923339810267"), "objective WhatsApp number");
  assert.match(page, /Order on WhatsApp/);
  assert.doesNotMatch(page, /Generic Soup|Template Burger|Rs 999|Fix executable|exactly Doodh/);
  assert.doesNotMatch(page, /Fresh menu, made to order|Takeaway and family seating/);
  assert.equal(businessName(child), "Al-Madina Chai Dhaba");
  assert.deepEqual(extractSuppliedFacts(ROOT).items, [
    { name: "Doodh Patti", price: "150" },
    { name: "Kashmiri Chai", price: "250" },
    { name: "Bun Kebab", price: "200" },
  ]);
});

test("template: wa.me objective link and hyphenated name survive", () => {
  const page = templateFallbackPage({ title: "Step 2: Build page",
    objective: "Build a website for Noor-Coffee House, Espresso Rs 350, order https://wa.me/923001234567" });
  assert.match(page, /<title>Noor-Coffee House<\/title>/);
  assert.ok(page.includes("https://wa.me/923001234567"));
  assert.ok(page.includes("Espresso") && page.includes("Rs 350"));
});

test("template: salon/mobile with no proper name get descriptive title, not Our Business", () => {
  const salon = { title: "Step 2: Build page",
    objective: "Build a landing page for a salon, Haircut Rs 500, Beard Trim Rs 300, Facial Rs 1,500, booking button" };
  const mobile = { title: "Step 2: Build page",
    objective: "Build a landing page for a mobile repair shop, Screen Replacement Rs 8,000, Battery Rs 3,500, WhatsApp order" };
  assert.equal(businessName(salon), "Salon");
  assert.equal(businessName(mobile), "Mobile Repair Shop");
  assert.match(templateFallbackPage(salon), /<title>Salon<\/title>/);
  assert.match(templateFallbackPage(mobile), /<title>Mobile Repair Shop<\/title>/);
  assert.doesNotMatch(templateFallbackPage(salon), /Our Business/);
  assert.doesNotMatch(templateFallbackPage(mobile), /Our Business/);
  // Root objective in context supplies it for a gate-repair child too.
  assert.equal(businessName({ title: "Step 5: Fix defects", objective: "Fix defects",
    context: `ORCHESTRATED TASK (Main Office supervisor): ${salon.objective}` }), "Salon");
  assert.equal(businessName({ title: "Step 2: Build page",
    objective: "Mobile repair — Screen Replacement Rs 8,000, Battery Rs 3,500, WhatsApp order" }), "Mobile Repair");
});

test("template: exact quoted/root name always — X, single quotes, named, wrapped root", async () => {
  const cases = [
    [{ objective: 'Build a landing page for "X", Math Rs 3,000' }, "X"],
    [{ objective: "Build a landing page for 'Docs X', Math Rs 3,000" }, "Docs X"],
    [{ objective: "Build a landing page for Docs X, Math Rs 3,000" }, "Docs X"],
    [{ objective: "Build a landing page named Docs X — Math Rs 3,000" }, "Docs X"],
    [{ objective: "Docs X — Math Rs 3,000, contact button" }, "Docs X"],
    [{ title: "Step 5: Fix defects", objective: "Fix defects",
       context: 'ORCHESTRATED TASK (Main Office supervisor): Build a landing page\nfor "Docs X Academy", Math Rs 3,000\nYOUR STEP 5/6 (code)' },
     "Docs X Academy"],
    // Exact root name beats a mission/step title and descriptive text.
    [{ title: "Tutor Website", objective: 'Build a landing page for a tutor called "Docs X", Math Rs 3,000' }, "Docs X"],
  ];
  for (const [mission, expected] of cases) {
    assert.equal(businessName(mission), expected, JSON.stringify(mission));
    const page = templateFallbackPage(mission);
    assert.ok(page.includes(`<title>${expected}</title>`), expected);
    assert.doesNotMatch(page, /Our Business/);
  }
  // Deterministic repair also restores the exact name over the fallback.
  const { repairArtifactHtml } = await import("../modules/orchestration/artifact-repair.js");
  const repaired = repairArtifactHtml(
    "<html><head><title>Our Business</title></head><body><h1>Our Business</h1></body></html>",
    'Build a landing page for "Docs X", Math Rs 3,000').html;
  assert.match(repaired, /<title>Docs X<\/title>/);
  assert.doesNotMatch(repaired, /Our Business/);
});

test("primary: QA report and late template never overwrite good code page", () => {
  const good = { name: "index.html", owner: "code", step: 2, content: "<html>good page</html>" };
  const qa = { name: "result.html", owner: "qa", step: 9, content: "<html>qa verdict report much larger body</html>" };
  const tpl = { name: "index.html", owner: "code", step: 10, templateFallback: true,
    summary: "WAIS template fallback page", content: "<html>generic template</html>" };
  assert.equal(selectPrimaryArtifact([good, qa, tpl]), good);
  assert.equal(selectPrimaryArtifact([qa, tpl]), tpl, "template still beats QA report when no real page");
});

test("register: QA html registers as report, template flag preserved", () => {
  const store = new Store(null);
  const mission = { id: "m-qa", factory: "qa", projectId: null };
  const ev = { status: "done", summary: "checked", artifacts: [
    { name: "result.html", content: "<html><body>QA verdict: pass</body></html>", summary: "verdict" },
    { name: "index.html", content: "<html><body>copy</body></html>", summary: "copy" },
  ] };
  const recs = registerEvidenceArtifacts(store, mission, ev);
  assert.ok(recs.every((r) => r.name === "qa-report.html" || /report/.test(r.name)), recs.map((r) => r.name).join());
  assert.ok(!store.all("artifacts").some((a) => a.name === "index.html" || a.name === "result.html"));

  const store2 = new Store(null);
  const ev2 = { status: "done", summary: "tpl", templateFallback: true, artifacts: [
    { name: "index.html", content: "<html><body>template</body></html>", summary: "WAIS template fallback page", templateFallback: true },
  ] };
  const [rec] = registerEvidenceArtifacts(store2, { id: "m-code", factory: "code" }, ev2);
  assert.equal(rec.templateFallback, true);
});

test("preview Result ranking penalizes QA/template, pins primary ref order", () => {
  const src = readFileSync(new URL("../public/app-js/preview.js", import.meta.url), "utf8");
  assert.match(src, /roleScore/);
  assert.match(src, /isTemplate/);
  assert.match(src, /refOrder\.get\(a\.id\)/);
  assert.doesNotMatch(src, /sort\(\(a,b\) => \(refIds\.has\(b\.id\)-refIds\.has\(a\.id\)\) \|\| \(b\.bytes/);
});
