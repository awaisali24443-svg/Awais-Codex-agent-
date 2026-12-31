// WAIS pricing + menu system — ORIGINAL patterns: menu sections with
// dietary tags + filter, pricing tiers with monthly/yearly toggle.
// Items, prices, dietary/halal/allergen facts come from the brief
// ONLY — never invented. Single-file CSS + tiny JS, no-JS readable.

export const PRICING_MENU = {
  id: "pricing-menu",
  menuSections: {
    "restaurant-cafe": ["Starters", "Mains", "Grill & BBQ", "Breads & Rice", "Desserts", "Drinks"],
    bakery: ["Breads", "Cakes", "Pastries", "Cookies", "Drinks"],
    salon: ["Hair", "Skin & Facial", "Hands & Feet", "Bridal"],
    clinic: ["Consultation", "Treatments", "Tests"],
    fitness: ["Membership", "Personal Training", "Classes"],
  },
  periods: ["monthly", "yearly"],
  timing: { swapMs: 240, ease: "cubic-bezier(.22,.8,.28,1)" },
};
// Dietary tags: label + short mark. Apply ONLY when the owner
// supplied/confirmed the fact (esp. halal + allergen-free claims).
export const DIETARY_TAGS = [
  { id: "veg", label: "Vegetarian", mark: "V" },
  { id: "vegan", label: "Vegan", mark: "VG" },
  { id: "halal", label: "Halal", mark: "H" },
  { id: "gluten-free", label: "Gluten-free", mark: "GF" },
  { id: "dairy-free", label: "Dairy-free", mark: "DF" },
  { id: "contains-nuts", label: "Contains nuts", mark: "N" },
  { id: "spicy", label: "Spicy", mark: "🌶" },
  { id: "chef-special", label: "Chef's special", mark: "★" },
  { id: "bestseller", label: "Bestseller", mark: "♥" },
  { id: "new", label: "New", mark: "NEW" },
];
export const dietaryTag = (id = "") =>
  DIETARY_TAGS.find((t) => t.id === String(id).toLowerCase()) || null;

const MENU_WANTS = /\b(menu|price list|rate list|dishes|food items?|what'?s on|our (food|dishes|items))\b/i;
const TIER_WANTS = /\b(pricing|plans?|packages?|membership|subscription|monthly|yearly|annual|per month|tiers?|rates?)\b/i;
export const MENU_CATEGORIES = ["restaurant-cafe", "bakery"];
export const TIER_CATEGORIES = ["landing-saas", "fitness", "salon", "education", "agency", "clinic", "booking"];
export const wantsMenu = (text = "", category = "") =>
  MENU_CATEGORIES.includes(category) || MENU_WANTS.test(String(text));
export const wantsPricingTiers = (text = "", category = "") =>
  TIER_CATEGORIES.includes(category) && TIER_WANTS.test(String(text));
export const wantsPricingMenu = (text = "", category = "") =>
  wantsMenu(text, category) || wantsPricingTiers(text, category);

// Real saving only: yearly vs 12x monthly. Null when no saving —
// then no "save X%" badge may be shown.
export function annualSavings(monthly, yearly) {
  const m = Number(monthly), y = Number(yearly);
  if (!(m > 0) || !(y > 0) || y >= m * 12) return null;
  return Math.round((1 - y / (m * 12)) * 100);
}

export function pricingMenuCss() {
  const t = PRICING_MENU.timing;
  return `.w-menu-nav{position:sticky;top:64px;z-index:20;display:flex;gap:10px;flex-wrap:wrap;padding:12px 0;background:var(--bg)}
.w-menu-nav a{min-height:44px;display:inline-flex;align-items:center;padding:10px 18px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ink) 22%,transparent);color:var(--ink);text-decoration:none;font-weight:600}
.w-menu-nav a:hover,.w-menu-nav a:focus-visible{background:var(--ink);color:var(--bg)}
.w-diet-filters{display:flex;gap:10px;flex-wrap:wrap;margin:8px 0 22px}
.w-diet-chip{min-height:44px;padding:10px 18px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ink) 22%,transparent);background:transparent;color:var(--ink);cursor:pointer;font-weight:600}
.w-diet-chip[aria-pressed="true"]{background:var(--accent);color:var(--accent-ink);border-color:transparent}
.w-diet-chip:focus-visible,.w-billing-toggle button:focus-visible,.w-tier-cta:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
.w-menu-section{scroll-margin-top:140px;margin:36px 0}
.w-menu-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 44px}
.w-menu-item{padding:14px 0;border-bottom:1px dashed color-mix(in srgb,var(--ink) 16%,transparent)}
.w-menu-item[hidden]{display:none}
.w-menu-line{display:flex;align-items:baseline;gap:10px}
.w-menu-name{font-weight:700;font-size:1.05rem}
.w-menu-dots{flex:1;border-bottom:2px dotted color-mix(in srgb,var(--ink) 30%,transparent);transform:translateY(-4px)}
.w-menu-price{font-weight:800;color:var(--accent);font-variant-numeric:tabular-nums;white-space:nowrap}
.w-menu-desc{color:var(--muted);margin:5px 0 0;max-width:52ch}
.w-diet-tags{display:inline-flex;gap:6px;flex-wrap:wrap;margin-left:8px;vertical-align:middle}
.w-diet-tag{font-size:.65rem;font-weight:800;letter-spacing:.08em;text-transform:uppercase;padding:3px 8px;border-radius:999px;border:1px solid color-mix(in srgb,var(--accent) 55%,transparent);color:var(--accent)}
.w-menu-note{color:var(--muted);font-size:.9rem;margin-top:18px}
.w-billing-toggle{display:inline-flex;gap:4px;padding:4px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ink) 22%,transparent);background:var(--surface)}
.w-billing-toggle button{min-height:44px;padding:10px 22px;border:0;border-radius:999px;background:transparent;color:var(--ink);font-weight:700;cursor:pointer}
.w-billing-toggle button[aria-pressed="true"]{background:var(--accent);color:var(--accent-ink)}
.w-save-badge{font-size:.72rem;font-weight:800;padding:3px 9px;border-radius:999px;background:var(--accent);color:var(--accent-ink);margin-left:8px}
.w-tiers{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:22px;align-items:stretch;margin-top:28px}
.w-tier{background:var(--surface);border:1px solid color-mix(in srgb,var(--ink) 12%,transparent);border-radius:var(--radius,18px);padding:28px;display:flex;flex-direction:column;gap:14px}
.w-tier[data-popular="true"]{border:2px solid var(--accent);box-shadow:var(--shadow);position:relative}
.w-tier-flag{align-self:start;font-size:.7rem;font-weight:800;letter-spacing:.12em;text-transform:uppercase;padding:5px 12px;border-radius:999px;background:var(--accent);color:var(--accent-ink)}
.w-tier-price{font-size:2.4rem;font-weight:850;line-height:1;font-variant-numeric:tabular-nums;transition:opacity ${t.swapMs}ms ${t.ease}}
.w-tier-period{color:var(--muted);font-weight:600}
.w-tier ul{list-style:none;margin:0;padding:0;display:grid;gap:10px}
.w-tier li{padding-left:26px;position:relative}
.w-tier li::before{content:"✓";position:absolute;left:0;color:var(--accent);font-weight:800}
.w-tier li[data-off="true"]{color:var(--muted)}
.w-tier li[data-off="true"]::before{content:"—";color:var(--muted)}
.w-tier-cta{margin-top:auto;min-height:50px;display:grid;place-items:center;border-radius:999px;background:var(--accent);color:var(--accent-ink);font-weight:800;text-decoration:none;padding:12px 22px}
.w-tier-cta:hover{filter:brightness(1.06)}
.w-tier[data-popular="false"] .w-tier-cta{background:transparent;color:var(--ink);border:1px solid color-mix(in srgb,var(--ink) 30%,transparent)}
@media(max-width:760px){.w-menu-grid{grid-template-columns:1fr}.w-menu-nav{top:56px;flex-wrap:nowrap;overflow-x:auto;padding-bottom:10px}.w-menu-nav a{white-space:nowrap}}
@media(prefers-reduced-motion:reduce){.w-tier-price{transition:none}}`;
}

// Toggle: [data-billing="monthly|yearly"] buttons swap every
// [data-price-monthly]/[data-price-yearly] + [data-period] label.
// Filter: [data-diet-filter] chips show [data-menu-item] whose
// data-diet list contains the tag ("all" resets); empty note.
export function pricingMenuJs() {
  return `<script>(function(){
var prices=document.querySelectorAll('[data-price-monthly]'),
periods=document.querySelectorAll('[data-period]'),
toggles=document.querySelectorAll('[data-billing]');
function setBilling(mode){toggles.forEach(function(b){
b.setAttribute('aria-pressed',b.dataset.billing===mode?'true':'false')});
prices.forEach(function(p){var v=mode==='yearly'?p.dataset.priceYearly:p.dataset.priceMonthly;
if(v!=null)p.textContent=v});
periods.forEach(function(p){p.textContent=mode==='yearly'?
(p.dataset.periodYearly||'/year'):(p.dataset.periodMonthly||'/month')})}
toggles.forEach(function(b){b.addEventListener('click',function(){
setBilling(b.dataset.billing)})});
var chips=document.querySelectorAll('[data-diet-filter]'),
items=document.querySelectorAll('[data-menu-item]'),
empty=document.querySelector('[data-menu-empty]');
chips.forEach(function(c){c.addEventListener('click',function(){
chips.forEach(function(x){x.setAttribute('aria-pressed','false')});
c.setAttribute('aria-pressed','true');var tag=c.dataset.dietFilter,shown=0;
items.forEach(function(i){var tags=(i.dataset.diet||'').split(/\\s+/);
var show=tag==='all'||tags.indexOf(tag)>-1;i.hidden=!show;if(show)shown++});
if(empty)empty.hidden=shown>0})});
})();</script>`;
}

export function formatPricingMenuGuidance(category = "") {
  const sections = PRICING_MENU.menuSections[category];
  return [
    "PRICING + MENU SYSTEM (original WAIS patterns — menu sections, dietary tags, pricing tiers toggle):",
    sections ? `Suggested sections for ${category} (adapt to supplied items, drop empty ones): ${sections.join(" → ")}.` :
      "Group supplied items into clear named sections; drop empty sections.",
    'Menu markup: <nav class="w-menu-nav" aria-label="Menu sections"><a href="#menu-starters">Starters</a>…</nav> + dietary filters <div class="w-diet-filters"><button class="w-diet-chip" data-diet-filter="all" aria-pressed="true">All</button><button class="w-diet-chip" data-diet-filter="veg" aria-pressed="false">Vegetarian</button>…only tags that supplied items actually have…</div>',
    '<section class="w-menu-section" id="menu-starters"><h2>Starters</h2><div class="w-menu-grid"><article class="w-menu-item" data-menu-item data-diet="veg spicy"><div class="w-menu-line"><span class="w-menu-name">Item name<span class="w-diet-tags"><span class="w-diet-tag" title="Vegetarian">V</span><span class="w-diet-tag" title="Spicy">🌶</span></span></span><span class="w-menu-dots" aria-hidden="true"></span><span class="w-menu-price">Rs 450</span></div><p class="w-menu-desc">Short real description from brief.</p></article>…</div></section><p data-menu-empty hidden>No items match this filter — call us and we will help.</p>',
    `Dietary tags available: ${DIETARY_TAGS.map((t) => `${t.id} (${t.mark} = ${t.label})`).join(", ")}. Tag an item ONLY when the owner supplied/confirmed it — especially halal, gluten-free and allergen claims; never guess from the dish name. Add allergen note only if supplied: <p class="w-menu-note">…</p> (taxes/service charge note likewise, only if supplied).`,
    'Pricing tiers: <div class="w-billing-toggle" role="group" aria-label="Billing period"><button data-billing="monthly" aria-pressed="true">Monthly</button><button data-billing="yearly" aria-pressed="false">Yearly<span class="w-save-badge">Save X%</span></button></div> — Save badge ONLY when yearly is really cheaper than 12× monthly, X computed from supplied prices.',
    '<div class="w-tiers"><article class="w-tier" data-popular="false"><h3>Basic</h3><p><span class="w-tier-price" data-price-monthly="Rs 999" data-price-yearly="Rs 9,990">Rs 999</span> <span class="w-tier-period" data-period data-period-monthly="/month" data-period-yearly="/year">/month</span></p><ul><li>Included feature</li><li data-off="true">Not included</li></ul><a class="w-tier-cta" href="#order">Choose Basic</a></article>…middle tier data-popular="true" + <span class="w-tier-flag">Most popular</span> ONLY if owner said so…</div>',
    "Honesty: items/prices/features/limits ONLY from brief; no invented dishes, discounts, strikethrough, 'most popular', bestseller or chef-special tags. Currency from brief (default Rs). Without JS the full menu + monthly prices must be readable; toggle/filter are enhancement only. Tap targets ≥44px, aria-pressed on toggle/chips, reduced motion static.",
    "Include PRICING-MENU CSS verbatim after WAIS component CSS, PRICING-MENU JS verbatim before </body>:",
    pricingMenuCss(),
    pricingMenuJs(),
  ].join("\n");
}
