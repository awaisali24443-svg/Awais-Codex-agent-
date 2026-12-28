// Final UI fix round (browser test 8 PASS / 1 PARTIAL, 2026-12-25):
// bare "/" must render Main Office with canonical #/factory/main-office,
// and skills search must not leak across factory switches.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const js = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");

// Extract a top-level function from the browser bundle and run it for real.
function extract(name, sandbox = {}) {
  const m = js.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
  assert.ok(m, `${name} present in app.js`);
  return new Function(...Object.keys(sandbox), `${m[0]}; return ${name};`)(...Object.values(sandbox));
}

test("hash parsing: empty/main/factory/invalid", () => {
  const parseFactoryHash = extract("parseFactoryHash");
  // Bare "/" and friends -> Main Office (the Medium defect)
  for (const h of ["", "#", "#/", null, undefined]) assert.equal(parseFactoryHash(h), "main-office", JSON.stringify(h));
  assert.equal(parseFactoryHash("#/factory/main-office"), "main-office");
  assert.equal(parseFactoryHash("#/factory/code"), "code");
  assert.equal(parseFactoryHash("#/factory/study"), "study");
  // Syntactically valid unknown slug passes through; load() validates it
  // against state.factories and falls back to Main Office.
  assert.equal(parseFactoryHash("#/factory/nope-unknown"), "nope-unknown");
  // Invalid shapes -> Main Office, never a stale factory
  for (const h of ["#/bogus", "#factory/code", "#/factory/", "#/factory/Code", "#/factory/code/extra", "code"])
    assert.equal(parseFactoryHash(h), "main-office", h);
});

test("canonical hash wiring markers (clean front: legacy links land on Studio)", () => {
  for (const marker of [
    "canonicalizeHash(current); // initial load",
    "history.replaceState(null, \"\", want)",
    "setCurrentFactory(slug);", // hashchange path (back to bare "/")
    'current = "main-office"; // front is WAIS only',
    'setActiveTab("work"); // any legacy specialist link opens Studio',
  ]) assert.ok(js.includes(marker), `marker: ${marker}`);
  // No skills page/search on the clean front; clearSkillSearch is only a
  // legacy no-op guard and must not be wired to a (gone) search input.
  assert.ok(js.includes("legacy no-op guard"));
  assert.ok(!js.includes("lastRenderedFactory !== f.slug) clearSkillSearch()"));
  assert.ok(!js.includes("current = command.factory"), "voice switch lands on Studio too");
});

test("clearSkillSearch actually clears the input (and tolerates missing)", () => {
  const el = { value: "playwright" };
  const clearSkillSearch = extract("clearSkillSearch", { $: () => el });
  clearSkillSearch();
  assert.equal(el.value, "");
  const clearMissing = extract("clearSkillSearch", { $: () => null });
  clearMissing(); // must not throw before DOM/state ready
});
