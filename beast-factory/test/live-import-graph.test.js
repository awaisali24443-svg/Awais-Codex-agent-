// Regression (2026-12-30 live 500 FUNCTION_INVOCATION_FAILED): the
// Step 1 login push shipped src/server.js, which imports
// modules/repo-edit/backend.js — a module created by a parallel agent
// that was never pushed to the repo. Vercel crashed on import, so
// EVERY route (even /healthz) returned 500. Local tests passed
// because the file exists locally. This test walks the real relative
// import graph from the Vercel entry and asserts every target file
// exists; the push checklist must stage every file in this graph
// that changed, not just the headline file.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function importGraph(entry) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    assert.ok(existsSync(file), `import target missing: ${relative(root, file)}`);
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*)["'](\.[^"']+)["']/g))
      queue.push(join(dirname(file), m[1]));
  }
  return [...seen].map((f) => relative(root, f));
}

test("live import graph: every relative import from api/index.js resolves", () => {
  const files = importGraph(join(root, "api/index.js"));
  // The modules whose absence/staleness caused the live crash must be
  // in the graph — and therefore in every push that touches server.js.
  for (const must of ["modules/auth/backend.js", "modules/repo-edit/backend.js",
    "modules/preview-deploy/backend.js", "modules/github/backend.js",
    "modules/orchestration/better.js"])
    assert.ok(files.includes(must), `${must} in import graph (stage it on push)`);
});

test("live import graph: Vercel entry imports cleanly (no top-level crash)", async () => {
  const mod = await import("../api/index.js");
  assert.equal(typeof mod.default, "function");
  assert.equal(mod.normalizeUrl("/api/index.js?__path=/healthz"), "/healthz");
});
