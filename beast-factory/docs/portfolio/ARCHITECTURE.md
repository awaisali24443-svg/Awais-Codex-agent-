# Architecture (short)
Front: greeting + composer + result stream (Studio/Projects/Settings API keys).
Backend modules: planner (Hydrogen ladder), workers, evidence/artifacts, preview-deploy, evals, github, skill-loader, reliability (caps/idempotency/events), storage (Neon whole-document).
Flow: task -> plan -> lead specialist -> evidence + artifact bodies -> preview/export/deploy -> report.
