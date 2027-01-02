import test from "node:test";
import assert from "node:assert/strict";
import { mergeStates } from "../modules/storage/merge.js";
import { readFileSync } from "node:fs";

const mission = (id, createdAt, status = "running") => ({
  id, title: "Chai", objective: "menu", factory: "code", status,
  createdAt, updatedAt: createdAt, idempotencyKey: "code:chai:menu:personal",
});
const state = (missions) => ({ missions, artifacts: [], deployments: [], settings: {} });

test("merge never deletes a mission card absent locally", () => {
  const m = mission("m1", "2027-01-01T18:00:00Z");
  const out = mergeStates(state([m]), state([]), state([m]));
  assert.equal(out.missions.length, 1);
  assert.equal(out.missions[0].id, "m1");
});

test("fresh resubmit hours later is not superseded by older active duplicate", () => {
  const old = mission("old", "2027-01-01T10:00:00Z");
  const fresh = mission("fresh", "2027-01-01T18:00:00Z");
  const out = mergeStates(state([]), state([fresh]), state([old, fresh]));
  assert.equal(out.missions.find((m) => m.id === "fresh").status, "running");
});

test("near-simultaneous duplicate still superseded", () => {
  const a = mission("a", "2027-01-01T18:00:00Z");
  const b = mission("b", "2027-01-01T18:00:30Z");
  const out = mergeStates(state([]), state([b]), state([a, b]));
  assert.equal(out.missions.find((m) => m.id === "b").status, "superseded");
});

test("superseded cards stay visible on board (Done column)", () => {
  const js = readFileSync(new URL("../public/app-js/missions.js", import.meta.url), "utf8");
  assert.ok(js.includes('status === "done" && m.status === "superseded"'));
});
