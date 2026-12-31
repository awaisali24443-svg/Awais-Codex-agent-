// BUGFIX 5-09: boilerplate lockout / byte caps / plain-HTTP / README honesty.
// Covers bugs-4 H14 (README overclaims), H17 (per-IP lockout DoSes shared
// NAT), H18 (count cap != byte cap, unpaginated list), H19 (plain HTTP
// cleartext keys, HSTS keyed off NODE_ENV), M28 (success resets bucket).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createBoilerplateServer, startupWarnings, isSecureRequest, authFailDelayMs,
  MAX_RECORD_BYTES, MAX_TENANT_BYTES, AUTH_FAIL_LIMIT,
} from "../boilerplate/server.js";

async function withServer(opts, fn) {
  const srv = createBoilerplateServer(opts);
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try { return await fn(`http://127.0.0.1:${srv.address().port}`); }
  finally { srv.closeAllConnections?.(); srv.close(); }
}
const KEY = "test-access-key-0123456789abcdef";
const H = { "x-access-key": KEY, "content-type": "application/json" };
async function mkTenant(base, name = "A") {
  const r = await fetch(base + "/api/tenants", { method: "POST", headers: H, body: JSON.stringify({ name }) });
  assert.equal(r.status, 201);
  return r.json();
}
const recHeaders = (t) => ({ ...H, "x-tenant-id": t.tenantId, "x-tenant-token": t.tenantToken });

test("5-09 H17: failed guesses throttle failures only; correct creds from same IP still work", async () => {
  await withServer({ env: { APP_ACCESS_KEY: KEY } }, async (base) => {
    for (let i = 0; i < AUTH_FAIL_LIMIT; i++)
      assert.equal((await fetch(base + "/api/billing/status", { headers: { "x-access-key": "wrong" } })).status, 401);
    const throttled = await fetch(base + "/api/billing/status", { headers: { "x-access-key": "wrong" } });
    assert.equal(throttled.status, 429, "11th failure throttled");
    assert.ok(Number(throttled.headers.get("retry-after")) > 0, "Retry-After present");
    assert.ok((await throttled.json()).retryAfterSec > 0);
    // Shared NAT: a legitimate user on the same IP is not locked out.
    assert.equal((await fetch(base + "/api/billing/status", { headers: { "x-access-key": KEY } })).status, 200);
    // M28: that success did not reset the failure bucket.
    assert.equal((await fetch(base + "/api/billing/status", { headers: { "x-access-key": "wrong" } })).status, 429);
  });
});

test("5-09 H17: guessing tenant A's token does not throttle tenant B (per-account+IP)", async () => {
  await withServer({ env: { APP_ACCESS_KEY: KEY } }, async (base) => {
    const a = await mkTenant(base, "A"), b = await mkTenant(base, "B");
    let last;
    for (let i = 0; i < AUTH_FAIL_LIMIT + 1; i++)
      last = await fetch(base + "/api/records", { headers: { ...H, "x-tenant-id": a.tenantId, "x-tenant-token": "bad" } });
    assert.equal(last.status, 429, "tenant A guessing throttled");
    assert.equal((await fetch(base + "/api/records", { headers: recHeaders(b) })).status, 200, "tenant B unaffected");
    assert.equal((await fetch(base + "/api/records", { headers: recHeaders(a) })).status, 200, "tenant A correct token still works");
  });
});

test("5-09: progressive delay schedule for failed auth", () => {
  assert.equal(authFailDelayMs(AUTH_FAIL_LIMIT), 0);
  assert.equal(authFailDelayMs(AUTH_FAIL_LIMIT + 1), 50);
  assert.equal(authFailDelayMs(AUTH_FAIL_LIMIT + 2), 100);
  assert.equal(authFailDelayMs(1000), 1000, "delay capped at 1s");
});

test("5-09 H18: per-record and per-tenant byte caps (not just record count)", async () => {
  assert.ok(MAX_RECORD_BYTES < 1024 * 1024 && MAX_TENANT_BYTES >= MAX_RECORD_BYTES);
  await withServer(
    { env: { APP_ACCESS_KEY: KEY }, limits: { maxRecordBytes: 250, maxTenantBytes: 600 } },
    async (base) => {
      const t = await mkTenant(base);
      const post = (body) => fetch(base + "/api/records", { method: "POST", headers: recHeaders(t), body: JSON.stringify(body) });
      const tooBig = await post({ blob: "x".repeat(300) });
      assert.equal(tooBig.status, 413, "single oversized record refused");
      assert.match((await tooBig.json()).error, /per-record cap/);
      let ok = 0, capped;
      for (let i = 0; i < 10; i++) {
        const r = await post({ blob: "x".repeat(80) });
        if (r.status === 201) ok++;
        else { capped = r; break; }
      }
      assert.ok(ok >= 1 && ok < 10, `byte cap stopped filling after ${ok} records, well under count cap`);
      assert.equal(capped.status, 429);
      assert.match((await capped.json()).error, /byte cap/);
      const list = await (await fetch(base + "/api/records", { headers: recHeaders(t) })).json();
      assert.equal(list.total, ok, "refused records were not stored");
    });
});

test("5-09 H18: GET /api/records is paginated with total", async () => {
  await withServer({ env: { APP_ACCESS_KEY: KEY } }, async (base) => {
    const t = await mkTenant(base);
    for (let i = 0; i < 5; i++)
      assert.equal((await fetch(base + "/api/records", { method: "POST", headers: recHeaders(t), body: JSON.stringify({ i }) })).status, 201);
    const page = await (await fetch(base + "/api/records?limit=2&offset=2", { headers: recHeaders(t) })).json();
    assert.equal(page.total, 5); assert.equal(page.limit, 2); assert.equal(page.offset, 2);
    assert.deepEqual(page.records.map((r) => r.i), [2, 3]);
    const dflt = await (await fetch(base + "/api/records", { headers: recHeaders(t) })).json();
    assert.equal(dflt.records.length, 5); assert.equal(dflt.limit, 100, "default page size bounded");
    const junk = await (await fetch(base + "/api/records?limit=-9&offset=abc", { headers: recHeaders(t) })).json();
    assert.equal(junk.limit, 100); assert.equal(junk.offset, 0);
  });
});

test("5-09 H19: production refuses non-loopback plain-HTTP API; HTTPS proxy passes + HSTS", async () => {
  const env = { APP_ACCESS_KEY: KEY, NODE_ENV: "production", TRUST_PROXY: "1" };
  await withServer({ env }, async (base) => {
    const remote = { ...H, "x-forwarded-for": "203.0.113.9" };
    const clear = await fetch(base + "/api/billing/status", { headers: { ...remote, "x-forwarded-proto": "http" } });
    assert.equal(clear.status, 403, "cleartext credentials refused in production");
    assert.match((await clear.json()).error, /HTTPS required/);
    assert.equal(clear.headers.get("strict-transport-security"), null, "no HSTS on plain HTTP even in production");
    const secure = await fetch(base + "/api/billing/status", { headers: { ...remote, "x-forwarded-proto": "https" } });
    assert.equal(secure.status, 200);
    assert.match(secure.headers.get("strict-transport-security"), /max-age=31536000/);
    // Loopback (local dev / same-host TLS proxy) still works over HTTP.
    assert.equal((await fetch(base + "/api/billing/status", { headers: H })).status, 200);
  });
  // Explicit opt-out, and REQUIRE_HTTPS outside production.
  await withServer({ env: { ...env, ALLOW_PLAIN_HTTP: "1" } }, async (base) => {
    const r = await fetch(base + "/api/billing/status", { headers: { ...H, "x-forwarded-for": "203.0.113.9", "x-forwarded-proto": "http" } });
    assert.equal(r.status, 200, "ALLOW_PLAIN_HTTP=1 is the conscious opt-out");
  });
  assert.equal(isSecureRequest({ socket: {}, headers: {} }, { NODE_ENV: "production" }), false,
    "NODE_ENV alone never counts as HTTPS");
});

test("5-09 H19/M27: startup warnings name cleartext, weak/missing key, in-memory store", () => {
  const none = startupWarnings({}).join("\n");
  assert.match(none, /plain HTTP/); assert.match(none, /cleartext/);
  assert.match(none, /APP_ACCESS_KEY is not set/); assert.match(none, /in-memory/);
  assert.match(startupWarnings({ APP_ACCESS_KEY: "short" }).join("\n"), /shorter than 16/);
  const prod = startupWarnings({ APP_ACCESS_KEY: KEY, NODE_ENV: "production" }).join("\n");
  assert.match(prod, /refused/);
  assert.doesNotMatch(startupWarnings({ APP_ACCESS_KEY: KEY }).join("\n"), /APP_ACCESS_KEY is not set|APP_ACCESS_KEY is shorter/);
});

test("5-09 H14: README claims match the code (no roles/PWA/JSON-store/tenant-check overclaims)", () => {
  const readme = readFileSync(new URL("../boilerplate/README.md", import.meta.url), "utf8");
  assert.doesNotMatch(readme, /~70% built\. Included/);
  assert.doesNotMatch(readme, /Admin \+ staff roles/);
  assert.doesNotMatch(readme, /mobile-first PWA/);
  assert.doesNotMatch(readme, /JSON store locally, Postgres-ready/);
  assert.doesNotMatch(readme, /tenant check on every route/);
  assert.doesNotMatch(readme, /APP_ACCESS_KEY=\.\.\./, "no copyable weak-key example");
  for (const honest of [/No roles/, /No dashboard/, /Not an installable/, /single JSON file, not a database|No persistence/, /in-memory/, /plain HTTP/, /TLS-terminating/, /openssl rand/])
    assert.match(readme, honest);
});
