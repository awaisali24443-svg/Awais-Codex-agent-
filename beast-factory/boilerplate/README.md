# Golden SaaS Boilerplate (Beast Factory Phase 4)

Copy this folder to start a client project. It is a small, honest starting
point — **not** ~70% built. Read "Not included" before promising a client
anything based on this folder.

## Included, working

- Zero dependencies, Node >= 20, one file (`server.js`).
- Shared access key (`x-access-key` header, hash-compared) plus a
  per-tenant token issued once at tenant creation and stored only as a
  hash. The access key alone cannot read a tenant's records.
- Tenant isolation on the records routes: `POST`/`GET /api/records`
  require `x-tenant-id` + that tenant's `x-tenant-token`; every record
  carries its `tenantId`; cross-tenant reads are refused. (Tenant
  creation and the billing stub have no tenant check — see below.)
- Failed-auth throttling keyed by IP + target (access key, or one tenant
  id) with a progressive delay on failures. Correct credentials are
  never locked out, so users behind a shared NAT/proxy IP cannot be
  DoSed by someone else's failed guesses.
- Caps that bound memory: max tenants, max records per tenant, a
  per-record byte cap and a per-tenant stored-bytes cap, a 1MB request
  body cap, and paginated `GET /api/records?limit=&offset=` (default
  limit 100; response includes `total`).
- Security headers (CSP, Permissions-Policy, COOP/CORP, nosniff;
  HSTS only on requests that actually arrived over HTTPS),
  `cache-control: no-store`, JSON body validation.
- A static placeholder page at `/` and a web app manifest. That is all
  the "frontend" there is.
- Billing is a labelled stub: `/api/billing/status` returns
  not-configured — never fake payments.
- Persistence: tenants/records/token-hashes in a JSON file, written
  atomically (tmp + rename, mode 0600) on every mutation and loaded at
  startup; a corrupt file stops startup rather than starting empty and
  overwriting it. If a write fails, the mutation is rolled back and the
  request 500s instead of silently diverging from disk.
- Tenant lifecycle: `POST /api/tenants`,
  `POST /api/tenants/:id/rotate-token` (old token dies immediately; also
  re-issues after a revoke), `POST /api/tenants/:id/revoke-token`
  (records kept, token dead), `DELETE /api/tenants/:id` (frees a cap
  slot). Creation is rate-limited per IP (default 10/hour,
  `BOILERPLATE_TENANT_CREATE_PER_HOUR`) so a leaked key cannot instantly
  fill the tenant cap.

## Not included — build it per client

- **No roles beyond an optional admin key.** There is no admin/staff/user
  distinction for records. If `APP_ADMIN_KEY` is set, tenant
  create/rotate/revoke/delete additionally require header `x-admin-key`;
  if it is unset (startup warns), anyone holding `APP_ACCESS_KEY` can
  manage tenants. There is no token expiry — rotate/revoke manually.
- **No dashboard.** `/` is a static placeholder heading, not a dashboard
  shell. There is no client-side app, login UI, or record UI.
- **Not an installable/offline PWA.** There is a manifest and a viewport
  meta tag, but no service worker, no icons, and `no-store` caching —
  browsers will not install it or work offline.
- **No persistence beyond a single JSON file (not a database).** It defaults to
  `./boilerplate-data.json` next to `server.js` when run as main; set
  `BOILERPLATE_DATA_FILE` to a path on a persistent volume, or `off` for
  ephemeral in-memory (restart loses everything, startup warns). One
  process per data file — no cross-process locking, two instances give
  two divergent datasets, and every mutation rewrites the whole file.
  Nothing Postgres-ready: add a real database before scaling out.
- **No record schema.** Records are stored verbatim (minus client-sent
  `id`/`tenantId`). Validate fields per client, and never render stored
  records with `innerHTML` — that would be stored XSS.
- **No CORS, password reset, email, or user accounts.**

## Deployment: TLS is your job

This server speaks **plain HTTP only**. Deployed as-is on a public port,
the access key and tenant tokens travel in cleartext and anyone on the
path can steal them. Put it behind a TLS-terminating reverse proxy and:

- set `TRUST_PROXY=1` so `x-forwarded-for` / `x-forwarded-proto` are
  honoured (HSTS and client IPs depend on it), and
- firewall the app port so only the proxy can reach it — with
  `TRUST_PROXY=1`, anyone who can connect directly can spoof those
  headers.

Enforcement built in: with `NODE_ENV=production` (or `REQUIRE_HTTPS=1`),
API requests that arrive over plain HTTP from a non-loopback address are
refused, because they would expose credentials. Set `ALLOW_PLAIN_HTTP=1`
only if you consciously accept cleartext keys (e.g. TLS is terminated on
the same host and the request really is local). Startup logs repeat
these warnings, plus a warning if the access key is missing or short.

## Run

```sh
APP_ACCESS_KEY="$(openssl rand -hex 32)" APP_ADMIN_KEY="$(openssl rand -hex 32)" npm start   # port 4180, or $PORT
```

Use long random keys like the above (access and admin must differ) —
never a copied example value, and never commit them. Then open `/`,
create a tenant with `POST /api/tenants` (access-key + `x-admin-key`
headers), save the returned
`tenantToken` (only its hash is stored), and use it for `/api/records`.

Missions build the client's delta on top of this — including everything
in "Not included" that the client actually needs.
