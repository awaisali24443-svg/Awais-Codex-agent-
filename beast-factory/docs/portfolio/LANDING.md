# WAIS Studio
**Problem:** One person building client SaaS needs a whole team — planning, code, QA, design, deploy — without hiring one.
**Demo:** Give one task. Hydrogen plans it, specialist agents execute with selected skills, result arrives with evidence, rendered preview, export and deploy.
**How it works:** Brief -> Hydrogen plan -> agents (backend) -> artifact preview (desktop/mobile, versions) -> ZIP export -> one-click deploy with approval -> run report (trace, cost, eval score).
**Architecture:** Vanilla JS + serverless + Neon Postgres; 10 specialist modules behind one clean WAIS front; GitHub push/PR + Pages deploy; skill loader (118 catalogue + 21 orchestration skills, 1-2 loaded per step).
**Roadmap:** Internal orchestration depth, per-table Postgres, GitHub App auth, owner-handled login/security.
