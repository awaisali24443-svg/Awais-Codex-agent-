// Planner — UI descriptor. Live controller stays public/app-js/main.js (plan shown
// on the mission card / result stream). Served at /modules/planner/ui.js
// for future extraction.
export const UI = { module: "planner", surface: "mission plan in public/app-js/main.js", controller: "public/app-js/main.js",
  states: ["hydrogen", "helium", "flash-lite-3-5", "structured-fallback", "mock"] };
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
export const renderPlan = (plan) => !plan ? "" :
  `<section class="plan"><p class="plan-summary">${esc(plan.summary)}</p>` +
  `<ol class="plan-steps">${(plan.steps || []).map((s) =>
    `<li><strong>${esc(s.n)}. ${esc(s.title)}</strong> <span class="badge">${esc(s.owner)}</span><p>${esc(s.detail)}</p><p class="plan-check">Check: ${esc(s.check)}</p></li>`).join("")}</ol>` +
  ((plan.checks || []).length ? `<ul class="plan-checks">${plan.checks.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>` : "") +
  `</section>`;
export default UI;
