// WAIS "hero-object scene" recipe — ORIGINAL implementation of
// cross-channel lessons from browser-analyzed premium website videos
// (Textura / Gilt Foundry / Jerry's Creatives, patterns only — no
// code, assets or design copied): ONE hero object/world, scroll =
// camera move, saturated single-colour world + one accent, huge
// display type overlapping the object, mono micro-labels/numbering,
// sections as scenes. Canvas-free CSS/SVG + tiny scroll listener.
// Reduced motion: static scenes, complete page.

export const HERO_OBJECT = {
  id: "hero-object",
  worlds: {
    cobalt: { bg: "#1226c9", surface: "#0d1c96", ink: "#f4f6ff", muted: "#c3cbff", accent: "#d8ff3d", accentInk: "#141a02" },
    thermal: { bg: "#1a0505", surface: "#2b0a06", ink: "#fff3e8", muted: "#f0b9a0", accent: "#ff5a1f", accentInk: "#1d0800" },
    forest: { bg: "#0b2e1f", surface: "#08231a", ink: "#eef7ee", muted: "#a9cbb4", accent: "#e8c15a", accentInk: "#1d1502" },
    sand: { bg: "#e9dcc3", surface: "#f4ecd9", ink: "#241a0c", muted: "#5c4c33", accent: "#b33a1f", accentInk: "#fff7ec" },
  },
  timing: { revealMs: 760, staggerMs: 90, ease: "cubic-bezier(.22,.8,.28,1)" },
  sections: "hero-object,scene-01,scene-02,scene-03,proof,cta,footer",
};
const WANTS = /\b(premium|hero[- ]?object|product launch|fashion|apparel|sneakers?|perfume|watch|tailoring|beverage|drink|hotel|resort|hospitality|cabin|villa|ticketing|arena|poster[- ]?style|saturated|cinematic product)\b/i;
export const wantsHeroObject = (text = "") => WANTS.test(String(text));
export function heroWorldFor(text = "") {
  const t = String(text).toLowerCase();
  if (/thermal|heat|spicy|fire|biryani|chilli|chili/.test(t)) return "thermal";
  if (/hotel|resort|cabin|villa|forest|nature|spa|retreat/.test(t)) return "forest";
  if (/tailoring|heritage|ruins|bakery|coffee|craft|classic/.test(t)) return "sand";
  return "cobalt";
}

export function heroObjectCss(world = "cobalt") {
  const p = HERO_OBJECT.worlds[world] || HERO_OBJECT.worlds.cobalt, t = HERO_OBJECT.timing;
  return `:root{--bg:${p.bg};--surface:${p.surface};--ink:${p.ink};--muted:${p.muted};--accent:${p.accent};--accent-ink:${p.accentInk};--cam:0}
body{background:var(--bg);color:var(--ink);overflow-x:hidden}
.w-scene{position:relative;min-height:92svh;display:grid;align-content:center;padding:96px 6vw;overflow:hidden}
.w-scene+.w-scene{background:var(--surface)}
.w-scene-object{position:absolute;inset:auto -6vw 6vh auto;width:min(58vw,640px);aspect-ratio:1;pointer-events:none;transform:translateY(calc(var(--cam)*-46px)) rotate(calc(var(--cam)*4deg)) scale(calc(1 + var(--cam)*.06));transition:transform 120ms linear}
.w-scene-object svg{width:100%;height:100%;filter:drop-shadow(0 34px 60px rgb(0 0 0/.35))}
.w-scene-type{position:relative;z-index:2;font-family:var(--display);font-size:clamp(3.4rem,11vw,9.5rem);line-height:.92;letter-spacing:-.035em;text-transform:uppercase;max-width:9ch;margin:0}
.w-scene-type em{font-style:normal;color:var(--accent)}
.w-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.72rem;letter-spacing:.18em;text-transform:uppercase;color:var(--muted)}
.w-mono b{color:var(--accent);font-weight:700}
.w-scene-copy{position:relative;z-index:2;max-width:42ch;color:var(--muted);font-size:1.05rem}
.w-scene-cta{position:relative;z-index:2;display:inline-flex;min-height:52px;align-items:center;padding:14px 28px;border-radius:999px;background:var(--accent);color:var(--accent-ink);font-weight:800;text-decoration:none}
[data-scene]{opacity:0;transform:translateY(34px);transition:opacity ${t.revealMs}ms ${t.ease},transform ${t.revealMs}ms ${t.ease};transition-delay:calc(var(--i,0)*${t.staggerMs}ms)}
[data-scene].is-in{opacity:1;transform:none}
@media(max-width:760px){.w-scene{min-height:86svh;padding:80px 20px}.w-scene-object{width:86vw;right:-24vw;opacity:.9}.w-scene-type{font-size:clamp(3rem,15vw,5rem)}}
@media(prefers-reduced-motion:reduce){[data-scene]{opacity:1;transform:none;transition:none}.w-scene-object{transform:none;transition:none}}`;
}

export function heroObjectJs() {
  return `<script>(function(){var r=document.documentElement,reduced=matchMedia('(prefers-reduced-motion: reduce)').matches,ticking=false;
function update(){ticking=false;if(reduced)return;var max=r.scrollHeight-innerHeight,k=max>0?Math.min(1,scrollY/max):0;r.style.setProperty('--cam',k)}
addEventListener('scroll',function(){if(!ticking){ticking=true;requestAnimationFrame(update)}},{passive:true});update();
var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){e.target.classList.add('is-in');io.unobserve(e.target)}})},{threshold:.16});
document.querySelectorAll('[data-scene]').forEach(function(el,i){el.style.setProperty('--i',i%4);io.observe(el)})})();</script>`;
}

export function formatHeroObjectGuidance(objective = "") {
  const world = heroWorldFor(objective), p = HERO_OBJECT.worlds[world];
  return [
    `HERO-OBJECT SCENE RECIPE (browser-analyzed channel lessons — original WAIS implementation, copy nobody's code/assets/design): world=${world}.`,
    "Cross lessons, non-negotiable: (1) ONE hero object/world carries the whole page — a product, garment, cabin, can, arena, ruin: draw it as inline SVG/CSS shapes, never external images, never a stock-photo collage. (2) Scroll = camera move: the object parallaxes/rotates/scales via --cam as scenes pass; sections are SCENES, not card grids. (3) Saturated single-colour world + ONE accent only. (4) Huge display type OVERLAPS the object (z-index above, uppercase, one word in accent). (5) Mono micro-labels + numbering on every scene (01 / CRAFT, 02 / DETAIL…).",
    `Palette override: --bg:${p.bg}; --surface:${p.surface}; --ink:${p.ink}; --muted:${p.muted}; --accent:${p.accent}; --accent-ink:${p.accentInk}. Accent only for CTA, numbering, one display word, object highlights.`,
    "Structure: <section class=\"w-scene\"><p class=\"w-mono\"><b>01</b> / INTRO — CITY, YEAR</p><h1 class=\"w-scene-type\">BIG <em>WORD</em></h1><div class=\"w-scene-object\" aria-hidden=\"true\">inline SVG of THE object</div><p class=\"w-scene-copy\">one real sentence</p><a class=\"w-scene-cta\" href=\"#book\">Real CTA</a></section>, then scene-02/03 reusing the same object smaller/rotated/cutaway, proof, CTA, footer. data-scene on scene children for staggered reveal.",
    "Object ideas by brief: fashion=exploded garment layers; beverage=floating can/bottle; hospitality=cabin/villa silhouette; ticketing=arena bowl + seat-view wedge; product=glass cube/orb. Keep SVG simple bold shapes + accent highlights; detail comes from labels and type, not fake 3D. No purple/blue gradient, no glass-blob cards, no emoji icons (anti-slop gate). Reduced motion leaves complete static scenes.",
    "Include HERO-OBJECT CSS verbatim after WAIS component CSS, HERO-OBJECT JS verbatim before </body>:",
    heroObjectCss(world),
    heroObjectJs(),
  ].join("\n");
}
