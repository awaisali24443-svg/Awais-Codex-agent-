// Reference extraction contract (P2): a supplied screenshot/link yields
// DESIGN NOTES only (palette, type, layout, spacing, motion feel) which
// WAIS re-implements with original code/assets. Never copy the reference's
// code, photos, logo, copy, icons, or brand identity.
const URL_RE = /https?:\/\/[^\s)]+/i;
const SHOT_RE = /\b(screenshot|screen ?shot|reference (image|photo|site|link|design)|like this (site|design|website)|feel like|inspired by)\b/i;
export function detectReference(text = "") {
  const t = String(text), url = t.match(URL_RE)?.[0] || null;
  const screenshot = /\b(screenshot|screen ?shot)\b/i.test(t);
  return { hasReference: Boolean(url && SHOT_RE.test(t)) || screenshot || /\breference\b/i.test(t),
    sourceType: screenshot ? "screenshot" : url ? "link" : null, url };
}
const HEX = /^#[0-9a-f]{6}$/i;
const clean = (v, max = 160) => String(v || "").replace(/[<>"'`]/g, "").trim().slice(0, max);
// Validate/normalize extracted notes before they enter generation guidance.
export function validateReferenceNotes(notes = {}) {
  const errors = [];
  const palette = (Array.isArray(notes.palette) ? notes.palette : []).filter((c) => HEX.test(String(c))).slice(0, 6);
  if (notes.palette?.length && !palette.length) errors.push("palette: no valid #RRGGBB colours");
  const out = { sourceType: ["screenshot", "link"].includes(notes.sourceType) ? notes.sourceType : null,
    palette, type: clean(notes.type), layout: clean(notes.layout, 240),
    spacing: clean(notes.spacing), motion: clean(notes.motion),
    sections: (Array.isArray(notes.sections) ? notes.sections : []).map((s) => clean(s, 40)).filter(Boolean).slice(0, 10) };
  if (!out.sourceType) errors.push("sourceType must be screenshot|link");
  if (!out.layout && !out.type && !palette.length) errors.push("notes empty: need palette, type, or layout");
  return { ok: !errors.length, errors, notes: out };
}
export function formatReferenceGuidance(text = "", notes = null) {
  const ref = detectReference(text);
  if (!ref.hasReference && !notes) return "";
  const v = notes ? validateReferenceNotes(notes) : null;
  const lines = [
    "REFERENCE EXTRACTION (feel, never copy):",
    `- Source: ${v?.notes.sourceType || ref.sourceType || "supplied reference"}${ref.url ? ` (${ref.url})` : ""}. Extract ONLY design notes: palette roles, type pairing/scale, layout grid, spacing rhythm, section order, motion feel/timing.`,
    "- Re-implement with 100% original code, copy, photos, logo and icons. NEVER copy the reference's assets, text, brand name/logo, images, or code; supplied owner brand/photos/facts always win over the reference.",
    "- Keep the WAIS recipe, palette contrast rules, anti-slop and UI gates; where the reference conflicts with accessibility/mobile rules, WAIS rules win and the deviation is listed in the summary.",
    "- In the summary, list the extracted notes actually used and every assumption made where the screenshot/link was unclear.",
  ];
  if (v?.ok) {
    const n = v.notes;
    if (n.palette.length) lines.push(`- Extracted palette (roles to adapt, check contrast): ${n.palette.join(", ")}.`);
    if (n.type) lines.push(`- Extracted type feel: ${n.type}.`);
    if (n.layout) lines.push(`- Extracted layout: ${n.layout}.`);
    if (n.spacing) lines.push(`- Extracted spacing: ${n.spacing}.`);
    if (n.motion) lines.push(`- Extracted motion feel: ${n.motion} (map onto WAIS motion tokens).`);
    if (n.sections.length) lines.push(`- Extracted section order: ${n.sections.join(" → ")}.`);
  } else if (v) lines.push(`- Reference notes rejected (${v.errors.join("; ")}): fall back to the WAIS recipe, do not guess the reference.`);
  return lines.join("\n");
}
