// WAIS design tokens per vertical group (original values, Stage-3 design
// system seed). System font stacks only — self-contained output, no CDN.
const SANS = "system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const SERIF = "Georgia,'Times New Roman',serif";
export const TOKEN_SETS = {
  food:      { palette: { bg: "#fdf8f1", surface: "#ffffff", ink: "#2b1a10", muted: "#7a5c48", accent: "#b4551f", accentInk: "#ffffff" }, display: SERIF, body: SANS, radius: "16px", shadow: "0 10px 30px rgba(90,50,20,.14)" },
  health:    { palette: { bg: "#f4f9f8", surface: "#ffffff", ink: "#12312e", muted: "#55706c", accent: "#0e7c6b", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "14px", shadow: "0 8px 24px rgba(10,80,70,.12)" },
  beauty:    { palette: { bg: "#fbf5f3", surface: "#ffffff", ink: "#38222b", muted: "#8a6472", accent: "#b04a6e", accentInk: "#ffffff" }, display: SERIF, body: SANS, radius: "20px", shadow: "0 10px 28px rgba(140,60,90,.14)" },
  commerce:  { palette: { bg: "#f7f7f5", surface: "#ffffff", ink: "#1c1c1e", muted: "#66666c", accent: "#14532d", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "12px", shadow: "0 8px 22px rgba(0,0,0,.10)" },
  saas:      { palette: { bg: "#f6f7fb", surface: "#ffffff", ink: "#14162b", muted: "#5b5f7a", accent: "#4f46e5", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "14px", shadow: "0 12px 32px rgba(60,50,180,.14)" },
  dashboard: { palette: { bg: "#eef1f6", surface: "#ffffff", ink: "#16202e", muted: "#5d6b7d", accent: "#2563eb", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "10px", shadow: "0 4px 16px rgba(20,40,80,.10)" },
  services:  { palette: { bg: "#f8f6f1", surface: "#ffffff", ink: "#23201a", muted: "#6f6a5e", accent: "#9a6a1b", accentInk: "#ffffff" }, display: SERIF, body: SANS, radius: "12px", shadow: "0 8px 24px rgba(90,70,30,.12)" },
  property:  { palette: { bg: "#f5f4f0", surface: "#ffffff", ink: "#1e2a24", muted: "#62706a", accent: "#1f6f4a", accentInk: "#ffffff" }, display: SERIF, body: SANS, radius: "12px", shadow: "0 10px 26px rgba(30,80,55,.12)" },
  education: { palette: { bg: "#fdfaf2", surface: "#ffffff", ink: "#2a2410", muted: "#756c4d", accent: "#c27803", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "16px", shadow: "0 8px 24px rgba(150,100,10,.12)" },
  generic:   { palette: { bg: "#f7f7f8", surface: "#ffffff", ink: "#1b1b1f", muted: "#62626b", accent: "#334155", accentInk: "#ffffff" }, display: SANS, body: SANS, radius: "14px", shadow: "0 8px 24px rgba(0,0,0,.10)" },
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
