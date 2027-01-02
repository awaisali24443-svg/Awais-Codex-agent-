// Anti-slop QA linter (P0 research roadmap): deterministic blockers for
// the AI-generated-site tells — purple-blue gradient, glass-on-blob,
// emoji feature cards, fake testimonials, dead "#" links, missing
// tel:/hours on local pages, missing alt, wrong h1 count, vague copy.
// Primary HTML deliverable only; reports/QA copies exempt (ui-gate rule).
const LOCAL = /coffee|cafe|caf[eé]|chai|tea house|restaurant|biryani|pizza|burger|bakery|baker|dental|dentist|clinic|doctor|salon|barber|spa|gym|dhaba|kitchen|pharmacy/i;
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu;
// Purple/violet/indigo + blue literal colours inside one gradient.
const PURPLE = /#(?:7c3aed|8b5cf6|a855f7|9333ea|6d28d9|7e22ce|6366f1|4f46e5|818cf8|c084fc|d946ef|e879f9)\b|\b(?:purple|violet|indigo|fuchsia)\b/i;
const BLUE = /#(?:2563eb|3b82f6|0ea5e9|06b6d4|1d4ed8|38bdf8)\b|\b(?:blue|cyan|sky)\b/i;
const FAKE_NAMES = /\b(john doe|jane doe|jane smith|john smith|sarah j\.|mike t\.|emily r\.|happy customer|satisfied client)\b/i;

export function antiSlopGate(artifacts = [], objective = "") {
  const findings = [];
  const html = artifacts.filter((a) => a?.content && /\.html?$/i.test(a.name || "")
    && !/(qa|security|test|verification)[-_ ]?report/i.test(a.name || "")
    && !["qa", "security"].includes(a.owner));
  const primary = html.sort((a, b) => String(b.content).length - String(a.content).length)[0];
  if (!primary) return { ok: true, findings, artifactsChecked: 0 };
  const body = String(primary.content), name = primary.name || "index.html";
  const css = [...body.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("\n");
  const text = body.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ");
  const add = (severity, check, detail) => findings.push({ severity, check: `slop:${check}`, detail: `${name}: ${detail}` });
  const isLanding = /\b(landing|website|web ?site|web ?app|dashboard|store|shop|page)\b/i.test(objective) || body.length > 3000;
  const isLocal = LOCAL.test(objective) && !/dashboard|crud|admin/i.test(objective);

  for (const g of css.matchAll(/(?:linear|radial|conic)-gradient\(([^)]*)\)/gi))
    if (PURPLE.test(g[1]) && BLUE.test(g[1]))
      add("blocker", "purple-gradient", "purple-blue gradient — the #1 AI-slop tell; use the vertical recipe palette instead");
  const glass = /backdrop-filter\s*:\s*blur/i.test(css) && /background\s*:\s*rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*0?\.\d+\s*\)/i.test(css);
  if (glass && /blob|radial-gradient/i.test(css)) add("blocker", "glass-blob", "glassmorphism cards on gradient blobs — use solid surface cards with token shadow");
  else if (glass) add("warning", "glass", "glassmorphism detected — solid surface + shadow reads more trustworthy for local businesses");

  const emoji = text.match(EMOJI) || [];
  const emojiHead = /<h[1-3]\b[^>]*>[^<]*[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text)
    || /class="[^"]*w-icon[^"]*"[^>]*>\s*[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(body);
  if (emojiHead || emoji.length >= 3)
    add("blocker", "emoji-cards", `${emoji.length} emoji in copy${emojiHead ? " incl. heading/icon" : ""} — use inline SVG icons, emoji feature cards are slop`);
  else if (emoji.length) add("warning", "emoji-cards", `${emoji.length} emoji in copy — prefer inline SVG icons`);

  if (FAKE_NAMES.test(text))
    add("blocker", "fake-testimonial", "placeholder reviewer name (John Doe / Sarah J. style) — real named reviews with source only, or drop the reviews section");
  else if (/testimonial|what (our )?(customers|patients|clients) say|reviews/i.test(text)
    && !/(google|facebook|source|via|rated|stars? on)/i.test(text) && /[“"]/.test(text))
    add("warning", "fake-testimonial", "review quotes with no source attribution — add reviewer name + source, or remove");

  const dead = (body.match(/href\s*=\s*["']#["']/gi) || []).length;
  if (dead) add("blocker", "dead-link", `${dead} dead href="#" link(s) — link to a real #section, tel:, wa.me or page`);
  const ids = new Set([...body.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]));
  for (const m of body.matchAll(/href\s*=\s*["']#([^"']+)["']/gi))
    if (!ids.has(m[1])) add("blocker", "dead-link", `href="#${m[1]}" has no matching id — anchor goes nowhere`);

  if (isLanding) {
    const h1 = (body.match(/<h1\b/gi) || []).length;
    if (h1 !== 1) add("blocker", "h1-count", `${h1} <h1> elements — exactly one benefit-led h1 per page`);
  }
  for (const m of body.matchAll(/<img\b([^>]*)>/gi)) {
    if (!/\balt\s*=/.test(m[1])) add("blocker", "img-alt", "<img> without alt — describe the photo or mark decorative");
    else if (/alt\s*=\s*["']\s*["']/.test(m[1]) && !/role\s*=\s*["']presentation|aria-hidden/.test(m[1]))
      add("warning", "img-alt", "empty alt on a content image — describe it");
  }
  if (isLocal) {
    // Supplied-facts rule (Phase0): tel/hours are blockers only when the
    // brief SUPPLIED them and the page omitted them. When not supplied,
    // blocking forced inventing a fake phone/hours — warning instead.
    const suppliedPhone = /(?:\+?92|0)3\d{2}[\s-]?\d{3}[\s-]?\d{4}\b|(?:\+?92|0)3\d{2}[\s-]?\d{7}\b|wa\.me\/\d{7,15}/i.test(objective);
    const suppliedHours = /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(objective);
    if (!/href\s*=\s*["']tel:/i.test(body))
      add(suppliedPhone ? "blocker" : "warning", "tel-link", suppliedPhone
        ? "brief supplied a phone but page has no tel: tap-to-call link — phone is the #1 conversion action"
        : "no phone in brief and no tel: link — supply the real number, never invent one");
    if (!/\b\d{1,2}\s*(?::\d{2})?\s*(?:am|pm)\b/i.test(text) && !/opening hours|open daily|24\/7/i.test(text))
      add(suppliedHours ? "blocker" : "warning", "hours", suppliedHours
        ? "brief supplied opening hours but page shows none — hours + address above the fold area"
        : "no hours in brief and none on page — supply real hours, never invent them");
    if (!/w-actionbar/.test(body))
      add("blocker", "action-bar", "no mobile sticky action bar (w-actionbar: Call / Directions / WhatsApp) — required on local pages");
    else if (!/w-actionbar[\s\S]{0,600}tel:/i.test(body))
      add("warning", "action-bar", "w-actionbar present but no tel: link inside it");
  }
  const vague = text.match(/\b(elevate|seamless(?:ly)?|unlock|delve|leverage|cutting-edge|world-class|one-stop solution)\b/gi) || [];
  if (vague.length >= 2)
    add("warning", "vague-copy", `generic AI copy (${[...new Set(vague.map((v) => v.toLowerCase()))].join(", ")}) — replace with specific items, prices, neighbourhood, owner name`);
  return { ok: !findings.some((f) => f.severity === "blocker"), findings, artifactsChecked: 1 };
}
