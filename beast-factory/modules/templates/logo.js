// Logo wordmark system (owner-sent logo-design reel). Patterns only —
// original generator, no logo copied. Rules: modify exactly ONE letter,
// prefer a round counter (o/a/e) as the container for the cue, negative
// space does the drawing, single-colour first (colour is optional
// garnish), and ship a simplified small-size/favicon variant.
// Cue puns suit food/cafe/pet/beauty/travel/sport; finance/law/clinic
// get a plain confident wordmark — no pun.
export const LOGO_CUES = ["bean", "wheel", "leaf", "wave", "chopstick"];
const CUE_RULES = [
  [/coffee|cafe|caf[eé]|chai|tea house|roast|brew|espresso/, "bean"],
  [/sushi|noodle|ramen|asian|chinese|japanese|thai|wok|dumpling/, "chopstick"],
  [/travel|tour|hotel|resort|beach|sea|ocean|surf|boat|island/, "wave"],
  [/organic|vegan|spa|salon|beauty|garden|plant|herbal|salad|juice/, "leaf"],
  [/bike|cycle|auto|car|tyre|tire|wheel|garage|sport|gym|fitness|run/, "wheel"],
  [/bakery|restaurant|food|kitchen|pizza|burger|biryani|dhaba|pet|dog|cat/, "leaf"],
];
const NO_PUN = /law|legal|lawyer|advocate|finance|bank|account|tax|clinic|dental|doctor|hospital|pharmacy|insurance/;
export function logoCueFor(brief = "", category = "") {
  const t = `${category} ${brief}`.toLowerCase();
  if (NO_PUN.test(t)) return null;
  for (const [re, cue] of CUE_RULES) if (re.test(t)) return cue;
  return "chopstick"; // diagonal slash = generic energy mark
}
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Cue glyph drawn inside a unit circle centred (0,0), r=10. Negative
// space = strokes in `cut` colour (page bg) carved out of the fill.
function cueGlyph(cue, fill, cut) {
  switch (cue) {
    case "bean": return `<ellipse rx="8.5" ry="10" fill="${fill}"/><path d="M0 -10 C 4 -4,-4 4,0 10" fill="none" stroke="${cut}" stroke-width="2.4"/>`;
    case "wheel": return `<circle r="10" fill="none" stroke="${fill}" stroke-width="3.4"/><circle r="2.2" fill="${fill}"/>${[0, 60, 120].map((a) => `<line x1="${(-8 * Math.cos(a * Math.PI / 180)).toFixed(1)}" y1="${(-8 * Math.sin(a * Math.PI / 180)).toFixed(1)}" x2="${(8 * Math.cos(a * Math.PI / 180)).toFixed(1)}" y2="${(8 * Math.sin(a * Math.PI / 180)).toFixed(1)}" stroke="${fill}" stroke-width="2"/>`).join("")}`;
    case "leaf": return `<path d="M-8 8 C -8 -6, 2 -10, 9 -9 C 9 3, 3 9, -8 8 Z" fill="${fill}"/><path d="M-6 6 C -1 1, 3 -3, 7 -7" fill="none" stroke="${cut}" stroke-width="2"/>`;
    case "wave": return `<circle r="10" fill="${fill}"/><path d="M-10 2 Q -5 -4, 0 2 T 10 2 L 10 10 L -10 10 Z" fill="${cut}"/>`;
    case "chopstick": return `<circle r="10" fill="none" stroke="${fill}" stroke-width="3.4"/><line x1="-3" y1="-13" x2="7" y2="8" stroke="${fill}" stroke-width="2.6" stroke-linecap="round"/><line x1="4" y1="-13" x2="11" y2="6" stroke="${fill}" stroke-width="2.6" stroke-linecap="round"/>`;
    default: return `<circle r="10" fill="${fill}"/>`;
  }
}
// Inline SVG wordmark: first round-counter letter (o, then a/e) is
// replaced by the cue glyph; no round letter -> cue appended as a mark.
// Single-colour by default (currentColor); pass color/accent to tint.
export function wordmarkSvg(name = "Brand", opts = {}) {
  const { cue = "chopstick", color = "currentColor", accent = null, bg = "#ffffff", fontSize = 34 } = opts;
  const clean = String(name).trim() || "Brand";
  const idx = (() => { const o = clean.search(/[oO]/); return o >= 0 ? o : clean.search(/[aeAE]/); })();
  const before = idx >= 0 ? clean.slice(0, idx) : clean;
  const after = idx >= 0 ? clean.slice(idx + 1) : "";
  const cw = fontSize * 0.6; // approx advance for bold system sans
  const cueW = fontSize * 0.72;
  const width = Math.ceil((before.length + after.length) * cw + cueW + 8);
  const height = Math.ceil(fontSize * 1.35);
  const base = height * 0.78, cueCx = 4 + before.length * cw + cueW / 2;
  const cueCy = base - fontSize * 0.34, scale = (fontSize * 0.36) / 10;
  const font = `font-family="system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif" font-size="${fontSize}" font-weight="800" letter-spacing="-0.5"`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${esc(clean)} logo">`
    + (before ? `<text x="4" y="${base}" ${font} fill="${esc(color)}">${esc(before)}</text>` : "")
    + `<g transform="translate(${cueCx.toFixed(1)} ${cueCy.toFixed(1)}) scale(${scale.toFixed(3)})">${cueGlyph(cue, esc(accent || color), esc(bg))}</g>`
    + (after ? `<text x="${(4 + before.length * cw + cueW).toFixed(1)}" y="${base}" ${font} fill="${esc(color)}">${esc(after)}</text>` : "")
    + `</svg>`;
}
// Simplified small-size variant: initial + cue on a rounded tile.
// Legible at 16-32px where the full wordmark is not.
export function faviconSvg(name = "B", opts = {}) {
  const { cue = "chopstick", color = "#ffffff", bg = "#1b1b1f" } = opts;
  const initial = esc((String(name).trim()[0] || "B").toUpperCase());
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-label="${initial} icon">`
    + `<rect width="64" height="64" rx="14" fill="${esc(bg)}"/>`
    + `<text x="10" y="46" font-family="system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif" font-size="36" font-weight="800" fill="${esc(color)}">${initial}</text>`
    + `<g transform="translate(46 42) scale(0.85)">${cueGlyph(cue, esc(color), esc(bg))}</g></svg>`;
}
export function formatLogoGuidance(brief = "", category = "") {
  const cue = logoCueFor(brief, category);
  if (!cue) return "LOGO: plain confident wordmark only (no visual pun for law/finance/clinic) — strong type, tight letterspacing, single colour, favicon = initial on a rounded tile. If the owner supplied a logo, use it verbatim and skip this.";
  return [
    `LOGO WORDMARK (if no owner logo supplied; supplied logo always wins): wordmark with exactly ONE modified letter — the first round counter (o/a/e) becomes a ${cue} cue drawn with negative space (coffee-bean o / wheel C principle). Cue options by trade: bean=coffee/cafe, wheel=auto/sport, leaf=organic/beauty/food, wave=travel/sea, chopstick=asian food / generic diagonal.`,
    `Single-colour first: the mark must work in pure black and pure white before any accent colour is added; accent only on the cue glyph. Clear space = height of the modified letter on all sides; minimum wordmark width 96px — below that use the simplified favicon variant (initial + cue on rounded tile, legible at 16px). Inline SVG only, aria-label with the business name, never a raster/emoji logo.`,
  ].join("\n");
}
