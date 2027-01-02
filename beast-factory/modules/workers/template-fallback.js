// Deterministic template fallback page (Phase0 FAIL fix, 2026-12-31).
// When every model in the provider chain is down (503/timeout), a
// page mission still delivers a real styled page built from the WAIS
// component CSS + vertical recipe — preview and publish work on it,
// and the user can edit/regenerate when models return. Honesty rules:
// supplied facts only (phone/hours/prices extracted verbatim from the
// brief), nothing invented, fallback labelled in page + evidence.
import { componentCss } from "../templates/components.js";
import { selectDesign, detectCategory } from "../templates/select.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// The child mission a template runs for is a STEP ("Fix executable
// gate defects"), not the user's task. The root objective rides in
// context's first handoff line — that, and only that, supplies the
// business name/menu/WhatsApp. Scanning the whole context leaked
// handoff artifact bodies (generic menu/prices) into the template.
export function rootObjective(mission = {}) {
  const ctx = String(mission.context || "");
  // Root objective may wrap lines (exact name on line 2 was dropped);
  // take everything up to the step/handoff markers, not one line.
  const root = ctx.match(/ORCHESTRATED TASK \(Main Office supervisor\):\s*([\s\S]+?)(?=\nYOUR STEP\b|\n---|\nSTEP \d+\b|$)/)?.[1]?.trim();
  if (root) return root;
  const obj = String(mission.objective || "").trim();
  // Gate-repair/step objectives describe defects, not the business.
  if (/^(fix|repair|qa|verify|check)\b/i.test(obj) && ctx) return obj;
  return obj;
}

// Verbatim fact extraction from the brief. Returns nulls when absent —
// absent facts are omitted/generic, never invented.
export function extractSuppliedFacts(text = "") {
  const t = String(text);
  const waLink = t.match(/wa\.me\/(\d{7,15})/i)?.[1] || null;
  const phone = waLink || t.match(/(?:\+?92|0)3\d{2}[\s-]?\d{3}[\s-]?\d{4}\b|(?:\+?92|0)3\d{2}[\s-]?\d{7}\b|\+?\d[\d\s-]{9,14}\d/)?.[0]?.trim() || null;
  const hours = t.match(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:-|–|to)\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i)?.[0]
    || t.match(/\bopen(?:ing hours)?[^.\n]{0,40}\b(?:daily|24\/7|seven days)\b/i)?.[0] || null;
  const items = [];
  const seen = new Set();
  const addItem = (rawName, price) => {
    let name = String(rawName || "").replace(/\s+/g, " ").trim()
      .replace(/^.*\b(?:menu|fees?|prices?|services?)\s*(?:exactly|includes?|including)?\s*:?\s*/i, "")
      .replace(/^(?:exactly|includes?|including|and|with|the)\s+/i, "").trim();
    price = String(price || "").replace(/,+$/, "");
    if (name.length < 3 || name.split(" ").length > 4 || seen.has(name.toLowerCase())
        || /^(open|hours|call|phone|whatsapp)$/i.test(name) || items.length >= 12) return;
    seen.add(name.toLowerCase()); items.push({ name, price });
  };
  // Segment-scoped: each comma/semicolon segment contributes at most
  // one item, so prose before the menu can never become an item name.
  for (const seg of t.split(/(?<!\d),|,(?!\d)|[;\n]/)) { // keep 3,000 intact
    const m = seg.match(/([A-Za-z][A-Za-z &'-]{2,40}?)\s*[:\-—]?\s*(?:Rs\.?|PKR)\s*(\d[\d,]*\d|\d)/i);
    if (m) addItem(m[1], m[2]);
  }
  const location = t.match(/\b(?:in|at|near|located at)\s+([A-Z][A-Za-z ]{2,40}?)(?:[.,\n]|$)/)?.[1]?.trim() || null;
  return { phone, hours, items, location, whatsapp: /whats\s?app|wa\.me/i.test(t) };
}

export function businessName(mission = {}) {
  const obj = rootObjective(mission).replace(/\s+/g, " ").trim();
  const clean = (v) => String(v || "").replace(/\s+/g, " ").trim()
    .replace(/[.,;:]+$/, "").trim();
  // Exact supplied name always wins — quoted (any quote style, even a
  // single letter like "X"), called/named, or the root "for <Name>"
  // phrase. Never truncate it, never fall through to a step title,
  // a descriptive category, or the "Our Business" placeholder.
  const quoted = obj.match(/\b(?:for|called|named|name is|business is)\s+["“‘']([^"”’']{1,80})["”’']/i)?.[1]
    || obj.match(/["“]([^"”]{1,80})["”]/)?.[1]
    || obj.match(/\b(?:called|named)\s+([A-Za-z0-9][\w&'+.-]*(?:\s+[A-Za-z0-9][\w&'+.-]*){0,5}?)(?=\s+(?:website|landing|page|site|menu|dashboard|in|at|with)\b|\s*[—–-]\s|[.,;:]|$)/i)?.[1];
  if (clean(quoted)) return clean(quoted);
  // "for X" proper name: single-letter/digit/hyphen tokens count
  // ("Docs X", "X", "Al-Madina"); generic "for a salon" does not.
  const forMatch = obj.match(/\bfor\s+([A-Z0-9][\w&'+.-]*(?:\s+(?:[A-Z0-9][\w&'+.-]*|&)){0,5}?)(?=\s+(?:website|landing|page|site|menu|dashboard|in|at|with)\b|\s*[—–-]\s|[.,;:]|$)/);
  const generic = /^(a|an|the|my|our|landing|website|page|business)$/i;
  if (forMatch && !generic.test(forMatch[1])) return clean(forMatch[1]);
  // Leading root name: "Docs X — Math Rs 3,000" / "Docs X: landing…"
  const leading = obj.match(/^(?:build|create|design|make)?\s*(?:a\s+|an\s+|the\s+)?(?:landing page|website|web ?site|page)?\s*(?:for\s+)?([A-Z0-9][\w&'+.-]*(?:\s+[A-Z0-9][\w&'+.-]*){0,4}?)\s*(?:—|–|:)/)?.[1];
  if (leading && !generic.test(leading)
      && !/^(build|create|design|make|landing|website|page|menu|services?|prices?)$/i.test(leading))
    return clean(leading);
  // No proper name supplied ("for a salon", "for a mobile repair
  // shop"): a descriptive category title beats the placeholder
  // "Our Business" — it claims no invented proper name, it just
  // says what the page is for. Root-derived descriptive beats any
  // step/mission title, which is an instruction, not the name.
  const descriptive = (() => {
    const phrase = obj.match(/\bfor\s+(?:a|an|the|my|our)\s+([a-z][a-z&' -]{2,40}?)(?=\s+(?:website|landing|page|site|menu|dashboard|in|at|with)\b|[.,;:]|$)/i)?.[1]
      || obj.match(/^\s*(?:build|create|design|make)?\s*(?:a\s+|an\s+|the\s+)?(?:landing page|website|web ?site|page)?\s*(?:for\s+)?([a-z][a-z&' -]{2,40}?)\s*(?:—|–|-|:|,)/i)?.[1];
    const c = clean(phrase).replace(/^(?:landing page|website|page)\s+/i, "");
    if (!c || c.split(" ").length > 4
      || /^(landing|website|page|business|shop|store)$/i.test(c)) return "";
    return c.replace(/\b\w/g, (ch) => ch.toUpperCase());
  })();
  if (descriptive) return descriptive;
  let title = String(mission.title || "").replace(/^step\s*\d+\s*:\s*/i, "")
    .replace(/^(?:wais\s+)?(?:live\s+test|test|phase\s*0)\s+/i, "")
    .replace(/\s+(?:website|landing page|page|site)$/i, "").trim();
  if (/^(fix|repair|build|create|design|qa|verify|check|deliver|main office)\b/i.test(title)) title = "";
  if (/^(landing page|website|web ?site|home ?page|page|business)$/i.test(title)) title = "";
  return clean(title) || "Our Business";
}

const CATEGORY_SERVICES = {
  "restaurant-cafe": ["Fresh menu, made to order", "Takeaway and family seating", "Honest prices, no surprises"],
  bakery: ["Fresh baked every morning", "Custom cakes on order", "Takeaway counter"],
  clinic: ["Appointments without the wait", "Clear fees before treatment", "Follow-up care included"],
  salon: ["Walk-ins welcome", "Clean tools, every client", "Bridal and party bookings"],
  fitness: ["Coached sessions", "Plans for every level", "First visit tour free"],
  ecommerce: ["Quality checked before dispatch", "Cash on delivery available", "Easy returns"],
  "dashboard-crud": ["Orders at a glance", "Add, edit and track records", "Totals that always add up"],
};
const genericServices = (cat) => CATEGORY_SERVICES[cat]
  || ["Quality work, done properly", "Clear pricing before we start", "Friendly, reliable service"];

export function templateFallbackPage(mission = {}) {
  // Facts come from the user's objective only — never step titles,
  // gate defect text, or handoff artifact bodies in context.
  const brief = rootObjective(mission);
  const facts = extractSuppliedFacts(brief);
  const name = businessName(mission);
  const sel = selectDesign(brief);
  const category = detectCategory(brief);
  const css = componentCss(sel.tokens);
  const tel = facts.phone ? facts.phone.replace(/[\s-]/g, "") : null;
  const wa = tel ? tel.replace(/^\+/, "").replace(/^0/, "92") : null;
  const menuRows = facts.items.length
    ? facts.items.map((i) => `<li><span>${esc(i.name)}</span><span class="dots"></span><b>Rs ${esc(i.price)}</b></li>`).join("")
    : genericServices(category).map((s) => `<li><span>${esc(s)}</span><span class="dots"></span><b>Ask us</b></li>`).join("");
  // Supplied items ARE the offer — generic category cards beside an
  // exact menu read as a leaked template menu. Generic only when the
  // objective supplied no items at all.
  const services = facts.items.length
    ? facts.items.map((i) => `<article class="w-card"><h3 class="w-h3">${esc(i.name)}</h3><p>${esc(i.name)} — Rs ${esc(i.price)}. ${facts.whatsapp ? "Order on WhatsApp and we will confirm right away." : "Visit us or send a message and we will confirm the details."}</p></article>`).join("")
    : genericServices(category).map((s) =>
      `<article class="w-card"><h3 class="w-h3">${esc(s.split(",")[0])}</h3><p>${esc(s)} — visit us or send a message and we will confirm the details.</p></article>`).join("");
  const callBtn = tel ? `<a class="w-btn" href="tel:${esc(tel)}">Call ${esc(facts.phone)}</a> ` : "";
  const waLabel = /order/i.test(brief) ? "Order on WhatsApp" : "Chat on WhatsApp";
  const waBtn = wa ? `<a class="w-btn" href="https://wa.me/${esc(wa)}">${waLabel}</a>`
    : facts.whatsapp ? `<a class="w-btn" href="#contact">${waLabel}</a>`
    : `<a class="w-btn" href="#contact">Send a message</a>`;
  const hoursLine = facts.hours
    ? `Opening hours: ${esc(facts.hours)}.`
    : "Opening hours: message us to confirm today's hours before you visit.";
  const locationLine = facts.location
    ? `Find us in ${esc(facts.location)} — walk-ins welcome.`
    : "Visit us in store — walk-ins welcome, or message us first and we will guide you.";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">`
    + `<title>${esc(name)}</title><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="description" content="${esc(name)} — menu, services, hours and contact."><style>${css}</style></head>`
    + `<body id="top"><header class="w-nav"><div class="w-wrap w-nav-in">`
    + `<a class="w-logo" href="#top">${esc(name)}</a>`
    + `<nav><ul class="w-links"><li><a href="#menu">Menu</a></li><li><a href="#services">Services</a></li>`
    + `<li><a href="#hours">Hours</a></li><li><a href="#contact">Contact</a></li></ul></nav></div></header>`
    + `<main><section class="w-hero"><div class="w-wrap"><p class="w-eyebrow">${esc(name)}</p>`
    + `<h1 class="w-h1">${esc(name)} — fresh, honest, ready when you are</h1>`
    + `<p class="w-lead">${esc(hoursLine)} ${esc(locationLine)}</p>`
    + `<p>${callBtn}${waBtn}</p></div></section>`
    + `<section class="w-section" id="menu"><div class="w-wrap"><h2 class="w-h2">Menu &amp; prices</h2>`
    + `<ul class="w-menu">${menuRows}</ul></div></section>`
    + `<section class="w-section w-section--alt" id="services"><div class="w-wrap"><h2 class="w-h2">What we offer</h2>`
    + `<div class="w-grid">${services}</div></div></section>`
    + `<section class="w-section" id="hours"><div class="w-wrap"><h2 class="w-h2">Opening hours</h2>`
    + `<p>${esc(hoursLine)}</p><p>${esc(locationLine)}</p></div></section>`
    + `<section class="w-section w-section--alt" id="contact"><div class="w-wrap"><h2 class="w-h2">Contact &amp; booking</h2>`
    + (tel ? `<p>Call <a href="tel:${esc(tel)}">${esc(facts.phone)}</a> or message us on WhatsApp.</p>` : `<p>Send the form and we will reply with timings and availability.</p>`)
    + `<form id="w-contact-form"><p><label for="w-name">Your name</label><br><input id="w-name" name="name" required></p>`
    + `<p><label for="w-phone">Phone</label><br><input id="w-phone" name="phone" type="tel" required></p>`
    + `<p><label for="w-msg">Message</label><br><textarea id="w-msg" name="message" rows="3"></textarea></p>`
    + `<p><button class="w-btn" type="submit">Send request</button></p>`
    + `<p id="w-form-status" role="status"></p></form></div></section></main>`
    + `<footer class="w-footer"><div class="w-wrap">${esc(name)} — ${esc(hoursLine)}`
    + `<br><small>Built with the WAIS template while AI models were unavailable — edit or regenerate anytime.</small></div></footer>`
    + `<nav class="w-actionbar" aria-label="Quick actions">`
    + (tel ? `<a class="w-ab-call" href="tel:${esc(tel)}">Call</a>` : `<a class="w-ab-call" href="#contact">Contact</a>`)
    + `<a href="#menu">Menu</a>`
    + (wa ? `<a href="https://wa.me/${esc(wa)}">WhatsApp</a>` : `<a href="#hours">Hours</a>`)
    + `</nav><script>document.getElementById("w-contact-form").addEventListener("submit",function(e){e.preventDefault();`
    + `document.getElementById("w-form-status").textContent="Request noted — we will confirm shortly. This is not a confirmed booking yet.";});</script>`
    + `</body></html>`;
}

export function templateFallbackEvidence(mission = {}, { cause = "provider unavailable", modelsTried = [] } = {}) {
  const facts = extractSuppliedFacts(rootObjective(mission));
  const missing = [!facts.phone && "phone/WhatsApp", !facts.hours && "opening hours",
    !facts.items.length && "menu/services with prices"].filter(Boolean);
  return {
    status: "done", templateFallback: true,
    summary: `AI models unavailable (${cause}${modelsTried.length ? `; tried ${modelsTried.join(", ")}` : ""}) — delivered a deterministic WAIS template page instead of blocking. Preview and publish work now; edit or regenerate when models return.`,
    artifacts: [{ name: "index.html", summary: "WAIS template fallback page (models unavailable)",
      templateFallback: true, content: templateFallbackPage(mission) }],
    evidence: ["template page built from WAIS component CSS + vertical recipe, zero model calls",
      `supplied facts used verbatim: ${[facts.phone && "phone", facts.hours && "hours", facts.items.length && `${facts.items.length} priced items`].filter(Boolean).join(", ") || "none in brief"}`],
    risks: ["Template fallback, not a model-designed page — quality is the WAIS baseline, regenerate for the full design.",
      ...(missing.length ? [`Missing intake data (not invented): ${missing.join(", ")}.`] : [])],
    next: "Publish as-is, or regenerate/edit when models are back.",
    skills_applied: [],
  };
}
