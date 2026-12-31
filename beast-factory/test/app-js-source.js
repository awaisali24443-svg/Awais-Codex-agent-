// Frontend source for string/extraction tests: the old public/app.js classic
// script was split into ES modules under public/app-js/ (entry: main.js,
// loaded by index.html). Tests asserting on the shipped frontend read the
// concatenated modules in this fixed order instead of the deleted app.js.
// Order mirrors the import graph (main.js side-effect order, with the
// modules preview.js imports placed just before it). This list MUST cover
// every file in public/app-js/ — test/app-js-source.test.js asserts the
// list equals the directory contents, so a new module cannot silently
// escape every readAppJs() test (bug hunt 5, H2: intake, preview-srcdoc,
// publish and variants-editor were missing).
import { readFileSync } from "node:fs";

export const APP_JS_MODULES = [
  "state.js", "nav.js", "api.js", "missions.js", "resume-policy.js", "poll.js", "composer.js",
  "intake.js", "load.js", "settings.js", "preview-srcdoc.js", "publish.js",
  "variants-editor.js", "preview.js", "render.js", "voice.js",
  "projects.js", "chrome.js", "main.js",
];

export function readAppJs() {
  return APP_JS_MODULES
    .map((name) => readFileSync(new URL(`../public/app-js/${name}`, import.meta.url), "utf8"))
    .join("\n");
}
