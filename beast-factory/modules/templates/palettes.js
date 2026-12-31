// Fruit colour palettes (owner-sent colour-analysis reel, approx hex).
// Pattern/principle only — no design copied. Every palette follows one
// rule: hero (saturated accent/CTA) + tint (soft surface) + near-white
// (page background) + dark anchor (body text is ALWAYS the darkest
// colour, never the hero). Deterministic, no network.
export const FRUIT_PALETTES = [
  { id: "strawberry", name: "Strawberry", hero: "#CF0D33", tint: "#FF93A4", nearWhite: "#FFFAF0", dark: "#2D5A27",
    mood: "fresh, sweet, appetising", fits: ["bakery", "cafe", "dessert", "beauty"] },
  { id: "grapes", name: "Grapes", hero: "#44085C", tint: "#8E34B3", nearWhite: "#F3EBFE", dark: "#44085C", lilac: "#EFC9FF",
    mood: "rich, premium, evening", fits: ["salon", "beauty", "agency", "saas"] },
  { id: "lemon", name: "Lemon", hero: "#FED900", tint: "#FCE7A7", nearWhite: "#FFFBEA", dark: "#33691E", chestnut: "#744D34",
    mood: "bright, energetic, sunny", fits: ["fitness", "education", "juice", "home-services"] },
  { id: "passion", name: "Passion fruit", hero: "#4B0D6E", tint: "#F5D328", nearWhite: "#FBF5E0", dark: "#2A1508",
    mood: "bold, exotic, high-contrast", fits: ["ecommerce", "agency", "travel", "landing"] },
  { id: "peach", name: "Peach", hero: "#FF521C", tint: "#FFAB70", nearWhite: "#FFF4E2", dark: "#5D4037",
    mood: "warm, friendly, hungry", fits: ["restaurant", "cafe", "bakery", "booking"] },
];
// Lemon nearWhite is derived (butter tint lightened) — the reel gave
// yellow/butter/olive/chestnut; page bg must stay near-white for text.
// Grapes: hero violet doubles as dark anchor (darkest of the set);
// lilac is the extra soft tint. Passion: gold is the tint/accent-2,
// aubergine the hero, umber the dark anchor.

// Trade palettes (Ben Knell reel, colour names -> WAIS hex values,
// not sampled): same hero+tint+near-white+dark rule, accent2 = the
// trade's pop colour, used sparingly (badges, icons, one CTA edge).
export const TRADE_PALETTES = [
  { id: "landscaping", name: "Landscaping (forest+sandstone+lime)", hero: "#1E4D2B", tint: "#D9C7A7", nearWhite: "#FAF6EE", dark: "#14261A", accent2: "#A3E635",
    mood: "grounded, premium outdoor", fits: ["landscaping", "garden", "outdoor"] },
  { id: "home-builders", name: "Home builders (gold+cream+orange)", hero: "#B8860B", tint: "#F3E2B8", nearWhite: "#FFF8E7", dark: "#3A2A12", accent2: "#FF7A1A",
    mood: "trusted, warm, established", fits: ["construction", "builder", "renovation"] },
  { id: "car-detailing", name: "Car detailing (navy+silver+violet)", hero: "#0B1D3A", tint: "#C0C8D4", nearWhite: "#F4F6FA", dark: "#071224", accent2: "#7C3AED",
    mood: "dark, precise, high-gloss", fits: ["car detailing", "auto", "showroom"] },
  { id: "pilates", name: "Pilates (burgundy+warm white+hot pink)", hero: "#6E1423", tint: "#F6D9DE", nearWhite: "#FFF9F2", dark: "#38101A", accent2: "#FF2E88",
    mood: "elegant, feminine, energetic", fits: ["pilates", "yoga", "studio"] },
];
const TRADE_RULES = [
  [/landscap|garden| lawn|outdoor living|tree service/, "landscaping"],
  [/home builder|construction|renovation|remodel|contractor|builders?\b/, "home-builders"],
  [/car detail|auto detail|detailing|car wash|valeting/, "car-detailing"],
  [/pilates/, "pilates"],
];
export function tradePaletteFor(brief = "") {
  const t = String(brief).toLowerCase();
  for (const [re, id] of TRADE_RULES) if (re.test(t)) return TRADE_PALETTES.find((p) => p.id === id);
  return null;
}
// Category -> palette. Trust-critical verticals (clinic/legal/
// dashboard) get NO fruit palette — saturated fruit colour undermines
// them; they keep their token palette.
const CATEGORY_PALETTE = {
  bakery: "strawberry", "restaurant-cafe": "peach", salon: "grapes",
  fitness: "lemon", ecommerce: "passion", "real-estate": "peach",
  education: "lemon", agency: "passion", "landing-saas": "grapes",
  booking: "peach", "home-services": "lemon",
  clinic: null, legal: null, "dashboard-crud": null,
};
const NAMED = /\b(strawberry|grapes?|lemon|passion ?fruit|peach)\b/i;
export function paletteById(id) {
  return FRUIT_PALETTES.find((p) => p.id === id) || null;
}
// Explicit fruit name in the brief wins over the category default.
export function paletteForCategory(category = "", brief = "") {
  const named = String(brief).match(NAMED)?.[1]?.toLowerCase().replace(/\s+/g, "");
  if (named) return paletteById(named === "grape" ? "grapes" : named === "passionfruit" ? "passion" : named);
  const trade = tradePaletteFor(brief); if (trade) return trade;
  const id = CATEGORY_PALETTE[category];
  return id ? paletteById(id) : null;
}
// WCAG relative-luminance contrast ratio (for tests + guidance honesty).
export function contrastRatio(a, b) {
  const lum = (hex) => {
    const c = hex.replace("#", "");
    const [r, g, bl] = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
      .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
export function formatPaletteGuidance(palette) {
  if (!palette) return "";
  const p = palette;
  // CTA label colour is computed, not guessed: lemon/peach heroes fail
  // with white small text, so the dark anchor (or white) wins by ratio.
  const accentInk = contrastRatio("#ffffff", p.hero) >= contrastRatio(p.dark, p.hero) ? "#ffffff" : p.dark;
  return [
    `COLOUR PALETTE — ${p.name} (${p.mood}): hero ${p.hero} + tint ${p.tint} + near-white ${p.nearWhite} + dark anchor ${p.dark}${p.lilac ? ` + lilac ${p.lilac}` : ""}${p.chestnut ? ` + chestnut ${p.chestnut}` : ""}${p.accent2 ? ` + pop accent ${p.accent2} (sparingly: badges/icons/one CTA edge, never body text)` : ""}.`,
    `Palette rule (non-negotiable): --bg:${p.nearWhite}; --surface:#ffffff; --ink:${p.dark}; --accent:${p.hero}; --accent-ink:${accentInk}; tint ${p.tint} only for soft section/card backgrounds and badges. Body text is ALWAYS the dark anchor ${p.dark} on near-white (contrast ${contrastRatio(p.dark, p.nearWhite).toFixed(1)}:1) — never hero-coloured body text, never tint behind small text. Hero colour is for CTA backgrounds, heading accents and one hero moment (60-30-10: near-white dominates); hero-coloured small text/prices only if contrast on near-white is ≥4.5:1, otherwise use the dark anchor.`,
  ].join("\n");
}
