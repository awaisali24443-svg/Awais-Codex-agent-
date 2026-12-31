# Architecture (short)
Front: greeting + composer + result stream (Studio/Projects/Settings API keys).
Backend modules: planner (Hydrogen ladder), workers, evidence/artifacts, preview-deploy, evals, github, skill-loader, reliability (caps/idempotency/events), storage (Postgres via `DATABASE_URL`, JSON fallback). Front entry `public/app-js/main.js`; live host Railway, login gate `BEAST_ACCESS_KEY` ON.
Flow: task -> plan -> lead specialist -> evidence + artifact bodies -> preview/export/deploy -> report.
