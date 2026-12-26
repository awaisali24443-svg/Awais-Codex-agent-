// Security Factory — factory contract tests (run via package.json test glob).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import FACTORY from "./data.js";
import { renderHeader, renderPanel } from "./ui.js";
import { assertNoCrossFactoryImports } from "../_runtime.js";

test("factory security: contract, lane, skills, context flags", () => {
  assert.equal(FACTORY.slug, "security");
  assert.equal(FACTORY.lane, "brain");
  assert.equal(FACTORY.defaultModelId, "helium");
  assert.equal(FACTORY.starterSkills.length, 3);
  assert.equal(FACTORY.freshContext, true);
  assert.ok(FACTORY.contract.length > 20 && FACTORY.rules.length >= 3);
  assert.ok(renderHeader().includes(FACTORY.name) && renderPanel().includes("factory-panel"));
});
test("factory security: no cross-factory imports", () => {
  for (const file of readdirSync(new URL(".", import.meta.url)).filter((x) => x.endsWith(".js"))) {
    const src = readFileSync(new URL(file, import.meta.url), "utf8");
    assertNoCrossFactoryImports(src, FACTORY.slug);
  }
});
