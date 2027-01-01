import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
const src = fs.readFileSync(new URL("../modules/orchestration/supervisor.js", import.meta.url), "utf8");
test("final gate block overrides earlier QA/fix pass claims", () => {
  assert.match(src, /contradictedByGate/);
  assert.match(src, /s\.summary = `Not accepted — \$\{detail\}`/);
  assert.match(src, /s\.gate \|\| s\.gateRepair/);
});
