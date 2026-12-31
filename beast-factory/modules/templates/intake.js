// Intake checklist (P0 research roadmap): the ranked real-data assets
// that most improve generated UI. Used by the Studio composer panel
// (public/app-js/intake.js mirrors these items) and injected into
// generation guidance so the model uses supplied facts verbatim and
// reports missing assets instead of inventing them.
import { formatLogoGuidance } from "./logo.js";
import { formatReferenceGuidance } from "./reference.js";
export const INTAKE_CHECKLIST = [
  { id: "photos", label: "5+ real photos", hint: "storefront, interior, owner/team, hero product, menu board — phone photos are fine" },
  { id: "menu", label: "Menu / services with prices", hint: "exact item names + prices; clinic: services + fees" },
  { id: "hours", label: "Opening hours + address", hint: "per-day hours, area/landmark for directions" },
  { id: "phone", label: "Phone + WhatsApp number", hint: "the number customers should call/message" },
  { id: "reviews", label: "Real reviews", hint: "screenshot or link + rating + source (Google etc.) — never invented" },
  { id: "brand", label: "Logo + brand colors", hint: "logo file or signage photo; colors if known" },
  { id: "reference", label: "One reference site you love", hint: "link or screenshot — 'feel like this', never copy it" },
];
const LOCAL = /coffee|cafe|caf[eé]|chai|tea house|restaurant|biryani|pizza|burger|bakery|baker|dental|dentist|clinic|doctor|salon|barber|spa|gym|shop|store|dhaba|kitchen|pharmacy|hotel/i;
export const isLocalBusinessTask = (text = "") => LOCAL.test(String(text));
// Prompt-side intake contract for local-business generation.
export function intakeGuidance(objective = "") {
  if (!isLocalBusinessTask(objective)) return formatReferenceGuidance(objective);
  return [
    "INTAKE DATA CONTRACT (real data beats design):",
    "- Use every supplied fact verbatim: menu/services + prices, hours, phone/WhatsApp, address, reviews (name + source), logo/brand colors, reference-site feel.",
    "- NEVER invent: phone numbers, prices, ratings, testimonials, doctor credentials, years in business, or 'team' people. A missing fact gets a clearly generic line or is omitted — fake proof is a QA blocker.",
    `- In your summary/risks, list which intake assets were missing (${INTAKE_CHECKLIST.map((i) => i.id).join(", ")}) so the owner can supply them for a better version.`,
    "- Brand: supplied logo/colors win verbatim; if no logo was supplied, generate the WAIS wordmark below instead of leaving plain text.",
    formatLogoGuidance(objective),
    formatReferenceGuidance(objective),
  ].filter(Boolean).join("\n");
}
// Structured block the Studio panel appends to the task text.
export function intakeTemplate() {
  return ["", "— Business intake (fill what you have) —",
    ...INTAKE_CHECKLIST.map((i) => `${i.label}: `)].join("\n");
}
