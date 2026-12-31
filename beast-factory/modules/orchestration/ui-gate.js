// UI quality gate (UI supremacy system): weak UI is a blocker, sent
// back for repair like a functional defect. Deterministic checks on the
// primary HTML deliverable only; reports/QA copies are exempt. Layout
// geometry lives in layout-gate.js — this gate judges design quality:
// responsive meta, interaction states, section depth, tap targets,
// contrast, placeholder copy, styling depth.
const lum = (hex) => { const h = hex.replace("#", ""); const v = h.length === 3 ? [...h].map((c) => c + c).join("") : h;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16) / 255)
    .map((c) => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

export function uiQualityGate(artifacts = [], objective = "") {
  const findings = [];
  const html = artifacts.filter((a) => a?.content && /\.html?$/i.test(a.name || "")
    && !/(qa|security|test|verification)[-_ ]?report/i.test(a.name || "")
    && !["qa", "security"].includes(a.owner));
  const primary = html.sort((a, b) => String(b.content).length - String(a.content).length)[0];
  if (!primary) return { ok: true, findings, artifactsChecked: 0 };
  const body = String(primary.content), name = primary.name || "index.html";
  const css = [...body.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n");
  const add = (severity, check, detail) => findings.push({ severity, check: `ui:${check}`, detail: `${name}: ${detail}` });
  const isLanding = /\b(landing|website|web ?site|web ?app|dashboard|store|shop|page)\b/i.test(objective) || body.length > 3000;

  if (!/<meta[^>]+name=["']viewport["'][^>]*width=device-width/i.test(body))
    add("blocker", "responsive-meta", "missing viewport meta (width=device-width) — page renders zoomed-out/broken on phones");
  if (/lorem ipsum|your text here|placeholder text|coming soon\.\.\.|xxx+|TODO:/i.test(body.replace(/placeholder=/gi, "")))
    add("blocker", "placeholder-copy", "lorem/placeholder copy present — real content only");
  const hover = /:hover\b/.test(css), focus = /:focus(-visible)?\b/.test(css);
  if (!hover && !focus) add("blocker", "interaction-states", "no :hover and no :focus styles — dead, unstyled-feeling UI; add hover lift/underline + focus ring");
  else if (!hover || !focus) add("warning", "interaction-states", `missing ${!hover ? ":hover" : ":focus"} styles`);
  if (!/transition|animation|@keyframes/i.test(css))
    add("warning", "motion", "no transitions/animations — static page; add micro-interactions (respect prefers-reduced-motion)");
  if (isLanding && css.replace(/\s+/g, "").length < 800)
    add("blocker", "styling-depth", `inline CSS only ${css.length} chars — plain/unstyled page; use the WAIS component CSS (w-* classes)`);
  if (isLanding && !/--(bg|accent|ink)\s*:/.test(css))
    add("warning", "design-tokens", "no CSS design tokens (--bg/--accent/--ink) — hard-coded colours break dark mode and consistency");
  if (isLanding && !/@media[^{]*max-width/i.test(css))
    add("blocker", "responsive-css", "no max-width media query — layout not adapted for 390px phones");
  const sections = (body.match(/<section\b/gi) || []).length;
  if (isLanding && !/dashboard/i.test(objective) && sections < 4)
    add("blocker", "section-depth", `only ${sections} <section> blocks — landing needs hero + at least 3 content sections (menu/services, about/gallery, contact/hours)`);
  for (const tag of ["header", "nav", "footer"])
    if (isLanding && !new RegExp(`<${tag}\\b`, "i").test(body))
      add("warning", "semantic-structure", `no <${tag}> — semantic structure required`);
  // Tap targets + contrast from CSS rules (blocker grade here; layout
  // gate keeps its geometry warnings).
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].trim(), decl = m[2].toLowerCase();
    if (!/::(after|before)/.test(sel) && /(^|[\s,.#])(button|a|input|select|\.w-btn|btn)(\b|:|\.|#|\[)/.test(sel)) {
      const h = decl.match(/(?:^|;)\s*(?:min-)?height\s*:\s*(\d+(?:\.\d+)?)px/);
      if (h && +h[1] < 40) add("blocker", "tap-target", `${sel.slice(0, 50)} height ${h[1]}px < 40px — too small to tap; use min-height:48px`);
    }
    const fg = decl.match(/(?:^|;)\s*color\s*:\s*(#[0-9a-f]{3,6})\b/);
    const bg = decl.match(/background(?:-color)?\s*:\s*(#[0-9a-f]{3,6})\b/);
    if (fg && bg) { const r = ratio(fg[1], bg[1]);
      if (r < 3) add("blocker", "contrast", `${sel.slice(0, 50)} text ${fg[1]} on ${bg[1]} contrast ${r.toFixed(1)}:1 — unreadable`);
      else if (r < 4.5) add("warning", "contrast", `${sel.slice(0, 50)} contrast ${r.toFixed(1)}:1 below WCAG AA 4.5:1`); }
  }
  const inputs = (body.match(/<input\b(?![^>]*type=["'](hidden|submit|button)["'])/gi) || []).length;
  const labels = (body.match(/<label\b/gi) || []).length;
  if (inputs > labels) add("warning", "form-labels", `${inputs} inputs but ${labels} labels — every field needs a label`);
  return { ok: !findings.some((f) => f.severity === "blocker"), findings, artifactsChecked: 1 };
}
