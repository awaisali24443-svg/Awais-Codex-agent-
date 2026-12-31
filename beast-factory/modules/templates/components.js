// WAIS original inline component CSS library (UI supremacy system).
// Injected into generation as a recipe: the model includes this CSS in
// the page <style> (adapting values to tokens) and builds with w-*
// classes. Original WAIS code — no template/framework code copied.
// Self-contained: system fonts, CSS gradients/SVG only, no external.
import { cssVariables } from "./tokens.js";

const BASE_CSS = `*{box-sizing:border-box;margin:0}html{scroll-behavior:smooth}body{font-family:var(--body);background:var(--bg);color:var(--ink);font-size:1.0625rem;line-height:1.65;-webkit-font-smoothing:antialiased}img,svg{max-width:100%;display:block}a{color:inherit}
.w-wrap{width:min(1160px,100% - 2*clamp(18px,5vw,48px));margin-inline:auto}
.w-section{padding-block:clamp(56px,10vw,104px)}.w-section--alt{background:var(--surface)}
.w-eyebrow{text-transform:uppercase;letter-spacing:.16em;font-size:.8rem;font-weight:700;color:var(--accent)}
.w-h1{font-family:var(--display);font-size:clamp(2.4rem,7vw,4.5rem);line-height:1.05;letter-spacing:-.02em}
.w-h2{font-family:var(--display);font-size:clamp(1.8rem,4.5vw,2.75rem);line-height:1.15;letter-spacing:-.015em;margin-bottom:14px}
.w-h3{font-size:clamp(1.2rem,2.5vw,1.5rem);line-height:1.3}
.w-lead{font-size:1.2rem;color:var(--muted);max-width:62ch}.w-muted{color:var(--muted)}
.w-nav{position:sticky;top:0;z-index:50;backdrop-filter:blur(14px);background:color-mix(in srgb,var(--bg) 86%,transparent);border-bottom:1px solid color-mix(in srgb,var(--ink) 10%,transparent)}
.w-nav-in{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:68px}
.w-logo{font-family:var(--display);font-weight:800;font-size:1.3rem;text-decoration:none}
.w-links{display:flex;gap:26px;list-style:none}.w-links a{text-decoration:none;font-weight:600;padding:10px 2px;position:relative}
.w-links a::after{content:"";position:absolute;left:0;bottom:4px;height:2px;width:0;background:var(--accent);transition:width 280ms cubic-bezier(.22,.8,.28,1)}
.w-links a:hover::after,.w-links a:focus-visible::after{width:100%}
.w-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:50px;padding:13px 26px;border-radius:999px;border:2px solid transparent;background:linear-gradient(135deg,var(--accent),var(--accent2));color:var(--accent-ink);font-weight:700;font-size:1rem;text-decoration:none;cursor:pointer;box-shadow:var(--shadow);transition:transform 160ms ease,box-shadow 280ms ease,filter 160ms ease}
.w-btn:hover{transform:translateY(-2px);filter:brightness(1.06)}.w-btn:active{transform:translateY(0)}
.w-btn--ghost{background:transparent;color:var(--ink);border-color:color-mix(in srgb,var(--ink) 28%,transparent);box-shadow:none}
.w-btn--ghost:hover{border-color:var(--accent);color:var(--accent)}
:focus-visible{outline:3px solid var(--accent2);outline-offset:3px;border-radius:6px}
.w-hero{position:relative;overflow:hidden;padding-block:clamp(64px,11vw,120px)}
.w-hero::before{content:"";position:absolute;inset:0;background:radial-gradient(60% 55% at 85% 8%,color-mix(in srgb,var(--accent2) 32%,transparent),transparent 70%),radial-gradient(50% 45% at 8% 90%,color-mix(in srgb,var(--accent) 26%,transparent),transparent 70%);pointer-events:none}
.w-hero>*{position:relative}.w-hero .w-lead{margin:20px 0 30px}
.w-cta-row{display:flex;flex-wrap:wrap;gap:14px;align-items:center}
.w-badge{display:inline-flex;gap:8px;align-items:center;padding:7px 14px;border-radius:999px;background:color-mix(in srgb,var(--accent) 13%,var(--surface));color:var(--accent);font-weight:700;font-size:.9rem}
.w-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(270px,100%),1fr));gap:22px;margin-top:36px}
.w-card{background:var(--surface);border:1px solid color-mix(in srgb,var(--ink) 8%,transparent);border-radius:var(--radius);padding:28px;box-shadow:var(--shadow);transition:transform 280ms cubic-bezier(.22,.8,.28,1),box-shadow 280ms ease}
.w-card:hover{transform:translateY(-5px)}
.w-icon{width:52px;height:52px;border-radius:14px;display:grid;place-items:center;font-size:1.5rem;background:linear-gradient(135deg,color-mix(in srgb,var(--accent) 18%,var(--surface)),color-mix(in srgb,var(--accent2) 22%,var(--surface)));margin-bottom:16px}
.w-price{font-family:var(--display);font-size:1.6rem;font-weight:800;color:var(--accent)}
.w-menu{list-style:none;margin-top:30px;display:grid;gap:0}
.w-menu li{display:flex;align-items:baseline;gap:14px;padding:16px 4px;border-bottom:1px dashed color-mix(in srgb,var(--ink) 18%,transparent);transition:background 160ms ease,padding-left 160ms ease}
.w-menu li:hover{background:color-mix(in srgb,var(--accent) 6%,transparent);padding-left:12px}
.w-menu .dots{flex:1;border-bottom:2px dotted color-mix(in srgb,var(--ink) 25%,transparent)}
.w-gallery{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:16px;margin-top:32px}
.w-tile{aspect-ratio:4/3;border-radius:var(--radius);overflow:hidden;position:relative;background:linear-gradient(140deg,var(--accent),var(--accent2));transition:transform 280ms ease}
.w-tile:hover{transform:scale(1.025)}.w-tile figcaption{position:absolute;inset:auto 0 0;padding:26px 16px 12px;color:#fff;font-weight:700;background:linear-gradient(transparent,rgba(0,0,0,.55))}
.w-form{display:grid;gap:16px;background:var(--surface);padding:30px;border-radius:var(--radius);box-shadow:var(--shadow)}
.w-field{display:grid;gap:7px}.w-field label{font-weight:700;font-size:.95rem}
.w-input{min-height:50px;padding:12px 15px;border:1.5px solid color-mix(in srgb,var(--ink) 22%,transparent);border-radius:12px;background:var(--bg);color:var(--ink);font:inherit;width:100%;transition:border-color 160ms ease,box-shadow 160ms ease}
.w-input:focus{border-color:var(--accent);box-shadow:0 0 0 4px color-mix(in srgb,var(--accent) 20%,transparent);outline:none}
.w-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(180px,100%),1fr));gap:18px}
.w-stat{background:var(--surface);border-radius:var(--radius);padding:22px;box-shadow:var(--shadow)}
.w-stat b{font-size:2rem;font-family:var(--display);color:var(--accent);display:block;line-height:1.1}
.w-table-wrap{overflow-x:auto;border-radius:var(--radius);box-shadow:var(--shadow);background:var(--surface)}
.w-table{width:100%;border-collapse:collapse;min-width:560px}
.w-table th,.w-table td{padding:14px 16px;text-align:left;border-bottom:1px solid color-mix(in srgb,var(--ink) 9%,transparent)}
.w-table th{font-size:.85rem;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.w-table tbody tr{transition:background 140ms ease}.w-table tbody tr:hover{background:color-mix(in srgb,var(--accent) 6%,transparent)}
.w-pill{display:inline-block;padding:4px 12px;border-radius:999px;font-size:.85rem;font-weight:700;background:color-mix(in srgb,var(--accent) 15%,var(--surface));color:var(--accent)}
.w-footer{background:var(--ink);color:var(--bg);padding-block:52px 30px;margin-top:0}
.w-footer a{color:inherit}.w-footer-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:30px}
.w-reveal{animation:w-rise 520ms cubic-bezier(.22,.8,.28,1) both}
@keyframes w-rise{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:none}}
.w-review{background:var(--surface);border-radius:var(--radius);padding:26px;box-shadow:var(--shadow)}.w-review blockquote{font-size:1.08rem;line-height:1.6}.w-review figcaption{margin-top:14px;font-weight:700}.w-review .src{color:var(--muted);font-weight:600;font-size:.9rem}
.w-hours{width:100%;border-collapse:collapse}.w-hours td{padding:10px 4px;border-bottom:1px solid color-mix(in srgb,var(--ink) 9%,transparent)}.w-hours td:last-child{text-align:right;font-weight:700}
.w-actionbar{display:none}
@media(max-width:760px){.w-actionbar{display:grid;grid-template-columns:1fr 1fr 1fr;position:fixed;left:0;right:0;bottom:0;z-index:60;background:var(--surface);border-top:1px solid color-mix(in srgb,var(--ink) 12%,transparent);box-shadow:0 -8px 28px rgba(0,0,0,.16);padding-bottom:env(safe-area-inset-bottom)}.w-actionbar a{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;min-height:60px;text-decoration:none;font-weight:800;font-size:.92rem;color:var(--ink)}.w-actionbar a:active{background:color-mix(in srgb,var(--accent) 12%,transparent)}.w-actionbar .w-ab-call{background:linear-gradient(135deg,var(--accent),var(--accent2));color:var(--accent-ink)}body{padding-bottom:64px}}
@media(max-width:640px){.w-links{display:none}.w-hero{padding-block:52px 60px}.w-btn{width:100%}.w-cta-row .w-btn{flex:1 1 100%}.w-form{padding:22px}}
@media(prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important;scroll-behavior:auto!important}}`;

export function componentCss(tokens) {
  return cssVariables(tokens) + "\n" + BASE_CSS;
}
// Prompt recipe: strict UI contract + the library itself. The model must
// ship this CSS (values may adapt to tokens) and build sections with
// w-* classes — plain unstyled sections are a QA blocker, not a style.
export function componentRecipe(sel) {
  if (!sel?.tokens) return "";
  return [
    "UI SUPREMACY CONTRACT (no compromise — weak UI fails QA and is sent back):",
    "1. Include the WAIS component CSS below verbatim in your inline <style> (token values already set for this business), then add only small page-specific rules. Build every section with w-* classes: w-nav, w-hero, w-section/w-section--alt alternating, w-grid+w-card, w-menu, w-gallery+w-tile, w-form+w-field+w-input, w-stats/w-table for dashboards, w-footer. No plain unstyled section, no default browser look anywhere.",
    "2. Visual hierarchy: one w-h1 with a benefit-led headline (not just the business name), w-eyebrow labels, w-lead subcopy, w-badge trust signal, primary CTA above the fold + repeated after menu/services and before footer. Alternate section backgrounds; generous section padding; cards with w-icon (inline SVG or emoji-free glyph) + title + 2-line copy + price/action where relevant.",
    "3. Imagery without external files: layered CSS gradients (hero ::before is built in), inline SVG illustrations/patterns, gradient w-tile gallery with captions. Never empty grey boxes, never broken <img>, never external image URLs.",
    "4. Micro-interactions: hover lift on cards/buttons, nav underline, menu-row hover, tile zoom, input focus ring, w-reveal on hero/section heads. Every button/link does something real (tel:, wa.me with prefilled text, #section anchor, validated form with success state).",
    "5. Accessibility + mobile: viewport meta, semantic header/nav/main/section/footer, label on every input, alt/aria where needed, contrast-safe text (muted only for secondary copy, never body text on accent), tap targets >=48px, 390px first — no horizontal scroll, nav collapses, CTAs full-width on phone. Dark mode works via tokens (prefers-color-scheme) — do not hardcode white/black backgrounds that break it.",
    "6. Mobile sticky action bar (local businesses — coffee/bakery/clinic/restaurant/salon/shop; skip for dashboards): end <body> with <nav class=\"w-actionbar\" aria-label=\"Quick actions\"><a class=\"w-ab-call\" href=\"tel:+92...\">Call</a><a href=\"GOOGLE-MAPS-SEARCH-URL-FOR-NAME+AREA\">Directions</a><a href=\"wa.me/92...?text=...\">WhatsApp</a></nav> using the REAL phone/address from the brief. It is fixed bottom on phones only (CSS built in) — missing bar or missing tel:/hours on a local page is a QA blocker.",
    "7. Anti-slop bans (QA blockers): no purple-blue gradient, no glass cards on blobs, no emoji in headings/icons/feature cards (inline SVG only), no fake testimonials or invented ratings/stats, no dead href=\"#\" links (every anchor id must exist), exactly one <h1>, alt on every <img>, no vague copy (elevate/seamless/unlock) — specific items, prices, neighbourhood, owner name instead.",
    "8. Real content only: actual menu/services with prices, hours, timings from the brief; if a fact is missing write a plausible clearly-generic line, never lorem ipsum, never 'Your text here', never invented phone numbers.",
    "WAIS COMPONENT CSS (include verbatim):",
    componentCss(sel.tokens),
  ].join("\n");
}
