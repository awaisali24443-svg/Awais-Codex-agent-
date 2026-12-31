import test from "node:test";
import assert from "node:assert/strict";
import { seoTitle, seoDescription, metaTags, localBusinessJsonLd, robotsTxt, sitemapXml, formatSeoGuidance } from "../modules/templates/seo.js";
import { selectDesign, formatDesignGuidance } from "../modules/templates/select.js";

test("title/description from supplied facts only, length capped", () => {
  assert.equal(seoTitle({ name: "Noor Coffee", service: "Coffee & chai", place: "Lahore" }), "Noor Coffee — Coffee & chai in Lahore");
  assert.equal(seoTitle({}), "Home");
  assert.ok(seoTitle({ name: "A".repeat(80) }).length <= 60);
  assert.equal(seoDescription({}), null);
  assert.match(seoDescription({ service: "Dental care", place: "Karachi", phone: "0300-123" }), /Dental care.*Karachi.*0300-123/);
  assert.ok(seoDescription({ description: "x ".repeat(200) }).length <= 160);
});
test("meta/OG: url/image only when real, dashboard noindex, escaping", () => {
  const m = metaTags({ name: 'A "B" <C>', service: "Bakery" }, "bakery");
  assert.match(m, /og:title/); assert.doesNotMatch(m, /og:image|canonical/);
  assert.doesNotMatch(m, /<C>/);
  const full = metaTags({ name: "Noor", url: "https://noor.example/", image: "https://noor.example/hero.jpg" }, "restaurant-cafe");
  assert.match(full, /og:image/); assert.match(full, /canonical/);
  assert.match(metaTags({ name: "Admin" }, "dashboard-crud"), /noindex/);
});
test("JSON-LD supplied-only: missing omitted, rating gated by source", () => {
  const ld = localBusinessJsonLd({ name: "Noor Coffee", place: "Lahore", rating: 4.9, reviewCount: 200 }, "restaurant-cafe");
  assert.equal(ld["@type"], "Restaurant");
  assert.equal(ld.aggregateRating, undefined); // no source = no rating
  assert.equal(ld.telephone, undefined); assert.equal(ld.geo, undefined);
  assert.equal(ld.address.addressLocality, "Lahore");
  const rated = localBusinessJsonLd({ name: "Noor", rating: 4.9, reviewCount: 200, ratingSource: "Google" }, "bakery");
  assert.equal(rated.aggregateRating.ratingValue, 4.9);
  assert.equal(localBusinessJsonLd({}, "bakery"), null);
  assert.equal(localBusinessJsonLd({ name: "Admin" }, "dashboard-crud"), null);
});
test("robots/sitemap need real base URL; guidance + select wiring", () => {
  assert.equal(robotsTxt("not-a-url"), null); assert.equal(sitemapXml(""), null);
  assert.match(robotsTxt("https://noor.example"), /Sitemap: https:\/\/noor\.example\/sitemap\.xml/);
  assert.match(sitemapXml("https://noor.example/", ["/", "/menu", "bad"]), /noor\.example\/menu/);
  assert.doesNotMatch(sitemapXml("https://noor.example", ["/"]), /bad/);
  assert.match(formatSeoGuidance("clinic"), /MedicalClinic/);
  assert.match(formatSeoGuidance("dashboard-crud"), /noindex/);
  const sel = selectDesign("bakery website in Lahore", "Dawn Brew Bakery");
  assert.equal(sel.seo.schemaType, "Bakery");
  assert.match(formatDesignGuidance(sel), /SEO \+ SCHEMA/);
});
