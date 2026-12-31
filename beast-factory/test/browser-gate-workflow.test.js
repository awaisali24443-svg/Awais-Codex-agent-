// Regression (2026-12-30): browser-gate workflow had NO install step
// before `npm test`, yet the suite statically imports pg
// (modules/storage/backend.js) — a fresh CI checkout has no
// node_modules, so tests die on module-not-found. Adding `npm ci`
// alone was not enough either: playwright was a devDependency in
// package.json but missing from package-lock.json, and npm ci
// refuses out-of-sync lockfiles (EUSAGE). These tests pin both:
// lockfile carries every declared dep, and the workflow installs
// with npm ci before testing, with no unpinned --no-save install.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
// GitHub only runs workflows from the REPO ROOT .github/workflows/ — the
// copy under beast-factory/.github/ is inert. Validate the root file (the
// one CI actually executes), and pin the inner duplicate to it so the two
// cannot drift apart silently (bug hunt 5, M13).
const rootWorkflowRaw = readFileSync(
  join(root, "..", ".github/workflows/browser-gate.yml"),
  "utf8",
);
const innerWorkflowRaw = readFileSync(
  join(root, ".github/workflows/browser-gate.yml"),
  "utf8",
);
const workflow = rootWorkflowRaw
  .split("\n")
  .filter((line) => !line.trimStart().startsWith("#"))
  .join("\n");

test("lockfile in sync: every package.json dep is locked (npm ci EUSAGE guard)", () => {
  const lockRoot = lock.packages[""];
  for (const field of ["dependencies", "devDependencies"]) {
    assert.deepEqual(
      lockRoot[field] ?? {},
      pkg[field] ?? {},
      `${field} in package-lock.json root must match package.json exactly`,
    );
    for (const name of Object.keys(pkg[field] ?? {})) {
      assert.ok(
        lock.packages[`node_modules/${name}`]?.version,
        `${name} (${field}) missing from package-lock.json packages`,
      );
    }
  }
});

test("browser-gate workflow: inner duplicate matches the repo-root workflow GitHub runs", () => {
  assert.equal(
    innerWorkflowRaw,
    rootWorkflowRaw,
    "beast-factory/.github/workflows/browser-gate.yml must stay identical to the repo-root copy (or be deleted)",
  );
});

test("browser-gate workflow: npm ci runs before npm test, no --no-save install", () => {
  // Anchor to actual `run:` steps so a comment/echo mentioning the
  // commands in order cannot satisfy the ordering check.
  const ci = workflow.search(/^\s*run:\s*npm ci\b/m);
  const testStep = workflow.search(/^\s*run:\s*npm test\b/m);
  assert.ok(ci >= 0, "workflow must have an npm ci install step");
  assert.ok(testStep > ci, "npm ci must come before npm test");
  assert.ok(
    !workflow.includes("--no-save"),
    "playwright must come from the lockfile via npm ci, not an unpinned --no-save install",
  );
  assert.ok(
    workflow.includes("BEAST_BROWSER_GATE"),
    "unit tests must keep the browser gate explicitly off",
  );
  assert.ok(
    workflow.includes("cache-dependency-path: beast-factory/package-lock.json"),
    "setup-node npm cache must point at the app lockfile (repo-root workflow)",
  );
});
