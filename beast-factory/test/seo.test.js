import test from "node:test";
import assert from "node:assert/strict";
import { seoTitle, seoDescription, metaTags, localBusinessJsonLd, jsonLdScript, safeJsonForScript, robotsTxt, sitemapXml, formatSeoGuidance } from "../modules/templates/seo.js";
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
test("JSON-LD script: </script> / <!-- in supplied facts cannot break out (stored XSS)", () => {
  const payloads = [
    'Evil </script><script>alert(1)</script>',
    'Evil </ScRiPt ><img src=x onerror=alert(1)>',
    'Evil <!-- <script>alert(1)</script> -->',
    'Evil </script\n><svg onload=alert(1)>',
    'A & B <C> "quoted" \\ backslash',
  ];
  for (const name of payloads) {
    const html = jsonLdScript({ name }, "bakery");
    // Exactly one script element: the ld+json one we emitted.
    assert.equal(html.match(/<script/gi).length, 1, name);
    assert.equal(html.match(/<\/script/gi).length, 1, name);
    assert.ok(html.startsWith('<script type="application/ld+json">'), name);
    assert.ok(html.endsWith("</script>"), name);
    const inner = html.slice('<script type="application/ld+json">'.length, -"</script>".length);
    // No raw markup-significant chars survive inside the JSON.
    assert.doesNotMatch(inner, /[<>&]/, name);
    assert.doesNotMatch(inner, /<!--/, name);
    // Escaping is lossless: parsers/search engines see the original name
    // (clean() only collapses whitespace runs, e.g. the \n payload).
    assert.equal(JSON.parse(inner).name, name.replace(/\s+/g, " ").trim(), name);
  }
  // Malicious values in fields other than name are escaped too.
  const html = jsonLdScript({
    name: "Noor", description: "</script><script>alert(1)</script>",
    street: "<!--x-->", place: "Lahore</script>", cuisine: "A&B <fusion>",
    openingHours: ["Mo-Fr </script>"], priceRange: "<$$>",
  }, "restaurant-cafe");
  assert.equal(html.match(/<\/script/gi).length, 1);
  const inner = html.slice('<script type="application/ld+json">'.length, -"</script>".length);
  assert.doesNotMatch(inner, /[<>&\u2028\u2029]/);
  const ld = JSON.parse(inner);
  assert.equal(ld.description, "</script><script>alert(1)</script>");
  assert.equal(ld.address.streetAddress, "<!--x-->");
  assert.equal(ld.servesCuisine, "A&B <fusion>");
  assert.match(inner, /\\u003c\/script\\u003e/);
  assert.match(inner, /\\u0026/);
  // No schema = no script at all, unchanged.
  assert.equal(jsonLdScript({}, "bakery"), "");
  assert.equal(jsonLdScript({ name: "Admin" }, "dashboard-crud"), "");
  // Ordinary facts still produce parseable JSON-LD.
  const ok = jsonLdScript({ name: "Noor Coffee", place: "Lahore" }, "restaurant-cafe");
  assert.equal(JSON.parse(ok.slice('<script type="application/ld+json">'.length, -"</script>".length))["@type"], "Restaurant");
});
test("safeJsonForScript escapes <, >, &, U+2028, U+2029 losslessly", () => {
  const value = { a: "</script><!-- & <b>", b: "line\u2028sep\u2029para", c: [1, "x>y"] };
  const json = safeJsonForScript(value);
  assert.doesNotMatch(json, /[<>&\u2028\u2029]/);
  assert.match(json, /\\u003c\/script\\u003e\\u003c!-- \\u0026 \\u003cb\\u003e/);
  assert.match(json, /line\\u2028sep\\u2029para/);
  assert.deepEqual(JSON.parse(json), value);
  assert.equal(safeJsonForScript(undefined), "null");
  assert.equal(safeJsonForScript("plain"), '"plain"');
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
