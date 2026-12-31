# v1 legacy archive — dead code, do not build or deploy

Archived 2026-12-31 (Bugfix6). This directory is a preserved snapshot of the
original v1 root app, moved here with its uncommitted fixes intact. It is
**not** part of the live application: nothing imports, serves, builds, or
tests it, and it is excluded from the root TypeScript program
(`tsconfig.json` → `"exclude": ["archive", "node_modules", "dist"]`).

## What is here (27 files)

- `index.html` — v1 single-page shell (loaded `/js/main.js`)
- `js/` (11 files) — v1 browser modules
- `public/` (8 files) — v1 PWA manifest, service worker, and icons
- `routes/` (6 files) — v1 Express routers (never mounted by the live server)
- `generate-icons.js` — legacy icon script that read/wrote `public/`

## Why it was archived

Verification (`reports/bugfix6-1-verify-dead.md` and
`reports/bugfix6-10-archive-impact.md` in the ui-overhaul workspace) proved
the v1 tree runtime-dead: no live entry point, deploy config, test, or import
reaches it. Its only remaining live surface was tooling — the include-less
root `tsconfig.json` type-checked `routes/*.ts`/`js/*.js` in CI, and
`scripts/make-icons.mjs` still wrote icons into root `public/`. Archiving
(plus the `tsconfig.json` exclude and the make-icons fix) removes that dead
surface from lint and stops `npm run icons` from resurrecting `public/`,
while keeping the code available for reference. All known dead-v1 critical
bugs were fixed in place before the move, so this snapshot is not carrying
known-unfixed criticals.

## The live app

- Root app: **`server/` + `web/`** — `npm run dev` runs `server/main.ts`,
  the server serves `web/` statically, and `npm run build` bundles
  `server/main.ts` to `dist/server.cjs`.
- `beast-factory/` is a separate, self-contained app (its own `public/`,
  `src/`, and tests) and does not depend on anything in this archive.
- Root `*.ts` modules (`config.ts`, `memory-engine.ts`, etc.) were
  deliberately left in place; they are not part of this archive.

Do not import from this directory or copy files back into the live tree
without re-auditing them first — relative imports inside `routes/` point at
the old root layout and will not resolve from here. This snapshot is
reference-only and is not expected to build or run as-is.

## Secrets note

Hardcoded credential fallbacks that shipped in v1 client code were removed
before archiving, and the live code reads secrets from the environment only.
However, any previously shipped/published default values remain in git
history and must be treated as compromised: **rotate them wherever they were
ever accepted** (e.g. `WHATSAPP_ADMIN_SECRET`/`ACCESS_KEY`, the old WhatsApp
webhook verify token, and any deployment still using the old published
`SESSION_SECRET` default) and never reuse those values. Archiving this code
does not by itself rotate anything — rotation happens in the deployment
environment (Render/Meta/etc.).
