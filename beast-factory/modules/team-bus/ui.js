// Team Bus — UI descriptor. Live controller stays public/app-js/main.js (#teamCard:
// working/waiting/blocked/idle per factory, service requests, who helped
// whom). Served at /modules/team-bus/ui.js for future extraction.
export const UI = { module: "team-bus", surface: "#teamCard in public/app-js/main.js", controller: "public/app-js/main.js",
  states: ["working", "waiting", "blocked", "idle"] };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
export const renderTeamStatus = (status = []) =>
  `<section class="team-status">${status.map((f) =>
    `<div class="team-factory" data-factory="${esc(f.slug)}"><strong>${esc(f.name)}</strong> <span class="badge">${esc(f.state)}</span></div>`).join("")}</section>`;
export default UI;
