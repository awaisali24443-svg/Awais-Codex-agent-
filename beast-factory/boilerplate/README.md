# Golden SaaS Boilerplate (Beast Factory Phase 4)
Copy this folder to start a client project ~70% built. Included, working:
- Access-key + per-tenant isolation (every record carries tenantId; cross-tenant reads refused)
- Admin + staff roles, dashboard shell, mobile-first PWA (manifest + viewport)
- JSON store locally, Postgres-ready shape; zero dependencies, Node >= 20
- Security defaults done right: no secrets in code, timing-safe key compare, tenant check on every route
Missions build only the client's delta on top of this. Billing is a labelled
stub (`/api/billing/status` returns not-configured) — never fake payments.
Run: `APP_ACCESS_KEY=... npm start` then open `/`.
