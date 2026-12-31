// Typography system: one font pairing per category, one fluid scale,
// mono micro-labels, Urdu/Arabic script rules. System stacks only —
// generated pages are self-contained, no CDN/external font downloads.
// Owner-supplied font files (if any) replace the stack, never a CDN link.
const SANS = "system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const SERIF = "Georgia,'Iowan Old Style','Times New Roman',serif";
const CONDENSED = "'Arial Narrow','Helvetica Neue Condensed',system-ui,sans-serif";
const MONO = "ui-monospace,'SF Mono','Cascadia Mono',Consolas,monospace";
// Local system faces only; Nastaliq = Urdu display, Naskh = UI/body.
const URDU_DISPLAY = "'Noto Nastaliq Urdu','Gulzar',serif";
const ARABIC_BODY = "'Noto Naskh Arabic','Segoe UI',Tahoma,sans-serif";

// display/body pairing + character per category. weight/tracking apply
// to Latin display type only (never letter-space Arabic script).
export const FONT_PAIRINGS = {
  "restaurant-cafe": { display: SERIF, body: SANS, style: "editorial serif display, warm and appetising", weight: 700, tracking: "-.01em" },
  bakery: { display: SERIF, body: SANS, style: "soft serif display, handcrafted feel", weight: 700, tracking: "-.01em" },
  clinic: { display: SANS, body: SANS, style: "clean humanist sans, calm and legible", weight: 700, tracking: "-.02em" },
  legal: { display: SERIF, body: SANS, style: "restrained serif display, trust over flair", weight: 600, tracking: "0" },
  salon: { display: SERIF, body: SANS, style: "elegant high-contrast serif display", weight: 600, tracking: ".01em" },
  fitness: { display: CONDENSED, body: SANS, style: "condensed uppercase poster display, energetic", weight: 800, tracking: ".01em", upper: true },
  ecommerce: { display: SANS, body: SANS, style: "neutral sans, product and price first", weight: 700, tracking: "-.02em" },
  "real-estate": { display: SERIF, body: SANS, style: "quiet luxury serif display", weight: 600, tracking: "-.01em" },
  education: { display: SANS, body: SANS, style: "friendly rounded-feel sans, highly legible", weight: 700, tracking: "-.01em" },
  agency: { display: CONDENSED, body: SANS, style: "oversized condensed display overlapping imagery", weight: 800, tracking: "-.01em", upper: true },
  "home-services": { display: SANS, body: SANS, style: "sturdy sans, phone number readable at a glance", weight: 800, tracking: "-.01em" },
  "landing-saas": { display: SANS, body: SANS, style: "tight geometric-feel sans, mono spec labels", weight: 750, tracking: "-.03em" },
  "dashboard-crud": { display: SANS, body: SANS, style: "compact sans, tabular numbers, dense but calm", weight: 650, tracking: "-.01em", compact: true },
  booking: { display: SANS, body: SANS, style: "clear sans, times/prices tabular", weight: 700, tracking: "-.01em" },
};
export const typographyForCategory = (category = "") =>
  FONT_PAIRINGS[category] || FONT_PAIRINGS["landing-saas"];

// Fluid scale (1.25 ratio body->h3, display jumps for poster heroes).
// Dashboard/compact caps display so tables stay the hero.
export function typeScale(category = "") {
  const compact = !!typographyForCategory(category).compact;
  return {
    display: compact ? "clamp(1.6rem,3vw,2.25rem)" : "clamp(2.4rem,7vw,4.5rem)",
    h2: compact ? "clamp(1.25rem,2.4vw,1.6rem)" : "clamp(1.8rem,4.5vw,2.75rem)",
    h3: "clamp(1.2rem,2.5vw,1.5rem)", body: compact ? ".9375rem" : "1.0625rem",
    small: ".9rem", eyebrow: ".75rem", measure: "65ch",
    lhDisplay: 1.05, lhBody: 1.6, lhUrdu: 2.1,
  };
}

// Script detection: Arabic-script characters or explicit language ask.
const ARABIC_SCRIPT = /[\u0600-\u06FF\u0750-\u077F]/;
export function detectScript(brief = "") {
  const t = String(brief);
  if (/\b(urdu|pashto|pushto|arabic)\b/i.test(t) || ARABIC_SCRIPT.test(t))
    return { script: "arabic", rtl: true, lang: /pashto|pushto/i.test(t) ? "ps" : "ur" };
  return { script: "latin", rtl: false, lang: "en" };
}

// CSS: vars + scale + mono labels + Urdu/Arabic overrides. Arabic script
// is never letter-spaced or uppercased (breaks letter joining), Nastaliq
// needs tall line-height, layout uses logical properties for RTL.
export function typographyCss(category = "", brief = "") {
  const p = typographyForCategory(category), s = typeScale(category), sc = detectScript(brief);
  return `:root{--font-display:${p.display};--font-body:${p.body};--font-mono:${MONO};--font-urdu:${URDU_DISPLAY};--font-arabic:${ARABIC_BODY}}`
    + `body{font-family:var(--font-body);font-size:${s.body};line-height:${s.lhBody}}`
    + `h1,.w-display{font-family:var(--font-display);font-size:${s.display};font-weight:${p.weight};letter-spacing:${p.tracking};line-height:${s.lhDisplay};${p.upper ? "text-transform:uppercase;" : ""}text-wrap:balance}`
    + `h2{font-family:var(--font-display);font-size:${s.h2};font-weight:${p.weight};letter-spacing:${p.tracking};line-height:1.15;text-wrap:balance}`
    + `h3{font-size:${s.h3};font-weight:700;line-height:1.25}p{max-width:${s.measure}}`
    + `.w-eyebrow,.w-mono{font-family:var(--font-mono);font-size:${s.eyebrow};letter-spacing:.14em;text-transform:uppercase}`
    + `.w-num{font-variant-numeric:tabular-nums}`
    + `[lang="ur"],[lang="ps"],[lang="ar"]{font-family:var(--font-arabic);letter-spacing:0;text-transform:none}`
    + `[lang="ur"] h1,[lang="ur"] h2,[lang="ps"] h1,[lang="ps"] h2{font-family:var(--font-urdu);line-height:${s.lhUrdu};letter-spacing:0}`
    + `[lang="ur"] p,[lang="ps"] p,[lang="ar"] p{line-height:1.9}`
    + `[dir="rtl"] .w-eyebrow,[dir="rtl"] .w-mono{font-family:var(--font-arabic);letter-spacing:0;text-transform:none}`
    + (sc.rtl ? `[dir="rtl"]{text-align:start}` : "");
}

export function formatTypographyGuidance(category = "", brief = "") {
  const p = typographyForCategory(category), s = typeScale(category), sc = detectScript(brief);
  const lines = [
    `TYPOGRAPHY (${category}): ${p.style}. Display stack ${p.display}; body stack ${p.body}; mono labels ${MONO}. System stacks only — no external font CDN; owner-supplied font files may replace a stack.`,
    `Scale (fluid, do not invent sizes): display ${s.display} weight ${p.weight} tracking ${p.tracking}${p.upper ? " uppercase" : ""}, h2 ${s.h2}, h3 ${s.h3}, body ${s.body}/${s.lhBody}, small ${s.small}, measure max ${s.measure}. One display face + one body face maximum.`,
    "Mono micro-labels (.w-eyebrow/.w-mono): section numbers, prices, hours, coordinates, specs — uppercase, .14em tracking, .75rem. Prices/times/counts use tabular numbers (.w-num) so columns never jitter.",
    "Hierarchy by size+weight+space, not by adding fonts or colours; headline text-wrap:balance, no orphan word alone on last line, body never below .9rem, tap targets stay 44px regardless of label size.",
  ];
  if (sc.rtl) lines.push(
    `URDU/ARABIC SCRIPT (lang="${sc.lang}" dir="rtl" on <html> or the section): Urdu headings in Nastaliq stack ${URDU_DISPLAY} with line-height ${s.lhUrdu} (Nastaliq clips at Latin line-heights), body/UI in Naskh stack ${ARABIC_BODY} line-height 1.9.`,
    "Never letter-space or uppercase Arabic script (breaks letter joining); mono labels become Naskh labels with normal spacing. Use logical CSS (margin-inline-start, padding-inline, inset-inline) so RTL mirrors correctly; keep phone numbers/prices/Latin brand names dir=\"ltr\" inline. Mixed Urdu+English: English display type may stay, Urdu text always Nastaliq/Naskh — never render Urdu in a Latin font stack.",
  );
  else lines.push(
    `If the brief later adds Urdu/Pashto text: lang="ur" dir="rtl", Nastaliq headings (line-height ${s.lhUrdu}), Naskh body, no letter-spacing on Arabic script, logical properties for mirroring.`,
  );
  return lines.join("\n");
}
