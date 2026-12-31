# Case study: WAIS Studio
Built: personal agent studio — 10 specialists, Hydrogen planner on every task, backend skills, GitHub push/PR, clean WAIS-only front.
What broke: preview showed summary prose instead of the rendered page; downloaded index.html was an 896-byte summary stub; build tasks sometimes produced PRD only; no deploy button/live URL.
What was fixed (2026-12-28 sprint): artifact content stored separately from summary (summary-only flagged, never served as file), sandboxed rendered preview + shareable /preview link, correct full-file export + ZIP bundle, deploy with approval to GitHub Pages (no fake URL without token), intent router (build->Code, research->Research, planning->PRD), max-3-questions fuzzy handling, trace/cost/eval report.
Metrics: test suite 282 baseline at sprint time (2026-12-28; baseline 488 on 2026-12-31 before that day's fix batches — see STRATEGY); preview acceptance test renders a GTA 6 landing artifact visually.
