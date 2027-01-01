import test from "node:test"; import assert from "node:assert";
import { planCleanup } from "../modules/storage/cleanup.js";
import { COLLECTION_CAPS } from "../modules/storage/state.js";
test("cleanup keeps settings/published/recent, removes old", () => {
  const now = Date.now(), old = new Date(now-90*864e5).toISOString(), fresh = new Date(now).toISOString();
  const data = { settings:{a:1}, missions:[{id:"old",createdAt:old,status:"done"},{id:"new",createdAt:fresh,status:"done"}], artifacts:[{id:"a1",missionId:"old",createdAt:old},{id:"a2",missionId:"new",createdAt:fresh}], missionEvents:[{missionId:"old",createdAt:old}], runLog:[{createdAt:old}], deployments:[], appRecords:[{id:"r1"}] };
  const { data:out, counts } = planCleanup(data,{now,keepMissions:1});
  assert.equal(out.settings.a,1); assert.deepEqual(out.missions.map(m=>m.id),["new"]);
  assert.deepEqual(out.artifacts.map(a=>a.id),["a2"]); assert.equal(out.appRecords.length,1);
  assert.equal(counts.missionEvents.removed,1);
});
test("caps lowered", () => { assert.ok(COLLECTION_CAPS.artifacts<=300 && COLLECTION_CAPS.missionEvents<=1000); });
