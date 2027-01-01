// WAIS "showcase stage" recipe — ORIGINAL implementation of a pattern
// the owner liked in a reference reel (luxury car collection on a dark
// stage: one hero centre, neighbours dim at the sides). Patterns only
// — no code, assets, logos or design copied. Canvas-free CSS + tiny
// JS: split detail panel, reflective floor, spotlight, specs row,
// keyboard + swipe + buttons, aria-live detail updates.
// Reduced motion: instant swaps, complete static stage.

export const SHOWCASE = {
  id: "showcase-stage",
  palette: { bg: "#0a0b0d", surface: "#14161a", ink: "#f4f1ea", muted: "#b8b2a4",
    accent: "#e8c15a", accentInk: "#1d1502" },
  timing: { swapMs: 620, ease: "cubic-bezier(.22,.8,.28,1)" },
  sections: "showcase-stage,detail-specs,collection-grid,proof,cta,footer",
};
// Car/auto briefs only in a collection/showcase sense — a plain
// "auto repair workshop" brief must NOT get the luxury stage.
const WANTS = /\b(hypercar|supercar|showroom|luxury collection|garage collection|fleet showcase)\b|\b(cars?|autos?|automobiles?|vehicles?)\b[^.]{0,40}\b(collection|showcase|gallery|luxury|premium|showroom)\b|\b(luxury|premium)\b[^.]{0,40}\b(cars?|autos?|vehicles?|collection)\b/i;
export const wantsShowcase = (text = "") => WANTS.test(String(text));

export function showcaseCss() {
  const p = SHOWCASE.palette, t = SHOWCASE.timing;
  return `:root{--bg:${p.bg};--surface:${p.surface};--ink:${p.ink};--muted:${p.muted};--accent:${p.accent};--accent-ink:${p.accentInk}}
body{background:var(--bg);color:var(--ink);overflow-x:hidden}
.w-showcase{position:relative;padding:96px 6vw 64px;background:radial-gradient(ellipse 62% 46% at 50% 30%,color-mix(in srgb,var(--accent) 17%,transparent),transparent 70%),var(--bg)}
.w-show-stage{position:relative;min-height:52svh;display:grid;place-items:center;perspective:1100px;touch-action:pan-y}
.w-show-item{position:absolute;width:min(680px,86vw);margin:0;text-align:center;opacity:0;pointer-events:none;transform:translateX(var(--x,0)) scale(.72);filter:brightness(.42) saturate(.7);transition:opacity ${t.swapMs}ms ${t.ease},transform ${t.swapMs}ms ${t.ease},filter ${t.swapMs}ms ${t.ease}}
.w-show-item[data-pos="0"]{position:relative;opacity:1;pointer-events:auto;transform:none;filter:none;z-index:3}
.w-show-item[data-pos="-1"]{--x:-58%;opacity:.55;z-index:2}
.w-show-item[data-pos="1"]{--x:58%;opacity:.55;z-index:2}
.w-show-item img,.w-show-item svg{width:100%;height:auto;display:block;-webkit-box-reflect:below 6px linear-gradient(transparent 72%,rgb(255 255 255/.16))}
.w-show-floor{height:56px;margin-top:-8px;background:radial-gradient(ellipse 54% 100% at 50% 0,color-mix(in srgb,var(--accent) 24%,transparent),transparent 72%);border-top:1px solid color-mix(in srgb,var(--ink) 14%,transparent)}
.w-show-split{display:grid;grid-template-columns:1.15fr .85fr;gap:36px;align-items:end;margin-top:28px}
.w-show-name{font-family:var(--display);font-size:clamp(2.6rem,7vw,5.4rem);line-height:.95;letter-spacing:-.03em;text-transform:uppercase;margin:.1em 0}
.w-show-name em{font-style:normal;color:var(--accent)}
.w-show-mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.72rem;letter-spacing:.18em;text-transform:uppercase;color:var(--muted)}
.w-show-mono b{color:var(--accent)}
.w-show-specs{display:flex;flex-wrap:wrap;gap:12px;margin:18px 0;padding:0;list-style:none}
.w-show-specs li{background:var(--surface);border:1px solid color-mix(in srgb,var(--ink) 12%,transparent);border-radius:14px;padding:12px 16px;min-width:104px}
.w-show-specs b{display:block;font-size:1.25rem;color:var(--ink)}
.w-show-specs span{font-size:.72rem;letter-spacing:.14em;text-transform:uppercase;color:var(--muted)}
.w-show-nav{display:flex;gap:12px;align-items:center}
.w-show-btn{min-width:52px;min-height:52px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ink) 26%,transparent);background:transparent;color:var(--ink);font-size:1.1rem;cursor:pointer}
.w-show-btn:hover{border-color:var(--accent);color:var(--accent)}
.w-show-btn:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
.w-show-cta{display:inline-flex;min-height:52px;align-items:center;padding:14px 28px;border-radius:999px;background:var(--accent);color:var(--accent-ink);font-weight:800;text-decoration:none}
@media(max-width:760px){.w-showcase{padding:76px 20px 48px}.w-show-item{width:92vw}.w-show-item[data-pos="-1"]{--x:-72%}.w-show-item[data-pos="1"]{--x:72%}.w-show-split{grid-template-columns:1fr}}
@media(prefers-reduced-motion:reduce){.w-show-item{transition:none}}`;
}

// Rotates [data-show-item] figures: centre hero, dim neighbours,
// detail panel + specs synced from data attributes. Keyboard arrows
// on the stage, swipe, prev/next buttons. No-ops if markup absent.
export function showcaseJs() {
  return `<script>(function(){document.querySelectorAll('.w-showcase').forEach(function(root){
var items=[].slice.call(root.querySelectorAll('[data-show-item]'));if(!items.length)return;
var name=root.querySelector('[data-show-name]'),meta=root.querySelector('[data-show-meta]'),
specs=root.querySelector('[data-show-specs]'),count=root.querySelector('[data-show-count]'),cur=0;
function render(){items.forEach(function(it,i){var d=i-cur;if(d>items.length/2)d-=items.length;if(d<-items.length/2)d+=items.length;
it.dataset.pos=d===0?'0':d===-1?'-1':d===1?'1':'far';it.setAttribute('aria-hidden',d===0?'false':'true')});
var it=items[cur];if(name)name.innerHTML=String(it.dataset.name||'').replace(/[&<>"']/g,function(c){return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]}).replace(/&lt;(\\/?)em&gt;/gi,'<$1em>');if(meta)meta.textContent=it.dataset.meta||'';
if(count)count.textContent=String(cur+1).padStart(2,'0')+' / '+String(items.length).padStart(2,'0');
if(specs){specs.innerHTML='';(it.dataset.specs||'').split('|').filter(Boolean).forEach(function(pair){var p=pair.split(':');
var li=document.createElement('li'),b=document.createElement('b'),s=document.createElement('span');
b.textContent=(p[1]||'').trim();s.textContent=(p[0]||'').trim();li.append(b,s);specs.appendChild(li)})}}
function go(d){cur=(cur+d+items.length)%items.length;render()}
root.querySelectorAll('[data-show-btn]').forEach(function(b){b.addEventListener('click',function(){go(Number(b.dataset.showBtn))})});
var stage=root.querySelector('.w-show-stage');
if(stage){stage.tabIndex=0;stage.setAttribute('aria-label','Showcase, use left and right arrow keys or swipe');
stage.addEventListener('keydown',function(e){if(e.key==='ArrowRight')go(1);if(e.key==='ArrowLeft')go(-1)});
var sx=null;stage.addEventListener('pointerdown',function(e){sx=e.clientX});
stage.addEventListener('pointerup',function(e){if(sx===null)return;var dx=e.clientX-sx;sx=null;if(Math.abs(dx)>42)go(dx<0?1:-1)})}
render()})})();</script>`;
}

export function formatShowcaseGuidance() {
  const p = SHOWCASE.palette;
  return [
    "SHOWCASE STAGE RECIPE (owner-requested pattern — original WAIS implementation, copy nobody's code/assets/logos):",
    "Dark stage, ONE hero centre under a spotlight, neighbours dim and smaller at both sides, reflective floor, split detail below. Structure exactly:",
    '<section class="w-showcase"><p class="w-show-mono"><b data-show-count>01 / 05</b> — THE COLLECTION</p><div class="w-show-stage">',
    '<figure class="w-show-item" data-show-item data-name="MODEL <em>NAME</em>" data-meta="Year · City · one real line" data-specs="Power:640 hp|0–100:3.1 s|Top speed:325 km/h|Price:Rs …"><img src="supplied-photo-or-inline-svg-silhouette" alt="Model name side view"></figure> … one figure per item, 3–7 items …',
    '</div><div class="w-show-floor" aria-hidden="true"></div><div class="w-show-split"><div><h1 class="w-show-name" data-show-name aria-live="polite"></h1><p data-show-meta></p><ul class="w-show-specs" data-show-specs></ul></div><div class="w-show-nav"><button class="w-show-btn" type="button" data-show-btn="-1" aria-label="Previous">←</button><button class="w-show-btn" type="button" data-show-btn="1" aria-label="Next">→</button><a class="w-show-cta" href="#book">Book a viewing</a></div></div></section>',
    "Data honesty: specs/prices ONLY from the brief — never invent horsepower, prices or brand claims; missing spec = drop that chip. No brand logos/badges unless supplied; generic SVG silhouettes if no photos. Detail panel syncs via JS; without JS the first item + its name/specs must already be readable in HTML.",
    `Palette override: --bg:${p.bg}; --surface:${p.surface}; --ink:${p.ink}; --muted:${p.muted}; --accent:${p.accent}; --accent-ink:${p.accentInk}. Gold accent only for spotlight, numbering, CTA, one name word. Sections after stage: ${SHOWCASE.sections.split(",").join(" → ")}. Keyboard arrows + swipe + buttons all work; tap targets ≥52px; reduced motion = instant swap.`,
    "Include SHOWCASE CSS verbatim after WAIS component CSS, SHOWCASE JS verbatim before </body>:",
    showcaseCss(),
    showcaseJs(),
  ].join("\n");
}
