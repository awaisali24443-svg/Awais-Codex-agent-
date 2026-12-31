// WAIS Studio own brand (2026-12-31, collection lessons: dark premium,
// one ownable accent, mono labels, one-letter logo cue).
// Logo concept: geometric WAIS wordmark, exactly ONE modified letter —
// the A's crossbar is a lime light-stream curve (the stream that flows
// through the work). Single-colour first: letters currentColor, only
// the stream carries the accent. Favicon: W + stream on dark tile,
// legible at 16px where the wordmark is not.
export const WAIS_BRAND = {
  name: "WAIS Studio",
  eyebrow: "BUILD · SHIP · PROVE",
  dark: { bg: "#07090A", surface: "#0E1214", surface2: "#161C1E", ink: "#F2F5EC", muted: "#A8B0A3", accent: "#A3E635", accentInk: "#131A05", accentSoft: "#22300F" },
  light: { bg: "#FAFAF5", surface: "#FFFFFF", surface2: "#F1F3EA", ink: "#131A05", muted: "#5C6852", accent: "#4D7C0F", accentInk: "#FFFFFF", accentSoft: "#ECF3D8", stream: "#A3E635" },
  // Contrast (computed): lime on dark bg 13.2:1, dark ink on lime
  // 11.8:1, white on light accent 5.0:1 — all WCAG AA or better.
  typography: "System sans 650 display, mono uppercase eyebrow labels (.18em), tabular numbers",
};
export function waisLogoSvg({ color = "currentColor", stream = "#A3E635" } = {}) {
  return `<svg viewBox="0 0 104 32" role="img" aria-label="WAIS logo" fill="none" stroke="${color}" stroke-width="4.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5 10 27 17 12 24 27 31 5"/><path d="M40 27 49 5 58 27"/><path d="M42.5 19.5 Q49 16.5 55.5 19.5" stroke="${stream}" stroke-width="3.6"/><path d="M67 5v22"/><path d="M93 9.5c-1.8-3-5-4.5-8.4-4.5-4.4 0-7.6 2.6-7.6 6.2 0 8.4 16.4 4.6 16.4 11.6 0 3.8-3.6 6.2-8.6 6.2-3.8 0-7-1.8-8.8-4.8"/></svg>`;
}
export function waisFaviconSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" role="img" aria-label="WAIS icon"><rect width="100" height="100" rx="22" fill="#07090A"/><path d="M18 26 32 74 46 40 60 74 74 26" fill="none" stroke="#F2F5EC" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/><path d="M14 82 Q50 70 86 82" fill="none" stroke="#A3E635" stroke-width="7" stroke-linecap="round"/></svg>`;
}
