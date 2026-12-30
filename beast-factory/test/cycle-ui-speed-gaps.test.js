import test from "node:test"; import assert from "node:assert";
import { readFileSync } from "node:fs";
import { createApp } from "../src/server.js";
async function withServer(fn){ const {server}=createApp({env:{BEAST_MOCK:"1",BEAST_DATA:"/tmp/wais-cycle-speed-test.json"}}); await new Promise(r=>server.listen(0,r)); try{ await fn(`http://127.0.0.1:${server.address().port}`);} finally{ server.close(); } }

test("light poll drops UI-unused bulk, full state keeps it (compat)", async () => withServer(async (base) => {
  const light = await (await fetch(base+"/api/state?light=1")).json();
  for (const k of ["runLog","serviceRequests","changeRequests","teamStatus","teamServices","skillStates","lanes","quota","models","effectiveModels","skills","mines"])
    assert.equal(light[k], undefined, `light must not ship ${k}`);
  for (const k of ["missions","artifacts","projects","clients","approvals","settings","whatsapp","server","factories"])
    assert.ok(light[k] !== undefined, `light keeps ${k} (UI reads it)`);
  const full = await (await fetch(base+"/api/state")).json();
  for (const k of ["runLog","quota","models","lanes","skillStates","skills"])
    assert.ok(full[k] !== undefined, `full state keeps ${k}`);
}));

test("gzip JSON identical body, repeat poll still 304", async () => withServer(async (base) => {
  const r = await fetch(base+"/api/state?light=1", { headers: { "accept-encoding": "gzip" } });
  assert.equal(r.status, 200);
  const st = await r.json(); assert.ok(Array.isArray(st.missions));
  const etag = r.headers.get("etag"); assert.ok(etag);
  const r2 = await fetch(base+"/api/state?light=1", { headers: { "accept-encoding": "gzip", "if-none-match": etag } });
  assert.equal(r2.status, 304); await r2.text();
}));

test("UI: wake polls immediately, one timer, render sig is ETag not whole-state stringify", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /visibilitychange/);
  assert.match(app, /addEventListener\("online"/);
  assert.match(app, /clearTimeout\(pollTimer\)/);
  assert.match(app, /const sig = \(globalThis\.__stateEtag/);
  assert.ok(!app.includes("JSON.stringify(rest)"), "no whole-state stringify per poll");
});
