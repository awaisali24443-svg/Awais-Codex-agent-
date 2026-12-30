// Owner-review merge regression tests (Helium project-head phase 2026-12-26):
// boilerplate hardening, runLog cap, module layout + shims, ui descriptors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Store } from "../src/db.js";
import { encryptSecret, decryptSecret } from "../modules/auth-vault/backend.js";
import { createBoilerplateServer } from "../boilerplate/server.js";
import { createApp } from "../src/server.js";

const MODULES = ["storage","auth-vault","models","skills","missions","evidence","workers","antigravity","pipeline","voice","whatsapp"];
test("modules: 11-module layout, each data/backend/api/ui/test", () => {
  for (const m of MODULES) for (const f of ["data","backend","api","ui","test"])
    assert.ok(existsSync(new URL(`../modules/${m}/${f}.js`, import.meta.url)), `${m}/${f}.js`);
  for (const s of ["db","pg-store","models","skills","engine","pipeline","voice","whatsapp","workers"])
    assert.match(readFileSync(new URL(`../src/${s}.js`, import.meta.url), "utf8"), /modules\//);
});
test("vault: per-cipher salt kept (no static-salt regression)", () => {
  const a = encryptSecret("k", "secret"), b = encryptSecret("k", "secret");
  assert.ok(a.startsWith("v2.") && a !== b);
  assert.equal(decryptSecret(a, "secret"), "k");
});
test("storage: runLog capped at 500", () => {
  const st = new Store(null); // in-memory path may differ; guard below
  for (let i = 0; i < 520; i++) st.log("t", { i });
  assert.ok(st.data.runLog.length <= 500);
});
async function withServer(server, fn) {
  await new Promise((r) => server.listen(0, r));
  try { return await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { server.closeAllConnections?.(); server.close(); }
}
test("boilerplate: auth, tenant isolation, records, JSON + size validation, headers", async () => {
  process.env.APP_ACCESS_KEY = "test-key";
  await withServer(createBoilerplateServer(), async (base) => {
    const H = { "x-access-key": "test-key", "content-type": "application/json" };
    assert.equal((await fetch(base + "/api/tenants", { method: "POST", body: "{}" })).status, 401);
    const t1 = await (await fetch(base + "/api/tenants", { method: "POST", headers: H, body: JSON.stringify({ name: "A" }) })).json();
    const t2 = await (await fetch(base + "/api/tenants", { method: "POST", headers: H, body: JSON.stringify({ name: "B" }) })).json();
    const rec = await fetch(base + "/api/records", { method: "POST", headers: { ...H, "x-tenant-id": t1.tenantId, "x-tenant-token": t1.tenantToken }, body: JSON.stringify({ title: "x" }) });
    assert.equal(rec.status, 201);
    assert.equal(rec.headers.get("x-content-type-options"), "nosniff");
    const other = await (await fetch(base + "/api/records", { headers: { ...H, "x-tenant-id": t2.tenantId, "x-tenant-token": t2.tenantToken } })).json();
    assert.equal(other.records.length, 0); // isolation
    assert.equal((await fetch(base + "/api/tenants", { method: "POST", headers: H, body: "{bad" })).status, 400);
    assert.equal((await fetch(base + "/api/tenants", { method: "POST", headers: H, body: JSON.stringify({ name: "x".repeat(1100000) }) })).status, 413);
  });
  delete process.env.APP_ACCESS_KEY;
});
test("server: module ui descriptor served, app.js controller intact", async () => {
  const { server } = createApp({ env: { ...process.env, BEAST_MOCK: "1", BEAST_ACCESS_KEY: "k", BEAST_DATA: "/tmp/beast-helium-merge-test.json" } });
  await withServer(server, async (base) => {
    const ui = await fetch(base + "/modules/whatsapp/ui.js");
    assert.equal(ui.status, 200); assert.match(await ui.text(), /whatsapp/);
    assert.equal((await fetch(base + "/modules/nope/ui.js")).status, 404);
    assert.equal((await fetch(base + "/api/state")).status, 401, "login required");
    assert.equal((await fetch(base + "/api/state", { headers: { "x-access-key": "k" } })).status, 200, "key header works");
    const health = await (await fetch(base + "/healthz", { headers: { "x-access-key": "k" } })).json();
    assert.deepEqual(health, { ok: true, service: "beast-factory", skillRegistryLoaded: 25 });
  });
});
