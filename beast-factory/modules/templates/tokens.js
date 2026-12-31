// WAIS design tokens per vertical group (original values, Stage-3 design
// system seed). System font stacks only — self-contained output, no CDN.
const SANS = "system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const SERIF = "Georgia,'Times New Roman',serif";
export const TOKEN_SETS = {
  food:      { palette: { bg: "#fdf8f1", surface: "#ffffff", ink: "#2b1a10", muted: "#7a5c48", accent: "#b4551f", accentInk: "#ffffff" }, display: SERIF, body: SANS, radius: "16px", shadow: "0 10px 30px rgba(90,50,20,.14)" , accent2:"#d97706",dark:{bg:"#1d120b",surface:"#2b1a10",ink:"#f7ead9",muted:"#c9a888",accent:"#e07a35",accentInk:"#1d120b"} },
  health:    { palette: { bg: "#f4f9f8", surface: "#ffffff", ink: "#12312e", muted: "#55706c", accent: "#0e7c6b", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "14px", shadow: "0 8px 24px rgba(10,80,70,.12)" , accent2:"#14b8a6",dark:{bg:"#0a1f1d",surface:"#12312e",ink:"#e6f4f1",muted:"#9fc4bd",accent:"#2dd4bf",accentInk:"#06231f"} },
  beauty:    { palette: { bg: "#fbf5f3", surface: "#ffffff", ink: "#38222b", muted: "#8a6472", accent: "#b04a6e", accentInk: "#ffffff" }, display: SERIF, body: SANS, radius: "20px", shadow: "0 10px 28px rgba(140,60,90,.14)" , accent2:"#e11d63",dark:{bg:"#241218",surface:"#38222b",ink:"#fbeef3",muted:"#d3a7b8",accent:"#f472a0",accentInk:"#2b0f1c"} },
  commerce:  { palette: { bg: "#f7f7f5", surface: "#ffffff", ink: "#1c1c1e", muted: "#66666c", accent: "#14532d", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "12px", shadow: "0 8px 22px rgba(0,0,0,.10)" , accent2:"#16a34a",dark:{bg:"#121412",surface:"#1c1e1c",ink:"#f2f4f2",muted:"#a7ada7",accent:"#4ade80",accentInk:"#0b2413"} },
  saas:      { palette: { bg: "#f6f7fb", surface: "#ffffff", ink: "#14162b", muted: "#5b5f7a", accent: "#4f46e5", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "14px", shadow: "0 12px 32px rgba(60,50,180,.14)" , accent2:"#06b6d4",dark:{bg:"#0d0f1f",surface:"#171a30",ink:"#eef0ff",muted:"#a5a9c9",accent:"#818cf8",accentInk:"#111233"} },
  dashboard: { palette: { bg: "#eef1f6", surface: "#ffffff", ink: "#16202e", muted: "#5d6b7d", accent: "#2563eb", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "10px", shadow: "0 4px 16px rgba(20,40,80,.10)" , accent2:"#0ea5e9",dark:{bg:"#0b1220",surface:"#16202e",ink:"#e8eef7",muted:"#93a5bb",accent:"#60a5fa",accentInk:"#0a1a33"} },
  services:  { palette: { bg: "#f8f6f1", surface: "#ffffff", ink: "#23201a", muted: "#6f6a5e", accent: "#9a6a1b", accentInk: "#ffffff" }, display: SERIF, body: SANS, radius: "12px", shadow: "0 8px 24px rgba(90,70,30,.12)" , accent2:"#b45309",dark:{bg:"#1b1812",surface:"#29241a",ink:"#f5efe2",muted:"#c2b79d",accent:"#e0a83e",accentInk:"#2a1e05"} },
  property:  { palette: { bg: "#f5f4f0", surface: "#ffffff", ink: "#1e2a24", muted: "#62706a", accent: "#1f6f4a", accentInk: "#ffffff" }, display: SERIF, body: SANS, radius: "12px", shadow: "0 10px 26px rgba(30,80,55,.12)" , accent2:"#65a30d",dark:{bg:"#101a14",surface:"#1a2a20",ink:"#edf5ee",muted:"#a9bfae",accent:"#4ade80",accentInk:"#0b2413"} },
  education: { palette: { bg: "#fdfaf2", surface: "#ffffff", ink: "#2a2410", muted: "#756c4d", accent: "#c27803", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "16px", shadow: "0 8px 24px rgba(150,100,10,.12)" , accent2:"#ea580c",dark:{bg:"#201a08",surface:"#2e260f",ink:"#fdf6e0",muted:"#cfc096",accent:"#fbbf24",accentInk:"#2a1e05"} },
  generic:   { palette: { bg: "#f7f7f8", surface: "#ffffff", ink: "#1b1b1f", muted: "#62626b", accent: "#334155", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "14px", shadow: "0 8px 24px rgba(0,0,0,.10)" , accent2:"#64748b",dark:{bg:"#111114",surface:"#1d1d21",ink:"#f4f4f5",muted:"#a1a1aa",accent:"#cbd5e1",accentInk:"#111827"} },
};
// Catalog category -> token group.
export const CATEGORY_GROUP = {
  "restaurant-cafe": "food", bakery: "food", food: "food",
  clinic: "health", health: "health", fitness: "health",
  salon: "beauty", beauty: "beauty",
  ecommerce: "commerce", shops: "commerce", retail: "commerce",
  "landing-saas": "saas", saas: "saas", app: "saas", ai: "saas", digital: "saas",
  "dashboard-crud": "dashboard", dashboard: "dashboard", account: "dashboard", finance: "dashboard",
  "home-services": "services", legal: "services", agency: "services", pro: "services", auto: "services", automotive: "services",
  "real-estate": "property", property: "property", travel: "property",
  education: "education", science: "education",
};
export const tokensForCategory = (category) => TOKEN_SETS[CATEGORY_GROUP[category] || "generic"];

// Shared scales (UI supremacy system): fluid type, 4px spacing rhythm,
// motion. Every generated page uses these — no random sizes.
export const TYPE_SCALE = { display:"clamp(2.4rem,7vw,4.5rem)", h2:"clamp(1.8rem,4.5vw,2.75rem)", h3:"clamp(1.2rem,2.5vw,1.5rem)", body:"1.0625rem", small:".9rem", eyebrow:".8rem" };
export const SPACING = { xs:"8px", sm:"12px", md:"20px", lg:"32px", xl:"56px", section:"clamp(56px,10vw,104px)", gutter:"clamp(18px,5vw,48px)" };
export const MOTION = { fast:"160ms", base:"280ms", slow:"520ms", ease:"cubic-bezier(.22,.8,.28,1)" };
// CSS variables for a token set; dark block swaps palette only.
export function cssVariables(t) {
  const v = (p) => `--bg:${p.bg};--surface:${p.surface};--ink:${p.ink};--muted:${p.muted};--accent:${p.accent};--accent-ink:${p.accentInk};--accent2:${t.accent2};--radius:${t.radius};--shadow:${t.shadow};--display:${t.display};--body:${t.body}`;
  return `:root{${v(t.palette)};color-scheme:light dark}@media(prefers-color-scheme:dark){:root{${v(t.dark)}}}[data-theme="dark"]{${v(t.dark)}}[data-theme="light"]{${v(t.palette)}}`;
}
