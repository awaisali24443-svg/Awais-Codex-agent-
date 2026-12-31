// Architect Factory — UI descriptors. Live controller stays public/app-js/main.js
// (ESM cutover deferred, owner review); these render role callouts and are
// served at /modules/factories/architect/ui.js for future extraction.
import FACTORY from "./data.js";
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
export const UI = { module: "factories/architect", slug: FACTORY.slug, icon: FACTORY.icon, lane: FACTORY.lane, controller: "public/app-js/main.js" };
export const renderHeader = () => `<header class="factory-header" data-factory="${FACTORY.slug}"><span class="factory-icon">${esc(FACTORY.icon)}</span><h2>${esc(FACTORY.name)}</h2><p>${esc(FACTORY.title)}</p></header>`;
export const renderPanel = () => `<section class="factory-panel" data-factory="${FACTORY.slug}"><p class="factory-role">${esc(FACTORY.contract)}</p><ul>${FACTORY.rules.map((r) => `<li>${esc(r)}</li>`).join("")}</ul></section>`;
export default UI;
