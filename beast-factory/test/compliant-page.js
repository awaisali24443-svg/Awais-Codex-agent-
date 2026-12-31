// QA fixture shell that meets the full gate contract (WAIS component
// CSS, >=4 sections, tel:/WhatsApp/action bar, opening-hours text), so
// a test can isolate ONE defect in its own `sections` (blank menu,
// empty hours container, dialog script) without the ui/anti-slop/a11y
// blockers — which ui-supremacy/ui-p0 tests require at full strength —
// failing the fixture for unrelated reasons. Shell sections are
// populated and deliberately carry no menu/hours/location ids: those
// containers belong to the caller, so an empty one still blocks.
import { componentCss, selectDesign } from "../modules/templates/backend.js";

export function compliantShell({ title = "Shop", objective = "", sections = "", script = "" } = {}) {
  const css = componentCss(selectDesign(`${title} ${objective}`).tokens);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title>`
    + `<meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="description" content="${title} — open daily, call or WhatsApp to order">`
    + `<style>${css}</style></head><body id="top">`
    + `<header class="w-nav"><div class="w-wrap w-nav-in"><a class="w-logo" href="#top">${title}</a>`
    + `<nav><ul class="w-links"><li><a href="#services">Services</a></li><li><a href="#about">About</a></li></ul></nav></div></header>`
    + `<main><section class="w-hero"><div class="w-wrap"><h1 class="w-h1">${title}</h1>`
    + `<p class="w-lead">Fresh, friendly and open daily for families, students and travellers passing through the bazaar.</p>`
    + `<p><a class="w-btn" href="tel:+923001234567">Call now</a> `
    + `<a class="w-btn" href="https://wa.me/923001234567">WhatsApp order</a></p></div></section>`
    + sections
    + `<section class="w-section w-section--alt" id="services"><div class="w-wrap"><h2 class="w-h2">Services</h2>`
    + `<div class="w-grid"><article class="w-card"><h3 class="w-h3">Daily service</h3>`
    + `<p>Reliable daily service for walk-in customers, with honest prices and clean seating for families.</p></article>`
    + `<article class="w-card"><h3 class="w-h3">Takeaway</h3>`
    + `<p>Order ahead on WhatsApp and collect your parcel without waiting in line at the counter.</p></article></div></div></section>`
    + `<section class="w-section" id="about"><div class="w-wrap"><h2 class="w-h2">About us</h2>`
    + `<p>A family-run place in the main bazaar, serving the neighbourhood every day from morning to night `
    + `with fresh stock, fair dealing and a warm welcome for everyone who walks in.</p></div></section>`
    + `<section class="w-section w-section--alt" id="why"><div class="w-wrap"><h2 class="w-h2">Why visit</h2>`
    + `<p>Clean seating, quick service and prices written clearly — no surprises, just good value every day.</p></div></section>`
    + `</main><footer class="w-footer"><div class="w-wrap">${title}, Main Bazaar — open 8am to 10pm daily. `
    + `<a href="tel:+923001234567">Call +92 300 1234567</a></div></footer>`
    + `<nav class="w-actionbar" aria-label="Quick actions"><a class="w-ab-call" href="tel:+923001234567">Call</a>`
    + `<a href="https://maps.google.com/?q=Main+Bazaar">Directions</a>`
    + `<a href="https://wa.me/923001234567">WhatsApp</a></nav>`
    + (script ? `<script>${script}</script>` : "") + `</body></html>`;
}
