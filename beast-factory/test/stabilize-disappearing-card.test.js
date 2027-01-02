import test from "node:test";
import assert from "node:assert/strict";
import { mergeStates } from "../modules/storage/merge.js";
import { readFileSync } from "node:fs";
import { Store } from "../modules/storage/store.js";
import { Engine } from "../modules/missions/engine.js";
import { ensureStudioProject, ensureStudioProjectsForFinishedRoots }
  from "../modules/pipeline/projects.js";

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

// Live tutor card (2027-01-02, after 14a1bfb): Working 4/4, then the
// card vanished from board + search + reload, visible total 13 -> 12.
// Root was NOT merge/dedupe/trim deletion (record survived all three):
// finalize -> ensureStudioProject stamped root.projectId, and
// boardMissions excludes project missions. Fix: studio project links
// via rootMissionId, root stays personal; pre-stamped roots are
// board-visible and healed by the supervisor backfill.
function boardFor(store, filter = "") {
  const js = readFileSync(new URL("../public/app-js/missions.js", import.meta.url), "utf8");
  const extract = (name) => {
    const s = js.indexOf(`function ${name}(`); assert.ok(s >= 0, name);
    let d = 0;
    for (let i = js.indexOf("{", s); i < js.length; i++) {
      if (js[i] === "{") d++;
      else if (js[i] === "}" && --d === 0) return js.slice(s, i + 1);
    }
    throw new Error(`unbalanced ${name}`);
  };
  const state = { missions: store.all("missions"), projects: store.all("projects") };
  return new Function("state", "$",
    `${extract("boardMissions")}\n${extract("boardCounts")}\n` +
    `return { cols: Object.fromEntries(["running","verify","queued","done"]` +
    `.map((s) => [s, boardMissions(s).map((m) => m.id)])), counts: boardCounts() };`,
  )(state, () => ({ value: filter }));
}
function tutorRoot(store, engine) {
  const root = engine.createMission({ factory: "main-office", title: "Tutor",
    objective: "Math Class Rs 3,000/month, English Class Rs 2,500/month",
    idempotencyKey: "submit-tutor" }).mission;
  const child = engine.createMission({ factory: "code", title: "Step 4",
    objective: "build", parentMissionId: root.id, rootMissionId: root.id }).mission;
  store.update("missions", root.id, { status: "running",
    orchestration: { state: "done", steps: [1, 2, 3, 4].map((n) => ({ n, status: "done" })) } });
  return { root, child };
}

test("tutor 4/4 -> verify: studio link never hides the card (search + counts)", () => {
  const store = new Store(null); const engine = new Engine(store);
  const { root, child } = tutorRoot(store, engine);
  assert.deepEqual(boardFor(store, "tutor").cols.running, [root.id], "Working 4/4 visible");
  // Finalize: verify + evidence, then ensureStudioProject (supervisor.js).
  store.update("missions", root.id, { status: "verify", evidence: { summary: "done" } });
  const project = ensureStudioProject(store, store.get("missions", root.id));
  assert.equal(project.kind, "studio");
  assert.equal(project.rootMissionId, root.id);
  assert.equal(store.get("missions", root.id).projectId, null,
    "root must not be stamped projectId");
  assert.equal(store.get("missions", child.id).projectId, project.id,
    "children still link for Projects counts");
  const board = boardFor(store, "tutor"); // search + reload-equivalent
  assert.deepEqual(board.cols.verify, [root.id], "card lands in Verify, searchable");
  assert.equal(board.counts.verify, 1);
  const total = Object.values(board.cols).flat().length;
  assert.equal(total, 1, "visible total unchanged by studio link");
});

test("pre-stamped studio root (old live data): board-visible, then healed", () => {
  const store = new Store(null); const engine = new Engine(store);
  const { root } = tutorRoot(store, engine);
  store.update("missions", root.id, { status: "verify", evidence: { summary: "done" } });
  const project = store.insert("projects", { kind: "studio", rootMissionId: root.id,
    clientId: null, name: "Tutor", stage: "qa" });
  store.update("missions", root.id, { projectId: project.id }); // old stamp
  assert.deepEqual(boardFor(store, "tutor").cols.verify, [root.id],
    "stamped card visible before heal runs");
  ensureStudioProjectsForFinishedRoots(store);
  assert.equal(store.get("missions", root.id).projectId, null, "heal unlinks root");
  assert.deepEqual(boardFor(store, "tutor").cols.verify, [root.id]);
  // Verify-reject repair root (queued, stamp still on) heals too.
  store.update("missions", root.id, { status: "queued", projectId: project.id });
  ensureStudioProjectsForFinishedRoots(store);
  assert.equal(store.get("missions", root.id).projectId, null);
  assert.deepEqual(boardFor(store, "tutor").cols.queued, [root.id]);
});

test("client-pipeline project mission stays off the Studio board (control)", () => {
  const store = new Store(null); const engine = new Engine(store);
  const client = store.insert("clients", { name: "C" });
  const project = store.insert("projects", { clientId: client.id, name: "P", stage: "build" });
  const m = engine.createMission({ factory: "code", title: "Tutor pipeline",
    objective: "build", projectId: project.id }).mission;
  store.update("missions", m.id, { status: "verify", evidence: { summary: "done" } });
  assert.deepEqual(boardFor(store, "tutor").cols.verify, [],
    "only studio-linked roots are board-visible");
  assert.equal(ensureStudioProject(store, store.get("missions", m.id)).id, project.id,
    "client root untouched by studio heal");
  assert.equal(store.get("missions", m.id).projectId, project.id);
});
