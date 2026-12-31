// Guard for bug hunt 5 H2: APP_JS_MODULES once listed only 15 of the 19
// modules in public/app-js/, so every readAppJs() string/regex test gave
// zero coverage of intake.js, preview-srcdoc.js, publish.js and
// variants-editor.js while looking like it covered the shipped frontend.
// Pin the helper list to the directory contents so adding a module
// without listing it (or listing a deleted one) fails loudly here.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { APP_JS_MODULES, readAppJs } from "./app-js-source.js";

test("app-js-source: module list covers every file in public/app-js exactly once", () => {
  const onDisk = readdirSync(new URL("../public/app-js/", import.meta.url))
    .filter((name) => name.endsWith(".js"))
    .sort();
  assert.deepEqual(
    [...APP_JS_MODULES].sort(),
    onDisk,
    "APP_JS_MODULES must list every public/app-js/*.js module (no omissions, no stale entries)",
  );
  assert.equal(new Set(APP_JS_MODULES).size, APP_JS_MODULES.length, "no duplicate modules");
  assert.equal(APP_JS_MODULES.at(-1), "main.js", "entry module stays last (concatenation order)");
});

test("app-js-source: readAppJs includes the previously omitted modules", () => {
  const js = readAppJs();
  // Distinctive top-level markers from each formerly-omitted module.
  for (const marker of ["INTAKE_ITEMS", "previewSrcdoc", "renderPublish", "renderVariantsEditor"]) {
    assert.ok(js.includes(marker), `readAppJs() must include ${marker} (intake/preview-srcdoc/publish/variants-editor)`);
  }
  assert.ok(js.length > 0);
});
