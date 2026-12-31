// Vertical design recipes (P0 research roadmap): explicit, opinionated
// presets for the four core WAIS verticals — palette variants, font
// pair, hero variant, section order, CTA, proof block, imagery and
// must-have local facts. Deterministic rotation by objective hash so
// repeat tasks vary palette/hero without inventing a new system.
// Original WAIS values; system font stacks only (self-contained file).
const SERIF = "Georgia,'Iowan Old Style','Times New Roman',serif";
const SANS = "system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const HUMANIST = "'Segoe UI',system-ui,-apple-system,Roboto,Helvetica,Arial,sans-serif";
const MONO = "ui-monospace,'SF Mono',Menlo,Consolas,monospace";

export const VERTICAL_RECIPES = {
  coffee: {
    id: "coffee", categories: ["restaurant-cafe", "food"],
    palettes: [
      { name: "espresso-cream", bg: "#fdf8f1", surface: "#ffffff", ink: "#2b1a10", accent: "#b4551f", accent2: "#d97706" },
      { name: "roast-terracotta", bg: "#faf3ea", surface: "#fffdf9", ink: "#331d12", accent: "#9a3d16", accent2: "#c97b3d" },
      { name: "matcha-cream", bg: "#f7f6ec", surface: "#ffffff", ink: "#26301c", accent: "#5c7031", accent2: "#b4551f" },
    ],
    fontPair: { display: SERIF, body: HUMANIST, note: "warm serif display + humanist sans (Fraunces/Nunito feel, system stacks)" },
    hero: "split hero: benefit headline + hours badge + Call/WhatsApp CTA left, layered gradient/SVG cup illustration or real photo right",
    sections: "hero,menu,story,gallery,reviews,hours-location,contact",
    cta: "Call to order + WhatsApp order (tel:/wa.me), repeated after menu",
    proof: "real reviews near CTA with reviewer name + source; rating only if supplied",
    imagery: "real shop/cup/menu-board photos first; else warm gradient tiles + inline SVG steam/cup pattern, never stock people",
    mustHave: ["menu with prices (HTML, not image)", "opening hours", "tap-to-call phone", "address/directions", "mobile sticky Call/Directions/WhatsApp bar"],
  },
  bakery: {
    id: "bakery", categories: ["bakery"],
    palettes: [
      { name: "butter-ink", bg: "#fdf9ee", surface: "#ffffff", ink: "#2e2410", accent: "#b45309", accent2: "#d97706" },
      { name: "rose-cream", bg: "#fdf4f2", surface: "#ffffff", ink: "#3a1f24", accent: "#b04a6e", accent2: "#e08a4c" },
      { name: "pistachio-cream", bg: "#f6f8ee", surface: "#ffffff", ink: "#26301c", accent: "#687c2e", accent2: "#c27803" },
    ],
    fontPair: { display: SERIF, body: HUMANIST, note: "soft serif display + friendly sans (Young Serif/Karla feel, system stacks)" },
    hero: "centred hero: fresh-today badge, big serif headline, order CTA, product tile row under the fold line",
    sections: "hero,products,custom-cakes,about,reviews,order-form,hours-location",
    cta: "Order on WhatsApp + order form wired to backend records",
    proof: "real customer reviews + 'baked fresh daily at <time>' only if supplied",
    imagery: "real product photos first; else gradient tiles with SVG wheat/cake line icons, price on every tile",
    mustHave: ["products with prices + sizes", "custom-cake lead time", "order form/WhatsApp", "hours + address", "mobile sticky Call/Directions/WhatsApp bar"],
  },
  clinic: {
    id: "clinic", categories: ["clinic", "health"],
    palettes: [
      { name: "calm-teal", bg: "#f4f9f8", surface: "#ffffff", ink: "#12312e", accent: "#0e7c6b", accent2: "#14b8a6" },
      { name: "trust-navy", bg: "#f4f7fb", surface: "#ffffff", ink: "#16283e", accent: "#1d5fa8", accent2: "#0e7c6b" },
      { name: "soft-sage", bg: "#f5f8f4", surface: "#ffffff", ink: "#1e2e22", accent: "#3e7a4e", accent2: "#0e7c6b" },
    ],
    fontPair: { display: HUMANIST, body: HUMANIST, note: "high-legibility sans everywhere, larger base type (Lexend/Atkinson feel, system stacks)" },
    hero: "trust hero: condition/service headline, doctor credentials line, Book appointment + Call CTA, timings badge",
    sections: "hero,services,doctors,appointment-form,reviews,faq,hours-location",
    cta: "Book appointment (form to backend records) + tap-to-call",
    proof: "doctor name/qualification/timings verbatim from brief; real patient reviews with source, never invented",
    imagery: "real clinic/doctor photos first; else calm gradient + SVG cross/leaf pattern, never stock 'team' people",
    mustHave: ["services with fee or 'fee on visit'", "doctor timings per day", "appointment form with phone validation", "address/directions", "mobile sticky Call/Directions/WhatsApp bar", "high contrast, 48px+ targets"],
  },
  dashboard: {
    id: "dashboard", categories: ["dashboard-crud", "dashboard"],
    palettes: [
      { name: "slate-blue", bg: "#eef1f6", surface: "#ffffff", ink: "#16202e", accent: "#2563eb", accent2: "#0ea5e9" },
      { name: "ink-teal", bg: "#edf2f2", surface: "#ffffff", ink: "#14272a", accent: "#0e7c6b", accent2: "#2563eb" },
      { name: "graphite-amber", bg: "#f2f0eb", surface: "#ffffff", ink: "#26221a", accent: "#b45309", accent2: "#2563eb" },
    ],
    fontPair: { display: SANS, body: SANS, note: `geometric-feel sans + ${MONO} for numbers/totals (tabular)` },
    hero: "no marketing hero: app shell — sidebar/topbar, stat cards row, then data table",
    sections: "app-shell,stats,table,add-edit-form,totals",
    cta: "primary Add button + row Edit/Delete; totals always visible",
    proof: "real record counts/totals computed from data, empty state with next action",
    imagery: "no decorative imagery; status pills, inline SVG icons, chart bars via CSS only",
    mustHave: ["add/edit/delete working", "auto-updating total", "search/filter", "empty + error states", "390px table scrolls inside its wrap, page never scrolls sideways"],
  },
};
const BY_CATEGORY = {};
for (const r of Object.values(VERTICAL_RECIPES)) for (const c of r.categories) BY_CATEGORY[c] = r;
export const recipeForCategory = (category) => BY_CATEGORY[category] || null;
const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h; };
// Deterministic palette variant for this objective (choice without chaos).
export function pickPalette(recipe, objective = "") {
  if (!recipe) return null;
  return recipe.palettes[hash(String(objective)) % recipe.palettes.length];
}
export function formatRecipe(recipe, objective = "") {
  if (!recipe) return "";
  const p = pickPalette(recipe, objective);
  return [
    `VERTICAL RECIPE — ${recipe.id} (follow exactly; this is the anti-generic preset):`,
    `Palette variant "${p.name}": --bg:${p.bg}; --surface:${p.surface}; --ink:${p.ink}; --accent:${p.accent}; --accent2:${p.accent2} (override token values with these; keep dark-mode block).`,
    `Font pair: display ${recipe.fontPair.display}; body ${recipe.fontPair.body} — ${recipe.fontPair.note}.`,
    `Hero variant: ${recipe.hero}.`,
    `Section order: ${recipe.sections.split(",").join(" → ")}.`,
    `CTA: ${recipe.cta}. Proof block: ${recipe.proof}.`,
    `Imagery: ${recipe.imagery}.`,
    `Must-have (QA blockers if missing): ${recipe.mustHave.join("; ")}.`,
  ].join("\n");
}
