// SEO + schema system for local business sites. Hard rule: schema and
// meta contain ONLY supplied facts — a missing fact means the field is
// omitted, never invented (no fake ratings, hours, geo, prices).
// Original WAIS patterns; single-file sites get meta/OG/JSON-LD inline,
// sitemap/robots apply when published on a real domain.
export const SCHEMA_TYPES = {
  "restaurant-cafe": "Restaurant", bakery: "Bakery", clinic: "MedicalClinic",
  salon: "HairSalon", fitness: "ExerciseGym", ecommerce: "Store",
  "real-estate": "RealEstateAgent", education: "EducationalOrganization",
  legal: "LegalService", agency: "ProfessionalService",
  "home-services": "HomeAndConstructionBusiness", booking: "LocalBusiness",
  "landing-saas": "Organization", "dashboard-crud": null,
};
const clean = (v, max = 300) => {
  const s = String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max);
  return s || null;
};
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
const isUrl = (v) => /^https?:\/\/[^\s"'<>]+$/i.test(String(v || ""));
// Title: "Business — Service in Place" from supplied parts only, <=60 chars.
export function seoTitle(facts = {}) {
  const parts = [clean(facts.name, 60),
    [clean(facts.service, 40), clean(facts.place, 30) && `in ${clean(facts.place, 30)}`].filter(Boolean).join(" ") || null]
    .filter(Boolean);
  let t = parts.join(" — ") || "Home";
  if (t.length > 60) t = t.slice(0, 57).replace(/\s+\S*$/, "") + "…";
  return t;
}
// Description: supplied summary trimmed to 150-160, else built only
// from supplied service/place/hours/phone facts. Null if nothing real.
export function seoDescription(facts = {}) {
  let d = clean(facts.description, 400);
  if (!d) {
    const bits = [clean(facts.service), clean(facts.place) && `in ${clean(facts.place)}`,
      clean(facts.hours) && `Open ${clean(facts.hours)}`, clean(facts.phone) && `Call ${clean(facts.phone)}`]
      .filter(Boolean);
    d = bits.length ? bits.join(". ") + "." : null;
  }
  if (d && d.length > 160) d = d.slice(0, 157).replace(/\s+\S*$/, "") + "…";
  return d;
}
// Meta + Open Graph tags. og:image/url only when a real URL is supplied
// (published link / owner photo) — never a stock or placeholder URL.
export function metaTags(facts = {}, category) {
  const title = seoTitle(facts), desc = seoDescription(facts);
  const lines = [`<title>${esc(title)}</title>`];
  if (desc) lines.push(`<meta name="description" content="${esc(desc)}">`);
  if (category === "dashboard-crud") lines.push(`<meta name="robots" content="noindex,nofollow">`);
  lines.push(`<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${esc(title)}">`);
  if (desc) lines.push(`<meta property="og:description" content="${esc(desc)}">`);
  if (isUrl(facts.url)) lines.push(`<meta property="og:url" content="${esc(facts.url)}">`,
    `<link rel="canonical" href="${esc(facts.url)}">`);
  if (isUrl(facts.image)) lines.push(`<meta property="og:image" content="${esc(facts.image)}">`,
    `<meta name="twitter:card" content="summary_large_image">`);
  else lines.push(`<meta name="twitter:card" content="summary">`);
  return lines.join("\n");
}
// LocalBusiness JSON-LD from supplied facts only. Returns null when
// there is no business name or category is private (dashboard).
// aggregateRating only with supplied rating+count AND source note.
export function localBusinessJsonLd(facts = {}, category) {
  const type = category in SCHEMA_TYPES ? SCHEMA_TYPES[category] : "LocalBusiness";
  const name = clean(facts.name, 120);
  if (!type || !name) return null;
  const ld = { "@context": "https://schema.org", "@type": type, name };
  const put = (k, v) => { if (v) ld[k] = v; };
  put("description", seoDescription(facts));
  put("telephone", clean(facts.phone, 30));
  if (isUrl(facts.url)) ld.url = facts.url;
  if (isUrl(facts.image)) ld.image = facts.image;
  if (clean(facts.street) || clean(facts.place)) {
    ld.address = { "@type": "PostalAddress" };
    put2(ld.address, "streetAddress", clean(facts.street));
    put2(ld.address, "addressLocality", clean(facts.place));
    put2(ld.address, "addressRegion", clean(facts.region));
    put2(ld.address, "postalCode", clean(facts.postalCode, 20));
    put2(ld.address, "addressCountry", clean(facts.country, 60));
  }
  if (Number.isFinite(facts.lat) && Number.isFinite(facts.lng))
    ld.geo = { "@type": "GeoCoordinates", latitude: facts.lat, longitude: facts.lng };
  if (Array.isArray(facts.openingHours) && facts.openingHours.length)
    ld.openingHours = facts.openingHours.map((h) => clean(h, 60)).filter(Boolean);
  put("priceRange", clean(facts.priceRange, 20));
  put("servesCuisine", clean(facts.cuisine, 60));
  if (Array.isArray(facts.sameAs)) {
    const links = facts.sameAs.filter(isUrl);
    if (links.length) ld.sameAs = links;
  }
  const rating = Number(facts.rating), count = Number(facts.reviewCount);
  if (rating > 0 && rating <= 5 && count > 0 && clean(facts.ratingSource))
    ld.aggregateRating = { "@type": "AggregateRating", ratingValue: rating, reviewCount: count };
  return ld;
}
const put2 = (obj, k, v) => { if (v) obj[k] = v; };
// JSON.stringify alone is NOT safe inside <script>: a supplied value
// containing "</script>" (any case/spacing) terminates the element and
// the rest is parsed as HTML — stored XSS on the generated page.
// "<!--" can likewise flip the parser into script-data-escaped state.
// Escape <, >, & as \uXXXX (valid JSON string escapes, so JSON.parse
// and search engines see the exact original values) and also
// U+2028/U+2029, which are line terminators if the JSON is ever
// inlined as JS. Escaping every "<" covers </script>, <script, <!--.
const JSON_SCRIPT_ESCAPES = {
  "<": "\\u003c", ">": "\\u003e", "&": "\\u0026",
  "\u2028": "\\u2028", "\u2029": "\\u2029",
};
export function safeJsonForScript(value) {
  const json = JSON.stringify(value);
  if (json === undefined) return "null";
  return json.replace(/[<>&\u2028\u2029]/g, (ch) => JSON_SCRIPT_ESCAPES[ch]);
}
export function jsonLdScript(facts = {}, category) {
  const ld = localBusinessJsonLd(facts, category);
  return ld ? `<script type="application/ld+json">${safeJsonForScript(ld)}</script>` : "";
}
// Publish-time files: only with a real published base URL.
export function robotsTxt(baseUrl) {
  if (!isUrl(baseUrl)) return null;
  const base = String(baseUrl).replace(/\/$/, "");
  return `User-agent: *\nAllow: /\nSitemap: ${base}/sitemap.xml\n`;
}
export function sitemapXml(baseUrl, paths = ["/"]) {
  if (!isUrl(baseUrl)) return null;
  const base = String(baseUrl).replace(/\/$/, "");
  const urls = [...new Set(paths)].filter((p) => typeof p === "string" && p.startsWith("/"))
    .map((p) => `  <url><loc>${esc(base + p)}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}
export function formatSeoGuidance(category) {
  if (category === "dashboard-crud")
    return "SEO: private dashboard — <title> only + robots noindex,nofollow; no OG marketing tags, no schema, never index records.";
  const type = SCHEMA_TYPES[category] || "LocalBusiness";
  return [
    `SEO + SCHEMA (${category || "local"}; schema.org type ${type}):`,
    `Head: <title> "Business — Service in Place" (<=60 chars, supplied words only), meta description 150-160 chars built ONLY from supplied service/place/hours/phone, og:type/title/description; og:url+canonical and og:image ONLY when the real published URL / owner photo URL exists — no placeholder or stock og:image.`,
    `JSON-LD ${type}: name + only supplied telephone/address/openingHours/geo/priceRange/sameAs; omit every missing field. aggregateRating ONLY with supplied rating + review count + source (e.g. Google); otherwise no rating anywhere in schema or copy.`,
    `Local signals on page must match schema exactly (same name, phone, address, hours — NAP consistency); phone as tel: link, address links to maps query of the supplied address only.`,
    `On publish to a real domain: robots.txt (Allow + Sitemap line) and sitemap.xml with published paths only; unpublished/private versions stay noindex. No keyword stuffing, no hidden text, no fake reviews/FAQ schema.`,
  ].join("\n");
}
