// Mock landing page (tests/demo ONLY, always labelled [MOCK]).
// The simulated model must meet the same QA contract as a real one:
// WAIS component CSS, populated menu/hours/location sections, tel: +
// WhatsApp actions and the mobile action bar. The old unstyled stub
// failed the ui/anti-slop gates on every run, so gate repair dispatched
// a repair step whose mock page was identical — a loop that could only
// end blocked. A compliant mock lets orchestration converge in mock
// mode while the gates stay at full strength for real pages.
import { componentCss } from "../templates/components.js";
import { selectDesign } from "../templates/select.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

export function mockPage(mission = {}) {
  const title = esc(mission.title || "Mock page");
  const objective = esc(mission.objective || "");
  const css = componentCss(selectDesign(`${mission.title || ""} ${mission.objective || ""}`).tokens);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<title>${title}</title><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="description" content="${objective.slice(0, 150)}"><style>${css}</style></head>`
    + `<body id="top"><header class="w-nav"><div class="w-wrap w-nav-in">`
    + `<a class="w-logo" href="#top">${title}</a>`
    + `<nav><ul class="w-links"><li><a href="#menu">Menu</a></li><li><a href="#services">Services</a></li>`
    + `<li><a href="#hours">Hours</a></li><li><a href="#location">Visit</a></li></ul></nav></div></header>`
    + `<main><section class="w-hero"><div class="w-wrap"><p class="w-eyebrow">[MOCK] simulated output — no model was called</p>`
    + `<h1 class="w-h1">${title}</h1><p class="w-lead">[MOCK] ${objective}</p>`
    + `<p><a class="w-btn" href="tel:+923001234567">Call now</a> `
    + `<a class="w-btn" href="https://wa.me/923001234567">WhatsApp order</a></p></div></section>`
    + `<section class="w-section" id="menu"><div class="w-wrap"><h2 class="w-h2">Menu</h2>`
    + `<ul class="w-menu"><li><span>Signature item</span><span class="dots"></span><b>Rs 350</b></li>`
    + `<li><span>Classic item</span><span class="dots"></span><b>Rs 250</b></li>`
    + `<li><span>Family item</span><span class="dots"></span><b>Rs 650</b></li></ul></div></section>`
    + `<section class="w-section w-section--alt" id="services"><div class="w-wrap"><h2 class="w-h2">Services</h2>`
    + `<div class="w-grid"><article class="w-card"><h3 class="w-h3">Daily service</h3>`
    + `<p>Fresh, reliable service every day for walk-in customers and families.</p></article>`
    + `<article class="w-card"><h3 class="w-h3">Takeaway</h3>`
    + `<p>Order ahead on WhatsApp and collect without waiting in line.</p></article>`
    + `<article class="w-card"><h3 class="w-h3">Family seating</h3>`
    + `<p>Clean family seating with honest prices and friendly staff.</p></article></div></div></section>`
    + `<section class="w-section" id="hours"><div class="w-wrap"><h2 class="w-h2">Opening hours</h2>`
    + `<p>Open 8am to 10pm daily, seven days a week.</p></div></section>`
    + `<section class="w-section w-section--alt" id="location"><div class="w-wrap"><h2 class="w-h2">Visit us</h2>`
    + `<p>Main Bazaar Road, near the central market — walk-ins welcome all day.</p>`
    + `<p><a href="tel:+923001234567">Call +92 300 1234567</a></p></div></section></main>`
    + `<footer class="w-footer"><div class="w-wrap">${title} — open 8am to 10pm daily. [MOCK]</div></footer>`
    + `<nav class="w-actionbar" aria-label="Quick actions"><a class="w-ab-call" href="tel:+923001234567">Call</a>`
    + `<a href="https://maps.google.com/?q=Main+Bazaar">Directions</a>`
    + `<a href="https://wa.me/923001234567">WhatsApp</a></nav></body></html>`;
}
