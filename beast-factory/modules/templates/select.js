// Template/design selection for generation. Deterministic, no network:
// business-type keywords -> catalog category -> curated metadata entries +
// WAIS design tokens -> compact prompt recipe. Metadata only; the model
// writes ORIGINAL code, never copies a template.
import { TEMPLATE_INDEX, CATALOG_TOTAL } from "./index-data.js";
import { tokensForCategory } from "./tokens.js";
import { componentRecipe } from "./components.js";
import { recipeForCategory, formatRecipe } from "./recipes.js";
import { wantsLightStream, formatLightStreamGuidance } from "./light-stream.js";
import { wantsHeroObject, formatHeroObjectGuidance } from "./hero-object.js";
import { wantsEffects, pickEffects, formatEffectsGuidance } from "./effects.js";
import { wantsShowcase, formatShowcaseGuidance } from "./showcase.js";
import { paletteForCategory, formatPaletteGuidance } from "./palettes.js";
import { formatFundamentalsGuidance } from "./fundamentals.js";
import { formatStockGuidance } from "./stock.js";
import { motionProfileFor, formatMotionGuidance } from "./motion.js";
import { wantsDashboard, formatDashboardGuidance } from "./dashboard.js";
import { copyForCategory, formatCopyGuidance } from "./copy.js";
import { wantsEcommerce, formatEcommerceGuidance } from "./ecommerce.js";
import { typographyForCategory, detectScript, formatTypographyGuidance } from "./typography.js";
import { wantsForms, FORM_CATEGORIES, formatFormsGuidance } from "./forms.js";
import { wantsMenu, wantsPricingTiers, formatPricingMenuGuidance } from "./pricing-menu.js";
import { SCHEMA_TYPES, formatSeoGuidance } from "./seo.js";
import { wantsGallery, formatGalleryGuidance } from "./gallery.js";

// Ordered: first match wins, specific before generic.
const RULES = [
  [/dashboard|admin panel|crm|inventory|crud|orders? (list|app|dashboard|management)|manage.*orders/, "dashboard-crud"],
  [/bakery|baker|bread|cake|pastry/, "bakery"],
  [/coffee|cafe|caf[eé]|chai|tea house|restaurant|biryani|pizza|burger|food|kitchen|dhaba/, "restaurant-cafe"],
  [/dental|dentist|clinic|doctor|hospital|medical|pharmacy|health/, "clinic"],
  [/salon|barber|spa|beauty|makeup/, "salon"],
  [/gym|fitness|yoga|trainer/, "fitness"],
  [/shop|store|e-?commerce|products?|boutique|retail/, "ecommerce"],
  [/real estate|property|rent|apartment|hotel|travel|tour/, "real-estate"],
  [/school|academy|course|tutor|education|institute|coaching/, "education"],
  [/law|legal|lawyer|advocate/, "legal"],
  [/agency|marketing|portfolio|freelanc/, "agency"],
  [/plumb|electric|repair|cleaning|home service|mechanic|workshop|auto/, "home-services"],
  [/saas|software|app landing|startup|landing page/, "landing-saas"],
  [/book|appointment|reservation/, "booking"],
];
const FALLBACK_SECTIONS = {
  "restaurant-cafe": "hero,menu,about,gallery,hours,contact",
  bakery: "hero,products,about,order-form,hours,contact",
  clinic: "hero,services,doctor-timings,appointment-form,faq,contact",
  "dashboard-crud": "sidebar,stats,table,add-edit-form,totals",
  ecommerce: "hero,products,features,reviews,faq,contact",
};
export function detectCategory(text = "") {
  const t = String(text).toLowerCase();
  for (const [re, cat] of RULES) if (re.test(t)) return cat;
  return "landing-saas";
}
const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0; return h; };
// Pick up to 3 references from the category (deterministic rotation by
// objective hash so repeat tasks vary), preferring entries with sections.
export function selectDesign(objective = "", clientBusiness = "") {
  const category = detectCategory(`${clientBusiness} ${objective}`);
  const pool = TEMPLATE_INDEX.filter((r) => r[2] === category);
  const usable = pool.length ? pool : TEMPLATE_INDEX.filter((r) => r[2] === "landing-saas");
  const start = usable.length ? hash(String(objective)) % usable.length : 0;
  const refs = [0, 1, 2].map((k) => usable[(start + k) % usable.length]).filter(Boolean)
    .map(([id, name, , source, tags, sections]) => ({ id, name, source, tags, sections }));
  const sections = refs.find((r) => r.sections)?.sections || FALLBACK_SECTIONS[category] || "hero,features,about,faq,contact";
  const recipe = recipeForCategory(category); const objectiveText = String(objective);
  const brief = `${clientBusiness} ${objective}`;
  const dashboard = category === "dashboard-crud" || wantsDashboard(brief);
  const showcase = !dashboard && wantsShowcase(brief);
  const heroObject = !dashboard && wantsHeroObject(brief), lightStream = !dashboard && wantsLightStream(brief);
  // Performance guard: dashboard/showcase stand alone (calm, dense);
  // a hero/light-stream page gets at most 1 effect; others max 2.
  const effects = dashboard || showcase ? [] : pickEffects(brief, heroObject || lightStream ? 1 : 2);
  const palette = paletteForCategory(category, brief);
  const ecommerce = category === "ecommerce" || wantsEcommerce(brief);
  const forms = !dashboard && (FORM_CATEGORIES.includes(category) || wantsForms(brief));
  const pricingMenu = !dashboard && (wantsMenu(brief, category) || wantsPricingTiers(brief, category));
  const gallery = !dashboard && wantsGallery(brief, category);
  const motion = motionProfileFor(category, brief);
  const typography = { pairing: typographyForCategory(category), script: detectScript(brief) };
  return { category, refs, sections: recipe?.sections || sections, tokens: tokensForCategory(category), recipe, objective: objectiveText, brief, dashboard, lightStream, heroObject, showcase, effects, palette, motion, copy: copyForCategory(category), ecommerce, forms, gallery, pricingMenu, typography, seo: { schemaType: category in SCHEMA_TYPES ? SCHEMA_TYPES[category] : "LocalBusiness" }, catalogTotal: CATALOG_TOTAL };
}
export function formatDesignGuidance(sel) {
  if (!sel) return "";
  const p = sel.tokens.palette;
  return [
    `DESIGN RECIPE (WAIS template system, ${sel.catalogTotal} verified references; category: ${sel.category}):`,
    `Reference patterns (metadata only — write ORIGINAL code, do not copy any template): ${sel.refs.map((r) => `${r.name} [${r.source}${r.tags ? "; " + r.tags : ""}]`).join(" | ")}`,
    `Section order recipe: ${sel.sections.split(",").join(" → ")}. Adapt to the brief; drop sections the brief does not need.`,
    `Design tokens (use as CSS variables in your inline <style>): --bg:${p.bg}; --surface:${p.surface}; --ink:${p.ink}; --muted:${p.muted}; --accent:${p.accent}; --accent-ink:${p.accentInk}; --radius:${sel.tokens.radius}; --shadow:${sel.tokens.shadow}; display font: ${sel.tokens.display}; body font: ${sel.tokens.body}.`,
    `Quality bar: mobile-first (390px no horizontal scroll), sticky header, clear CTA above the fold, real prices/hours/contact from the brief (never invent phone numbers), accessible contrast, buttons that do something (tel:/wa.me/form validation), self-contained single file with inline CSS/JS only — no CDN, no external fonts/images.`,
    formatPaletteGuidance(sel.palette),
    formatStockGuidance(sel.category),
    formatFundamentalsGuidance(),
    formatMotionGuidance(sel.category, sel.brief || sel.objective),
    formatCopyGuidance(sel.category),
    formatTypographyGuidance(sel.category, sel.brief || sel.objective),
    formatSeoGuidance(sel.category),
    formatRecipe(sel.recipe, sel.objective || sel.category),
    componentRecipe(sel),
    sel.dashboard ? formatDashboardGuidance()
      : sel.showcase ? formatShowcaseGuidance()
      : sel.heroObject && !/\b(dark|agency|neon|light[- ]?stream)\b/i.test(sel.objective) ? formatHeroObjectGuidance(sel.objective)
      : sel.lightStream ? formatLightStreamGuidance() : "",
    sel.ecommerce ? formatEcommerceGuidance() : "",
    sel.forms ? formatFormsGuidance(sel.category) : "",
    sel.pricingMenu ? formatPricingMenuGuidance(sel.category) : "",
    sel.gallery ? formatGalleryGuidance() : "",
    sel.effects?.length ? formatEffectsGuidance(sel.brief || sel.objective, sel.effects.length) : "",
  ].filter(Boolean).join("\n");
}
