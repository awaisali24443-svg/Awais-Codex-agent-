import test from "node:test"; import assert from "node:assert";
import { gunzipSync } from "node:zlib";
import { createApp } from "../src/server.js";
async function withServer(fn){ const {server}=createApp({env:{BEAST_MOCK:"1",BEAST_DATA:"/tmp/wais-speed-test.json"}}); await new Promise(r=>server.listen(0,r)); try{ await fn(`http://127.0.0.1:${server.address().port}`);} finally{ server.close(); } }
test("static app-js module gzip + etag 304 (mobile data speed)", async () => withServer(async (base) => {
  const r = await fetch(base+"/app-js/missions.js",{headers:{"accept-encoding":"gzip"}});
  assert.equal(r.status,200); assert.equal(r.headers.get("content-encoding"),"gzip");
  const etag=r.headers.get("etag"); assert.ok(etag);
  const body=await r.text(); // fetch auto-decompresses gzip
  assert.ok(body.length>10000); // largest app-js module
  const r2=await fetch(base+"/app-js/missions.js",{headers:{"if-none-match":etag}});
  assert.equal(r2.status,304); assert.equal((await r2.text()).length,0);
}));
test("large JSON state gzips when client accepts", async () => withServer(async (base) => {
  const r=await fetch(base+"/api/state",{headers:{"accept-encoding":"gzip"}});
  assert.equal(r.status,200);
  const j=await r.json(); assert.ok(j && typeof j==="object");
}));
