// 3-variant picker (P1): one brief -> three deterministic recipe
// variants (palette x layout x hero). User picks before/without a
// model call; applying a variant is a deterministic editor transform.
import { selectDesign } from "./select.js";
const LAYOUTS = [
  { id: "split", name: "Split hero", hero: "split", note: "headline+CTA left, visual right" },
  { id: "centered", name: "Centred poster", hero: "centered", note: "huge centred type, CTA under" },
  { id: "editorial", name: "Editorial stack", hero: "editorial", note: "mono labels, stacked scenes" },
];
export function buildVariants(objective = "", clientBusiness = "") {
  const sel = selectDesign(objective, clientBusiness);
  const palettes = sel.recipe?.palettes?.length ? sel.recipe.palettes
    : [sel.tokens.palette, sel.tokens.palette, sel.tokens.palette];
  return LAYOUTS.map((l, i) => {
    const p = palettes[i % palettes.length];
    return { id: `v${i + 1}-${l.id}`, name: `${l.name} · ${p.name || sel.category}`,
      category: sel.category, layout: l.id, hero: l.hero, note: l.note,
      sections: sel.sections, palette: { bg: p.bg, surface: p.surface, ink: p.ink, accent: p.accent, accent2: p.accent2 || p.accent },
      font: i === 1 ? "serif" : i === 2 ? "mono-labels" : "sans", density: i === 2 ? "compact" : "comfortable" };
  });
}
export const variantById = (objective, clientBusiness, id) =>
  buildVariants(objective, clientBusiness).find((v) => v.id === id) || null;
