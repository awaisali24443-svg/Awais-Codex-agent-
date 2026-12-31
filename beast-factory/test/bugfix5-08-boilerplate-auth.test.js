// BUGFIX 5-08: boilerplate persistence, admin-gated + rate-limited tenant
// creation, token rotate/revoke, tenant delete (bugs-4 H15/H16).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBoilerplateServer } from "../boilerplate/server.js";

async function withServer(opts, fn) {
  const srv = createBoilerplateServer(opts);
  await new Promise((r) => srv.listen(0, r));
  try { return await fn(`http://127.0.0.1:${srv.address().port}`); }
  finally { srv.closeAllConnections?.(); srv.close(); }
}
const H = { "x-access-key": "k", "content-type": "application/json" };
const post = (base, path, headers = H, body = {}) =>
  fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });

test("bugfix5-08: tenants/records/token survive restart via data file; no plaintext token on disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bp-"));
  const dataFile = join(dir, "data.json");
  const env = { APP_ACCESS_KEY: "k" };
  let tenant;
  await withServer({ env, dataFile }, async (base) => {
    tenant = await (await post(base, "/api/tenants", H, { name: "A" })).json();
    const th = { ...H, "x-tenant-id": tenant.tenantId, "x-tenant-token": tenant.tenantToken };
    assert.equal((await post(base, "/api/records", th, { title: "x" })).status, 201);
  });
  assert.ok(!readFileSync(dataFile, "utf8").includes(tenant.tenantToken), "only token hash persisted");
  await withServer({ env, dataFile }, async (base) => {
    const th = { ...H, "x-tenant-id": tenant.tenantId, "x-tenant-token": tenant.tenantToken };
    const got = await (await fetch(base + "/api/records", { headers: th })).json();
    assert.equal(got.records.length, 1);
    assert.equal(got.records[0].title, "x");
  });
  rmSync(dir, { recursive: true, force: true });
});

test("bugfix5-08: corrupt data file fails startup instead of starting empty", () => {
  const dir = mkdtempSync(join(tmpdir(), "bp-"));
  const dataFile = join(dir, "data.json");
  writeFileSync(dataFile, "{not json");
  assert.throws(() => createBoilerplateServer({ env: { APP_ACCESS_KEY: "k" }, dataFile }), /corrupt/);
  writeFileSync(dataFile, JSON.stringify({ tenants: [["x", { records: "nope", tokenHash: null }]] }));
  assert.throws(() => createBoilerplateServer({ env: { APP_ACCESS_KEY: "k" }, dataFile }), /corrupt/);
  rmSync(dir, { recursive: true, force: true });
});

test("bugfix5-08: persist failure rolls the mutation back (500, record not kept)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bp-"));
  const dataFile = join(dir, "data.json");
  await withServer({ env: { APP_ACCESS_KEY: "k" }, dataFile }, async (base) => {
    const t = await (await post(base, "/api/tenants")).json();
    const th = { ...H, "x-tenant-id": t.tenantId, "x-tenant-token": t.tenantToken };
    rmSync(dataFile); mkdirSync(dataFile); // rename onto a directory fails
    assert.equal((await post(base, "/api/records", th, { title: "y" })).status, 500);
    const got = await (await fetch(base + "/api/records", { headers: th })).json();
    assert.equal(got.records.length, 0, "unpersisted record rolled back");
  });
  rmSync(dir, { recursive: true, force: true });
});

test("bugfix5-08: admin key gates create/rotate/revoke/delete; rotate+revoke kill old token; delete frees tenant", async () => {
  const env = { APP_ACCESS_KEY: "k", APP_ADMIN_KEY: "admin-secret" };
  const AH = { ...H, "x-admin-key": "admin-secret" };
  await withServer({ env }, async (base) => {
    assert.equal((await post(base, "/api/tenants")).status, 403, "access key alone cannot create");
    assert.equal((await post(base, "/api/tenants", { ...H, "x-admin-key": "wrong" })).status, 403);
    const t = await (await post(base, "/api/tenants", AH, { name: "A" })).json();
    const th = (tok) => ({ ...H, "x-tenant-id": t.tenantId, "x-tenant-token": tok });
    assert.equal((await fetch(base + "/api/records", { headers: th(t.tenantToken) })).status, 200);

    assert.equal((await post(base, `/api/tenants/${t.tenantId}/rotate-token`)).status, 403, "rotate needs admin");
    const rotated = await (await post(base, `/api/tenants/${t.tenantId}/rotate-token`, AH)).json();
    assert.ok(rotated.tenantToken && rotated.tenantToken !== t.tenantToken);
    assert.equal((await fetch(base + "/api/records", { headers: th(t.tenantToken) })).status, 403, "old token dead");
    assert.equal((await fetch(base + "/api/records", { headers: th(rotated.tenantToken) })).status, 200);

    assert.equal((await post(base, `/api/tenants/${t.tenantId}/revoke-token`, AH)).status, 200);
    assert.equal((await fetch(base + "/api/records", { headers: th(rotated.tenantToken) })).status, 403, "revoked token dead");
    const reissued = await (await post(base, `/api/tenants/${t.tenantId}/rotate-token`, AH)).json();
    assert.equal((await fetch(base + "/api/records", { headers: th(reissued.tenantToken) })).status, 200, "rotate re-issues after revoke");

    assert.equal((await fetch(base + `/api/tenants/${t.tenantId}`, { method: "DELETE", headers: H })).status, 403, "delete needs admin");
    assert.equal((await fetch(base + `/api/tenants/${t.tenantId}`, { method: "DELETE", headers: AH })).status, 200);
    assert.equal((await fetch(base + "/api/records", { headers: th(reissued.tenantToken) })).status, 403, "deleted tenant gone");
    assert.equal((await fetch(base + `/api/tenants/${t.tenantId}`, { method: "DELETE", headers: AH })).status, 404);
    assert.equal((await post(base, "/api/tenants/nope/rotate-token", AH)).status, 404);
  });
});

test("bugfix5-08: tenant creation rate-limited per IP with Retry-After", async () => {
  const env = { APP_ACCESS_KEY: "k", BOILERPLATE_TENANT_CREATE_PER_HOUR: "2" };
  await withServer({ env }, async (base) => {
    assert.equal((await post(base, "/api/tenants")).status, 201);
    assert.equal((await post(base, "/api/tenants")).status, 201);
    const r = await post(base, "/api/tenants");
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get("retry-after")) >= 1);
    assert.match((await r.json()).error, /rate limit \(2\/hour/);
  });
});
