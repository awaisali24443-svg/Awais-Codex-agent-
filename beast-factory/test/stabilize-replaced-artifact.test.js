import test from "node:test"; import assert from "node:assert";
import { readFileSync } from "node:fs";
import { trimState, planCleanup } from "../modules/storage/cleanup.js";
import { mergeStates } from "../modules/storage/merge.js";
import { emptyState } from "../modules/storage/state.js";

// Bakery/tutor probe 2027-01-02: Replaced (superseded) root cards stayed
// visible, but their index.html artifact vanished — Preview 404
// "artifact not found". Root: artifact caps/slices were independent of
// mission retention; the artifact (registered under a child, referenced
// via evidence.artifactRefs, old createdAt) was capped away while the
// recently-updated root mission was kept.
const iso = (t) => new Date(t).toISOString();
function probeState() {
  const now = Date.now(), s = emptyState();
  s.missions = [
    { id: "bakery", status: "superseded", createdAt: iso(now - 9e7), updatedAt: iso(now - 1000),
      evidence: { artifactRefs: [{ id: "a-bakery", name: "index.html" }] } },
    { id: "tutor", status: "superseded", createdAt: iso(now - 9e7), updatedAt: iso(now - 900),
      evidence: { artifactRefs: [{ id: "a-tutor", name: "index.html" }] } },
    { id: "bakery-code", parentMissionId: "bakery", rootMissionId: "bakery", status: "done", createdAt: iso(now - 9e7), updatedAt: iso(now - 1000) },
    { id: "tutor-code", parentMissionId: "tutor", rootMissionId: "tutor", status: "done", createdAt: iso(now - 9e7), updatedAt: iso(now - 900) },
  ];
  s.artifacts = [
    { id: "a-bakery", missionId: "bakery-code", createdAt: iso(now - 9e7), content: "<html>bakery</html>" },
    { id: "a-tutor", missionId: "tutor-code", createdAt: iso(now - 9e7), content: "<html>tutor</html>" },
  ];
  for (let i = 0; i < 320; i++) {
    s.missions.push({ id: `m${i}`, status: "done", createdAt: iso(now - i * 1000), updatedAt: iso(now - i * 1000) });
    s.artifacts.push({ id: `af${i}`, missionId: `m${i}`, createdAt: iso(now - i * 1000), content: "x" });
  }
  return s;
}
const hasBoth = (rows) => rows.some(a => a.id === "a-bakery") && rows.some(a => a.id === "a-tutor");

test("trimState keeps Replaced roots' referenced artifacts above artifact cap", () => {
  const t = trimState(probeState());
  assert.ok(t.data.missions.some(m => m.id === "bakery"));
  assert.ok(hasBoth(t.data.artifacts), "referenced artifacts must not be capped away");
});

test("merge cap keeps Replaced roots' referenced artifacts", () => {
  const s = probeState();
  const merged = mergeStates(structuredClone(s), structuredClone(s), structuredClone(s));
  assert.ok(hasBoth(merged.artifacts));
});

test("planCleanup hardCap keeps referenced artifacts of kept missions", () => {
  const { data } = planCleanup(probeState(), { keepMissions: 50, hardCap: true });
  // Roots are recently updated, so they are in the latest-50 window.
  assert.ok(data.missions.some(m => m.id === "bakery"));
  assert.ok(hasBoth(data.artifacts));
});

test("state payload unions referenced artifacts beyond newest-100; sandbox files hidden on Replaced", () => {
  const routes = readFileSync(new URL("../src/server/routes-state.js", import.meta.url), "utf8");
  assert.match(routes, /artifactRefs/);
  assert.doesNotMatch(routes, /artifacts: store\.all\("artifacts"\)\.slice\(-100\)/);
  const missions = readFileSync(new URL("../public/app-js/missions.js", import.meta.url), "utf8");
  assert.match(missions, /m\.antigravity && m\.status !== "superseded"/,
    "stale sandbox download must not be offered on a Replaced card");
});
