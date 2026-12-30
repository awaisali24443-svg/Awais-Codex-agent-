import test from "node:test"; import assert from "node:assert";
import { readFileSync } from "node:fs";
import { createApp } from "../src/server.js";
async function withServer(fn){ const {server}=createApp({env:{BEAST_MOCK:"1",BEAST_DATA:"/tmp/wais-etag-test.json"}}); await new Promise(r=>server.listen(0,r)); try{ await fn(`http://127.0.0.1:${server.address().port}`);} finally{ server.close(); } }
test("unchanged /api/state poll answers 304 no body (mobile data)", async () => withServer(async (base) => {
  const r = await fetch(base+"/api/state?light=1");
  assert.equal(r.status,200);
  const etag = r.headers.get("etag"); assert.ok(etag, "state carries ETag");
  const body = await r.text(); assert.ok(body.length > 1000);
  const r2 = await fetch(base+"/api/state?light=1",{headers:{"if-none-match":etag}});
  assert.equal(r2.status,304); assert.equal((await r2.text()).length,0);
  const r3 = await fetch(base+"/api/state?light=1",{headers:{"if-none-match":'"stale"'}});
  assert.equal(r3.status,200); await r3.text();
}));
test("client sends if-none-match and skips render on 304", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.match(app, /__stateEtag/);
  assert.match(app, /"if-none-match": globalThis.__stateEtag/);
  assert.match(app, /__notModified/);
});
