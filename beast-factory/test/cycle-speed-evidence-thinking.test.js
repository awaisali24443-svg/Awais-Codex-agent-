import test from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { normalizeEvidence, validateEvidence, EVIDENCE_SCHEMA } from "../modules/evidence/backend.js";
import { executableChecks } from "../modules/orchestration/gaps.js";

test("normalizeEvidence coerces shape slips, validate then passes", () => {
  const ev = normalizeEvidence({ status: "done", summary: "ok", artifacts: "index.html",
    risks: "none", skills_applied: [] }, [{ name: "Skill A" }]);
  assert.equal(validateEvidence(ev, [{ name: "Skill A" }]).ok, true);
  assert.ok(ev.normalized.length >= 2);
  assert.match(ev.skills_applied[0].how, /did not report/);
});
test("evidence schema enforces shape at API", () => {
  assert.deepEqual(EVIDENCE_SCHEMA.required,
    ["status", "summary", "artifacts", "evidence", "risks", "next", "skills_applied"]);
  assert.deepEqual(EVIDENCE_SCHEMA.properties.status.enum, ["done", "partial", "blocked"]);
});
test("inline script syntax is a blocker, valid script passes", () => {
  const bad = executableChecks([{ name: "index.html", content: "<html><body><h1>x</h1><script>const = ;</script></body></html>" }]);
  assert.equal(bad.ok, false);
  assert.ok(bad.findings.some((f) => f.check === "inline-js-syntax"));
  const good = executableChecks([{ name: "index.html", content: "<html><body><h1>x</h1><script>const a=1;</script></body></html>" }]);
  assert.equal(good.ok, true);
});
test("UI: child thinking aggregates, progress bar, faster poll, open preview", () => {
  const app = readAppJs();
  assert.match(app, /rootMissionId === m\.id/);
  assert.match(app, /tl-bar/); assert.match(app, /think-dot/);
  assert.match(app, /elapsed/); assert.match(app, /\/preview\/\$\{esc\(encodeURIComponent\(a\.id\)\)\}/);
  assert.match(app, /4000/);
  const css = readFileSync(new URL("../public/styles.css", import.meta.url), "utf8");
  assert.match(css, /thinkPulse/); assert.match(css, /prefers-reduced-motion/);
});
test("workers: schema sent, salvage wrapper, thinking mirrors to root", () => {
  const w = ["provider-call.js", "run.js", "evidence-finish.js"].map((f) => readFileSync(new URL(`../modules/workers/${f}`, import.meta.url), "utf8")).join("\n");
  assert.match(w, /no responseSchema/);
  assert.match(w, /salvagedWrapper/);
  assert.match(w, /rootMissionId !== missionId/);
  assert.match(w, /normalizeEvidence\(evidence, pack\.skills\)/);
});
