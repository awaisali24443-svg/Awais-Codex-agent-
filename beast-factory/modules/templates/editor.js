// Deterministic editor (P1): theme/font/density/section toggles with
// ZERO model calls. Pure string transform: injects one override
// <style id="wais-editor"> (replaced on re-edit, never stacked) and
// toggles sections by id/data-section. Original values only.
const FONTS = {
  sans: "system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif",
  serif: "Georgia,'Iowan Old Style','Times New Roman',serif",
  "mono-labels": "system-ui,-apple-system,'Segoe UI',Roboto,sans-serif",
};
const hex = (v, fb) => /^#[0-9a-f]{6}$/i.test(String(v || "")) ? v : fb;
export function editorCss({ palette = {}, font = "sans", density = "comfortable", sectionsOff = [] } = {}) {
  const pad = density === "compact" ? "2.2rem" : density === "spacious" ? "5rem" : "3.5rem";
  const off = sectionsOff.filter((s) => /^[\w-]+$/.test(s))
    .map((s) => `#${s},[data-section="${s}"]{display:none!important}`).join("");
  return `:root{--bg:${hex(palette.bg, "#ffffff")};--surface:${hex(palette.surface, "#ffffff")};--ink:${hex(palette.ink, "#111111")};--accent:${hex(palette.accent, "#2563eb")};--accent2:${hex(palette.accent2, palette.accent || "#2563eb")}}` +
    `body{background:var(--bg);color:var(--ink);font-family:${FONTS[font] || FONTS.sans}}` +
    `section{padding-block:${pad}}a,button{accent-color:var(--accent)}${off}`;
}
export function applyEditor(html, opts = {}) {
  const style = `<style id="wais-editor">${editorCss(opts)}</style>`;
  const clean = String(html).replace(/<style id="wais-editor">[\s\S]*?<\/style>/, "");
  return /<\/head>/i.test(clean) ? clean.replace(/<\/head>/i, `${style}</head>`)
    : style + clean;
}
export function listSections(html) {
  const ids = new Set();
  for (const m of String(html).matchAll(/<(?:section|div)[^>]+(?:id|data-section)="([\w-]+)"/gi)) ids.add(m[1]);
  return [...ids].slice(0, 24);
}
