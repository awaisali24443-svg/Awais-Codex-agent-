// Accessibility + performance gate: complements ui-gate (design quality)
// with WCAG-minded checks ui-gate cannot see — token/var contrast,
// focus removal, keyboard traps, image weight/CLS, motion safety,
// page weight. Deterministic, primary HTML only, reports exempt.
// Blockers are clear violations only; judgement calls warn, so a good
// page is never failed on a heuristic.
const NAMED = { white: "#ffffff", black: "#000000", red: "#ff0000", blue: "#0000ff", green: "#008000", gray: "#808080", grey: "#808080", silver: "#c0c0c0", yellow: "#ffff00", orange: "#ffa500", purple: "#800080", pink: "#ffc0cb", brown: "#a52a2a", navy: "#000080", teal: "#008080" };
function toHex(v, vars) {
  if (!v) return null;
  v = String(v).trim().toLowerCase();
  const varRef = v.match(/^var\(\s*(--[\w-]+)\s*(?:,[^)]*)?\)$/);
  if (varRef) return toHex(vars[varRef[1]], vars);
  if (NAMED[v]) return NAMED[v];
  if (/^#[0-9a-f]{3}$/.test(v)) return "#" + [...v.slice(1)].map((c) => c + c).join("");
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  const rgb = v.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?\s*\)$/);
  if (rgb && (rgb[4] === undefined || +rgb[4] >= 0.99))
    return "#" + rgb.slice(1, 4).map((n) => Math.min(255, +n).toString(16).padStart(2, "0")).join("");
  return null; // gradients, color-mix, transparent: not judged
}
const lum = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
  .map((c) => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  .reduce((s, c, i) => s + c * [0.2126, 0.7152, 0.0722][i], 0);
export const contrastRatio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

export function a11yPerfGate(artifacts = [], objective = "") {
  const findings = [];
  const html = artifacts.filter((a) => a?.content && /\.html?$/i.test(a.name || "")
    && !/(qa|security|test|verification)[-_ ]?report/i.test(a.name || "")
    && !["qa", "security"].includes(a.owner));
  const primary = html.sort((a, b) => String(b.content).length - String(a.content).length)[0];
  if (!primary) return { ok: true, findings, artifactsChecked: 0 };
  const body = String(primary.content), name = primary.name || "index.html";
  const css = [...body.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n");
  const add = (severity, check, detail) => findings.push({ severity, check: `a11y:${check}`, detail: `${name}: ${detail}` });
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ sel: m[1].trim(), decl: m[2] }));
  const vars = {};
  for (const r of rules) if (/:root|html|body|\[data-theme/.test(r.sel))
    for (const m of r.decl.matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) vars[m[1]] ??= m[2].trim();

  // Contrast: design-token pairs + any rule pairing fg/bg via var()/rgb()
  // (ui-gate only sees same-rule hex). Body text needs AA 4.5:1.
  const pairs = [["--ink", "--bg"], ["--text", "--bg"], ["--ink", "--surface"], ["--on-accent", "--accent"], ["--muted", "--bg"]];
  for (const [fg, bg] of pairs) {
    const f = toHex(vars[fg], vars), b = toHex(vars[bg], vars);
    if (!f || !b) continue;
    const r = contrastRatio(f, b), need = fg === "--muted" ? 3 : 4.5;
    if (r < 3) add("blocker", "contrast-tokens", `${fg} ${f} on ${bg} ${b} is ${r.toFixed(1)}:1 — unreadable`);
    else if (r < need) add("warning", "contrast-tokens", `${fg} on ${bg} ${r.toFixed(1)}:1 below WCAG AA ${need}:1`);
  }
  for (const r of rules) {
    const fg = toHex(r.decl.match(/(?:^|;)\s*color\s*:\s*([^;]+)/i)?.[1], vars);
    const bg = toHex(r.decl.match(/background(?:-color)?\s*:\s*([^;]+)/i)?.[1], vars);
    if (fg && bg && contrastRatio(fg, bg) < 3)
      add("blocker", "contrast", `${r.sel.slice(0, 50)} text ${fg} on ${bg} ${contrastRatio(fg, bg).toFixed(1)}:1 — unreadable`);
  }

  // Focus + keyboard: removing the outline with no replacement strands
  // keyboard users; positive tabindex scrambles tab order.
  for (const r of rules)
    if (/:focus/.test(r.sel) && /outline\s*:\s*(none|0)\b/i.test(r.decl)
      && !/box-shadow|border|background|text-decoration/i.test(r.decl))
      add("blocker", "focus-visible", `${r.sel.slice(0, 50)} removes focus outline with no replacement — keyboard users cannot see focus`);
  if (/<(a|button|input|select|textarea)\b/i.test(body) && !/:focus(-visible)?\b/.test(css))
    add("warning", "focus-visible", "interactive elements but no :focus/:focus-visible style");
  for (const m of body.matchAll(/tabindex\s*=\s*["']?(\d+)/gi))
    if (+m[1] > 0) { add("blocker", "tab-order", `tabindex="${m[1]}" — positive tabindex breaks natural tab order; use 0 or -1`); break; }
  for (const m of body.matchAll(/<(div|span|li)\b[^>]*\bonclick\s*=/gi))
    if (!/role\s*=\s*["']button["']/i.test(m[0]) || !/tabindex/i.test(m[0])) {
      add("blocker", "keyboard-access", `<${m[1]} onclick> is not keyboard-operable — use <button> or role="button" tabindex="0" + key handler`); break; }
  for (const m of body.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi))
    if (!m[2].replace(/<[^>]+>/g, "").trim() && !/aria-label|title\s*=/i.test(m[1])) {
      add("blocker", "button-name", "button with no text or aria-label — screen readers announce nothing"); break; }
  if (/<html\b(?![^>]*\blang\s*=)/i.test(body))
    add("warning", "lang", "<html> has no lang attribute — screen readers guess pronunciation");
  const heads = [...body.matchAll(/<h([1-6])\b/gi)].map((m) => +m[1]);
  for (let i = 1; i < heads.length; i++)
    if (heads[i] > heads[i - 1] + 1) { add("warning", "heading-order", `h${heads[i - 1]} jumps to h${heads[i]} — skipped heading level`); break; }
  // Inputs: label association, not just label count (ui-gate).
  const labelFors = new Set([...body.matchAll(/<label\b[^>]*\bfor\s*=\s*["']([^"']+)/gi)].map((m) => m[1]));
  for (const m of body.matchAll(/<input\b([^>]*)>/gi)) {
    const at = m[1];
    if (/type\s*=\s*["'](hidden|submit|button|checkbox|radio)["']/i.test(at)) continue;
    const id = at.match(/\bid\s*=\s*["']([^"']+)/i)?.[1];
    if (!/aria-label|aria-labelledby/i.test(at) && !(id && labelFors.has(id)))
      add("warning", "input-label", `input${id ? ` #${id}` : ""} has no associated <label for> or aria-label (placeholder is not a label)`);
  }

  // Tap targets: width side + inline styles (ui-gate checks CSS height).
  for (const r of rules) {
    if ((!(/(^|[\s,.#])(button|a|input|select|\.w-btn|btn)(\b|:|\.|#|\[)/.test(r.sel)) && !/cursor\s*:\s*pointer/i.test(r.decl)) || /::(after|before)/.test(r.sel)) continue;
    const w = r.decl.match(/(?:^|;)\s*(?:min-)?width\s*:\s*(\d+(?:\.\d+)?)px/i);
    const h = r.decl.match(/(?:^|;)\s*(?:min-)?height\s*:\s*(\d+(?:\.\d+)?)px/i);
    if (w && h && +w[1] < 40 && +h[1] < 40)
      add("blocker", "tap-target", `${r.sel.slice(0, 50)} is ${w[1]}x${h[1]}px — under 40px tap target`);
    const fs = r.decl.match(/font-size\s*:\s*(\d+(?:\.\d+)?)px/i);
    if (fs && +fs[1] < 12) add("warning", "tap-target", `${r.sel.slice(0, 50)} font-size ${fs[1]}px — too small to read/tap comfortably`);
  }

  // Images + page weight: CLS (no dimensions), lazy loading, data-URI bloat.
  const imgs = [...body.matchAll(/<img\b([^>]*)>/gi)];
  let noDims = 0, noLazy = 0;
  for (const m of imgs) {
    if (!/\balt\s*=/i.test(m[1])) add("blocker", "img-alt", "image without alt attribute");
    if (!/\bwidth\s*=/.test(m[1]) || !/\bheight\s*=/.test(m[1])) noDims++;
    if (!/loading\s*=\s*["']lazy["']/i.test(m[1])) noLazy++;
  }
  if (imgs.length && noDims === imgs.length && !/aspect-ratio/i.test(css))
    add("warning", "image-cls", `${imgs.length} image(s) without width/height or aspect-ratio — layout shift while loading`);
  if (imgs.length > 3 && noLazy > 1)
    add("warning", "image-lazy", `${noLazy} images without loading="lazy" — below-fold images block first paint on slow data`);
  for (const m of body.matchAll(/data:image\/[a-z+]+;base64,([A-Za-z0-9+/=]+)/g)) {
    const kb = Math.round(m[1].length * 0.75 / 1024);
    if (kb > 400) add("blocker", "image-weight", `inline base64 image ~${kb}KB — compress/resize; single-file page must stay light`);
    else if (kb > 200) add("warning", "image-weight", `inline base64 image ~${kb}KB — consider compressing`);
  }
  const kb = Math.round(Buffer.byteLength(body) / 1024);
  if (kb > 3000) add("blocker", "page-weight", `page is ${kb}KB — too heavy for mobile data; trim inline assets`);
  else if (kb > 1500) add("warning", "page-weight", `page is ${kb}KB — heavy for slow connections`);
  const jsKb = Math.round([...body.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .reduce((s, m) => s + m[1].length, 0) / 1024);
  if (jsKb > 400) add("warning", "script-weight", `inline JS ${jsKb}KB — parse cost on low-end phones`);

  // Motion safety: endless/autoplay motion needs a reduced-motion escape.
  const reduced = /prefers-reduced-motion/i.test(css);
  if (/animation[^;}]*\binfinite\b/i.test(css) && !reduced)
    add("blocker", "motion-safety", "infinite animation with no prefers-reduced-motion rule — vestibular risk");
  else if (/transition|animation|@keyframes/i.test(css) && !reduced)
    add("warning", "motion-safety", "motion present but no prefers-reduced-motion fallback");
  if (/<video\b[^>]*\bautoplay\b/i.test(body) && !/<video\b[^>]*\bcontrols\b/i.test(body))
    add("warning", "motion-safety", "autoplay video without controls — user cannot pause it");
  if (/scroll-behavior\s*:\s*smooth/i.test(css) && !reduced)
    add("warning", "motion-safety", "smooth scrolling without reduced-motion fallback");

  return { ok: !findings.some((f) => f.severity === "blocker"), findings, artifactsChecked: 1 };
}
