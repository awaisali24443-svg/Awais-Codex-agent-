// Copywriting system per vertical: headline formulas, CTA, proof and
// FAQ patterns with a hard no-fake-claims contract. Formulas use
// {slots} filled ONLY from supplied facts; an unfilled slot means the
// line is dropped, never invented. Original WAIS patterns.
export const NO_FAKE_RULES = [
  "Never invent ratings, review counts, years in business, customer/patient/student counts, awards, certifications, prices, discounts, guarantees or testimonials.",
  "Superlatives (#1, best, top-rated, cheapest, fastest) only if the brief supplies verifiable proof; otherwise use specific facts (menu, hours, location, services).",
  "Testimonials only verbatim from supplied reviews with reviewer name + source; no supplied reviews = no reviews section, use process/facts proof instead.",
  "Health/legal/finance: no outcome promises (cure, guaranteed result, guaranteed admission/income); describe services, process and credentials supplied.",
  "Urgency/scarcity (limited, today only, hurry) only if a real deadline/stock fact is supplied.",
  "Every number on the page must trace to the brief or computed data; if unsure, omit the number.",
];
const V = (headlines, subhead, cta, proof, faq, banned = []) =>
  ({ headlines, subhead, cta, proof, faq, banned });
export const COPY_SYSTEMS = {
  "restaurant-cafe": V(
    ["{signature} in {place}, made fresh {when}", "{business} — {cuisine} worth the trip", "Hot {signature}, ready when you are"],
    "Menu, prices and hours up front; order in one tap.",
    { primary: "Call to order", secondary: "WhatsApp order", repeat: "after menu" },
    ["real reviews with name+source", "menu prices", "hours/location", "photos of actual food"],
    ["Do you deliver? (areas/fees only if supplied)", "What are your hours?", "Where are you located / parking?", "Do you take reservations?"]),
  bakery: V(
    ["Baked fresh {when} in {place}", "Custom cakes, ordered in minutes", "{business}: {signature} and more"],
    "See today's bakes with prices and sizes; order on WhatsApp.",
    { primary: "Order on WhatsApp", secondary: "See products & prices", repeat: "after products" },
    ["real reviews with name+source", "price+size on every product", "custom-cake lead time if supplied"],
    ["How much notice for a custom cake?", "What sizes/prices?", "Do you deliver?", "Eggless / sugar-free options? (only if supplied)"]),
  clinic: V(
    ["{service} in {place} — book your visit", "Care from {doctor}, {qualification}", "{business}: timings, fees, appointments"],
    "Services, doctor timings and fees stated plainly; book or call.",
    { primary: "Book appointment", secondary: "Call the clinic", repeat: "after services" },
    ["doctor name/qualification/timings verbatim", "real patient reviews with source", "fee or 'fee on visit'"],
    ["What are the doctor's timings?", "What is the consultation fee?", "Do I need an appointment?", "Where is the clinic?"],
    ["cure/guaranteed treatment", "painless guaranteed", "best doctor/dentist"]),
  salon: V(
    ["{service} in {place}, book your chair", "Look sharp: {signature} at {business}", "Hair, skin and grooming — prices up front"],
    "Services with prices and durations; book on WhatsApp or call.",
    { primary: "Book on WhatsApp", secondary: "Call to book", repeat: "after services" },
    ["real reviews with name+source", "price list", "real work photos"],
    ["Do I need an appointment?", "What are your prices?", "How long does {service} take?", "Where are you located?"]),
  fitness: V(
    ["Train in {place}: {program} for every level", "{business} — coaching, classes, timings", "Start {program} this week"],
    "Programs, class timings and fees stated plainly; first step is a message.",
    { primary: "Message to join", secondary: "See programs & fees", repeat: "after programs" },
    ["real member reviews with source", "trainer credentials if supplied", "timings/fees"],
    ["What are the fees?", "Class timings?", "Is there a trial? (only if supplied)", "What should I bring?"],
    ["guaranteed weight loss", "lose X kg in Y days", "transform in 30 days"]),
  ecommerce: V(
    ["{product} — {key benefit}, delivered", "{business}: shop {category} with clear prices", "Order {product} in minutes"],
    "Price, delivery and returns stated before checkout; no surprises.",
    { primary: "Order now", secondary: "WhatsApp to order", repeat: "after products" },
    ["real reviews with name+source", "delivery/return terms if supplied", "price on every product"],
    ["Delivery time and charges?", "Cash on delivery? (only if supplied)", "Returns/exchange policy?", "How do I order?"],
    ["free delivery (unless supplied)", "sale ends today (unless supplied)", "#1 selling"]),
  "real-estate": V(
    ["{property type} in {place} — {price/size}", "Homes in {place}, details up front", "{business}: buy, rent, visit"],
    "Price, size, location and photos for every listing; book a visit.",
    { primary: "Book a visit", secondary: "Call / WhatsApp", repeat: "after listings" },
    ["listing facts verbatim", "real photos", "agent name/contact"],
    ["Is it available?", "Total price / rent + deposit?", "Can I visit today?", "Documents required? (only if supplied)"],
    ["guaranteed appreciation", "best investment", "prices will rise"]),
  education: V(
    ["{course} in {place} — batches open", "Learn {skill} with {business}", "{course}: syllabus, timings, fees"],
    "Course outline, teacher, timings and fees stated plainly.",
    { primary: "Message to enrol", secondary: "See courses & fees", repeat: "after courses" },
    ["teacher credentials if supplied", "real student reviews with source", "syllabus"],
    ["Fees and duration?", "Batch timings?", "Online or on campus?", "Certificate? (only if supplied)"],
    ["guaranteed job/admission", "100% result", "top institute"]),
  legal: V(
    ["{practice area} counsel in {place}", "{business}: clear advice, stated fees", "Book a consultation with {lawyer}"],
    "Practice areas, process and consultation terms stated plainly.",
    { primary: "Book consultation", secondary: "Call the office", repeat: "after services" },
    ["credentials/bar enrolment if supplied", "process steps", "office hours/location"],
    ["Consultation fee?", "What documents should I bring?", "How long does {matter} take? (no promises)", "Office location/hours?"],
    ["guaranteed win/result", "best lawyer", "100% success"]),
  agency: V(
    ["We build {deliverable} for {audience}", "{business}: {service} with proof, not promises", "{deliverable} that {outcome}"],
    "Services, process and real work samples; start with a message.",
    { primary: "Start a project", secondary: "See our work", repeat: "after work" },
    ["real portfolio pieces", "client names only if supplied/permitted", "process + timeline if supplied"],
    ["What does it cost? (ranges only if supplied)", "How long does it take?", "What do you need from us?", "Revisions? (only if supplied)"],
    ["guaranteed sales/leads", "#1 agency", "10x growth guaranteed"]),
  "home-services": V(
    ["{service} in {place} — call, we come", "{business}: {service} with stated rates", "Fixed right: {service} near you"],
    "Services, areas covered and rates/visit fee stated plainly.",
    { primary: "Call now", secondary: "WhatsApp your problem", repeat: "after services" },
    ["real reviews with name+source", "areas covered", "rate/visit fee if supplied"],
    ["Which areas do you cover?", "Visit/inspection fee?", "How fast can you come? (only if supplied)", "Warranty on work? (only if supplied)"],
    ["cheapest in town", "24/7 (unless supplied)", "guaranteed same-day (unless supplied)"]),
  "dashboard-crud": V(
    ["{entity} at a glance", "Manage {entity}: add, edit, totals"],
    "Counts and totals computed from real records; empty state tells the next action.",
    { primary: "Add {entity}", secondary: "Search / filter", repeat: "table header" },
    ["computed counts/totals only", "empty + error states"],
    [],
    ["fake sample totals presented as real", "invented records"]),
  booking: V(
    ["Book {service} in {place} in a minute", "{business}: pick a time, we confirm"],
    "Services, durations and prices before you book; confirmation stated honestly.",
    { primary: "Book now", secondary: "Call to book", repeat: "after services" },
    ["real reviews with source", "price+duration per service"],
    ["How do I reschedule/cancel?", "Do I pay in advance? (only if supplied)", "How long is {service}?"]),
  "landing-saas": V(
    ["{product}: {outcome} without {pain}", "{outcome} for {audience}", "Do {job} in {time} — {product}"],
    "What it does, who it is for, price and next step — above the fold.",
    { primary: "Get started", secondary: "See how it works", repeat: "after features/pricing" },
    ["real user quotes with name+source", "pricing verbatim", "feature facts, no invented metrics"],
    ["How much does it cost?", "Is there a free plan/trial? (only if supplied)", "How do I start?", "Can I cancel? (terms if supplied)"],
    ["trusted by thousands (unless supplied)", "#1 platform", "guaranteed ROI"]),
};
export const copyForCategory = (category) => COPY_SYSTEMS[category] || COPY_SYSTEMS["landing-saas"];
// Lint generated copy for fake-claim tells. Returns violations list;
// supplied facts can whitelist exact phrases via `allowed` substrings.
const FAKE_PATTERNS = [
  [/#\s?1\b|number one|best in (town|city)|top[- ]rated|cheapest|fastest/i, "unproven superlative"],
  [/\b\d+(\.\d+)?\s*(★|stars?|rating)\b|rated \d/i, "invented rating"],
  [/\b\d+\+?\s*(happy )?(customers|clients|patients|students|users|members)\b/i, "invented count"],
  [/\b\d+\+?\s*years? (of )?experience\b/i, "invented years"],
  [/guarantee[ds]?\b[^.]{0,40}(result|cure|win|income|sales|weight|admission|job)/i, "outcome guarantee"],
  [/award[- ]winning|certified (best|top)/i, "invented award/certification"],
  [/lorem ipsum|placeholder|your (headline|text) here/i, "placeholder copy"],
  [/limited time|hurry|only today|sale ends/i, "unproven urgency"],
];
export function lintCopy(text = "", allowed = []) {
  const t = String(text); const out = [];
  for (const [re, label] of FAKE_PATTERNS) {
    const m = t.match(re);
    if (m && !allowed.some((a) => a && m[0].toLowerCase().includes(String(a).toLowerCase())))
      out.push({ label, match: m[0] });
  }
  return out;
}
export function formatCopyGuidance(category) {
  const c = copyForCategory(category);
  return [
    `COPYWRITING SYSTEM (${category || "landing-saas"}):`,
    `Headline formulas (pick one, fill {slots} ONLY from supplied facts; unfilled slot = drop that line): ${c.headlines.join(" | ")}`,
    `Subhead: ${c.subhead}`,
    `CTA: primary "${c.cta.primary}", secondary "${c.cta.secondary}", repeat ${c.cta.repeat}. Verb + object, no "Submit"/"Click here".`,
    `Proof (only these, only if supplied): ${c.proof.join("; ")}.`,
    c.faq.length ? `FAQ (answer ONLY from supplied facts; unanswerable question = omit it): ${c.faq.join(" | ")}` : "No FAQ section for this vertical.",
    c.banned.length ? `Banned for this vertical: ${c.banned.join("; ")}.` : "",
    `NO FAKE CLAIMS: ${NO_FAKE_RULES.join(" ")}`,
  ].filter(Boolean).join("\n");
}
