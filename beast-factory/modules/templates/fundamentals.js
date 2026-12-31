// Design fundamentals (Hamza reel, 8 principles) as generation +
// self-QA guidance. Principles only, original wording. Injected with
// every design recipe; the critique item doubles as the QA pass the
// model runs on its own page before returning it.
export const DESIGN_FUNDAMENTALS = [
  { id: "balance-hierarchy-contrast", title: "Balance, hierarchy, contrast",
    rule: "One focal point per screen; size/weight/colour rank every element; if everything shouts, nothing is heard.",
    check: "Squint test: headline, hero visual and CTA are the only three things visible first." },
  { id: "composition", title: "Composition",
    rule: "Grid + alignment + generous whitespace; group related items, separate unrelated ones; no orphan elements floating.",
    check: "Every element aligns to a shared edge or centre line; spacing follows one rhythm." },
  { id: "typography", title: "Typography pairing + spacing",
    rule: "Max two typefaces (display + body), clear scale steps, line-height 1.5+ body, letter-spacing tight on display, loose on eyebrows.",
    check: "No third font, no same-size heading/body, no cramped line-height." },
  { id: "color-theory", title: "Colour theory",
    rule: "60-30-10 distribution, one hero colour + neutrals, complementary accent only for action; body text always darkest on near-white.",
    check: "Count colours on screen: one hero, neutrals, one accent — no rainbow, contrast ≥4.5:1 body." },
  { id: "study-great", title: "Study great design",
    rule: "Steal principles from award-level references (layout, rhythm, restraint), never their assets, copy or identity.",
    check: "Page could sit beside the reference category leaders without looking copied or cheap." },
  { id: "recreate-styles", title: "Recreate styles to learn",
    rule: "When a style is requested, rebuild its system (tokens, spacing, motion timing) in original code — not a screenshot clone.",
    check: "Style is recognisable from system choices, but no element is lifted 1:1." },
  { id: "critique", title: "Critique your own work",
    rule: "Before returning, review the page like a design lead: hierarchy, alignment, contrast, mobile 390px, dead buttons, invented facts. Fix, then ship.",
    check: "Self-QA pass done and defects fixed, not listed as excuses." },
  { id: "trends-consistency", title: "Trends without blind copying + consistency",
    rule: "Use a trend only if it serves this business; keep tokens/components/spacing identical across every section — consistency is the brand.",
    check: "No trend element that fights the category; same button/card/heading style everywhere." },
];
export function formatFundamentalsGuidance() {
  return [
    "DESIGN FUNDAMENTALS (apply + self-QA before returning):",
    ...DESIGN_FUNDAMENTALS.map((f, i) => `${i + 1}. ${f.title}: ${f.rule} Check: ${f.check}`),
  ].join("\n");
}
