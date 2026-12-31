// Curated FREE stock packs guidance + source-logging contract.
// Real owner photos always win. Stock is a fallback for texture/food/
// place imagery only — never fake team/doctor/owner people, never
// paid/watermarked/premium assets, never hotlink a search thumbnail.
// Every used image MUST be logged (source, page URL, photographer,
// licence, date) so attribution can be shown and audited.
export const STOCK_SOURCES = {
  pexels: { name: "Pexels", search: "https://www.pexels.com/search/", hosts: ["pexels.com", "images.pexels.com"],
    licence: "Pexels License: free use, attribution appreciated not required; no selling unaltered copies, no implying endorsement" },
  unsplash: { name: "Unsplash", search: "https://unsplash.com/s/photos/", hosts: ["unsplash.com", "images.unsplash.com"],
    licence: "Unsplash License: free use, attribution appreciated; Unsplash+ paid images are NOT allowed" },
  pixabay: { name: "Pixabay", search: "https://pixabay.com/images/search/", hosts: ["pixabay.com", "cdn.pixabay.com"],
    licence: "Pixabay Content License: free use; no selling unaltered copies, no trademark/endorsement misuse" },
};
// Search packs per category: concrete queries, people-free by design.
export const STOCK_PACKS = {
  "restaurant-cafe": ["coffee cup latte art cafe table", "chai tea pouring steam", "cafe interior warm light", "roasted coffee beans close up"],
  bakery: ["fresh bread bakery shelf", "croissant pastry close up", "cake decorating hands", "wheat flour baking"],
  clinic: ["dental clinic interior clean", "medical examination room bright", "stethoscope desk flat lay"],
  salon: ["salon interior chairs mirror", "hair styling tools flat lay", "spa towels orchid calm"],
  fitness: ["gym dumbbells rack dark", "yoga mat morning light", "running track sunrise"],
  ecommerce: ["product photography minimal background", "shopping bags pastel", "packaging boxes studio"],
  "real-estate": ["modern house exterior dusk", "bright living room interior", "apartment building facade"],
  education: ["classroom desks bright", "books stack study desk", "students library reading"],
  "home-services": ["plumber tools wrench", "electrician panel work", "cleaning supplies bright"],
  "landing-saas": ["modern office desk laptop", "team meeting whiteboard", "abstract gradient texture"],
  legal: ["law books library", "office building columns", "signing document pen"],
  agency: ["creative studio desk", "design sketches notebook", "city skyline night"],
  booking: ["hotel reception lobby", "calendar planner desk", "restaurant table setting"],
  "dashboard-crud": [],
};
export const stockPackFor = (category) => STOCK_PACKS[category] || STOCK_PACKS["landing-saas"];
export function stockSearchUrls(category) {
  return stockPackFor(category).flatMap((q) =>
    Object.entries(STOCK_SOURCES).map(([key, s]) => ({ source: key, query: q, url: s.search + encodeURIComponent(q) })));
}
// Validate one attribution-log entry. Returns {ok, errors[]}.
export function validateStockLog(entry = {}) {
  const errors = [];
  const src = STOCK_SOURCES[entry.source];
  if (!src) errors.push("source must be pexels|unsplash|pixabay (free only, no paid libraries)");
  for (const f of ["pageUrl", "photographer", "usedIn", "date"])
    if (!String(entry[f] || "").trim()) errors.push(`${f} is required in the source log`);
  if (src && entry.pageUrl) {
    let host = ""; try { host = new URL(entry.pageUrl).hostname.replace(/^www\./, ""); } catch { errors.push("pageUrl is not a valid URL"); }
    if (host && !src.hosts.includes(host)) errors.push(`pageUrl host ${host} is not ${src.name} — log the real source page`);
  }
  if (/unsplash\+|premium|istock|shutterstock|getty|adobe stock|watermark/i.test(JSON.stringify(entry)))
    errors.push("paid/premium/watermarked stock is forbidden");
  return { ok: errors.length === 0, errors };
}
export const formatStockLog = (entries = []) =>
  entries.map((e) => `- ${e.usedIn}: ${e.photographer} via ${STOCK_SOURCES[e.source]?.name || e.source} — ${e.pageUrl} (${e.date})`).join("\n");
export function formatStockGuidance(category) {
  const pack = stockPackFor(category);
  if (!pack.length) return "IMAGERY: dashboard — no stock photos; use data, icons (inline SVG) and colour only.";
  return [
    `IMAGERY / FREE STOCK PACK (${category}): owner-supplied real photos FIRST (shop, food, team, premises) — they beat any stock.`,
    `Only if real photos are missing, use FREE stock from Pexels/Unsplash/Pixabay with these curated searches: ${pack.map((q) => `"${q}"`).join(", ")}.`,
    "Rules: no paid/premium/watermarked images (no Unsplash+, iStock, Shutterstock, Getty); no stock people presented as the real owner/doctor/team; no hotlinked search thumbnails.",
    "SOURCE LOG (mandatory): for every stock image used, record {source, pageUrl, photographer, usedIn, date} and include an attribution line in the page footer/README (e.g. 'Photos: Name via Pexels'). An image without a log entry must not ship.",
    "Single-file rule still holds: prefer owner photos/CSS/SVG; only embed a stock URL that is in the source log, with descriptive alt text and loading=\"lazy\".",
  ].join("\n");
}
