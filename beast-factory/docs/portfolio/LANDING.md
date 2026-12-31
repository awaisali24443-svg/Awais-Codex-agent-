# WAIS Studio
**Problem:** One person building client SaaS needs a whole team — planning, code, QA, design, deploy — without hiring one.
**Demo:** Give one task. Hydrogen plans it, specialist agents execute with selected skills, result arrives with evidence, rendered preview, export and deploy.
**How it works:** Brief -> Hydrogen plan -> agents (backend) -> artifact preview (desktop/mobile, versions) -> ZIP export -> one-click deploy with approval -> run report (trace, cost, eval score).
**Architecture:** Vanilla JS (ES modules, `public/app-js/`) + Node on Railway (Vercel optional) + Postgres; 10 specialist modules behind one clean WAIS front; GitHub push/PR + Pages deploy; skill loader (118-entry catalogue; orchestration registry: 21 cached/routed of 25 curated — 2 skipped, 2 manual-review, not routed; 1-2 loaded per step).
**Roadmap:** Internal orchestration depth, per-table Postgres, GitHub App auth. (Login gate `BEAST_ACCESS_KEY` is already ON.)
