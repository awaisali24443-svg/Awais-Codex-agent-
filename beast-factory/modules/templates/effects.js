// WAIS premium effects — ORIGINAL CSS/JS implementations inspired by
// owner-sent reference reels (SmartDuke-style animated UI components:
// tunnel, fluid cursor, text pressure, ring carousel, image trail,
// cloth flag, metaball lava). Patterns/principles only — no code,
// assets or design copied. Canvas-light (no canvas at all): CSS 3D,
// SVG filters, pointer events. Hard rules: max 2 effects per page,
// prefers-reduced-motion = static complete page, pointer effects only
// on (pointer:fine), touch-safe, node caps, pause when tab hidden.

const DEFS = [
  { id: "tunnel-3d", name: "Tunnel 3D",
    match: /tunnel|portal|depth|immersive|3d|three\.?js|gallery|showcase/i,
    markup: '<div class="w-tunnel" aria-hidden="true"><i style="--d:0"></i><i style="--d:1"></i><i style="--d:2"></i><i style="--d:3"></i><i style="--d:4"></i></div> behind hero copy; rings are decorative frames, copy stays readable on top.' },
  { id: "fluid-cursor", name: "Fluid cursor (gradient-blob fallback)",
    match: /fluid|cursor|blob|gradient|glow|ambient|agency|creative|portfolio/i,
    markup: '<div class="w-fluid" aria-hidden="true"><i></i><i></i></div> fixed behind content; on touch/reduced-motion it is a static soft gradient, never a fake cursor. Keep the real cursor visible.' },
  { id: "text-pressure", name: "Text pressure",
    match: /typography|headline|type|pressure|poster|fashion|editorial|creative/i,
    markup: '<h1 class="w-pressure">HEADLINE</h1> — JS splits letters; weight/scale fall off with pointer distance. Keep one h1, real words, no letter-soup.' },
  { id: "carousel-ring", name: "Carousel ring",
    match: /carousel|ring|gallery|collection|products?|portfolio|rotate|360/i,
    markup: '<div class="w-ring-wrap"><div class="w-ring" tabindex="0" aria-label="Collection, drag or use arrow keys"><figure style="--i:0">…</figure>…</div><button type="button" data-ring="-1">Prev</button><button type="button" data-ring="1">Next</button></div>; set --n to item count. Items are real supplied images/cards only.' },
  { id: "image-trail", name: "Image trail",
    match: /trail|hover|gallery|portfolio|fashion|photograph|creative/i,
    markup: '<section class="w-trail" data-trail="img1.jpg|img2.jpg">…</section> using ONLY images supplied in the brief (omit effect if none); spawned thumbs are aria-hidden, capped, pointer:fine only.' },
  { id: "cloth-flag", name: "Cloth flag (SVG displacement approx)",
    match: /flag|cloth|fabric|banner|heritage|sport|team/i,
    markup: '<div class="w-cloth">…banner/flag panel with real text…</div> plus the SVG filter from the JS snippet; displacement is subtle so text stays legible.' },
  { id: "metaball-lava", name: "Metaball lava (SVG goo)",
    match: /lava|metaball|goo|liquid|organic|blob|ambient/i,
    markup: '<div class="w-lava" aria-hidden="true"><i></i><i></i><i></i><i></i></div> decorative section background band; never behind body text.' },
];
export const EFFECTS = DEFS.map(({ id, name }) => ({ id, name }));
const WANTS = /\b(premium|creative|awwwards|immersive|3d|three\.?js|cinematic|experimental|interactive|animated components?|ui components?|tunnel|fluid cursor|text pressure|carousel ring|image trail|cloth flag|metaball|lava)\b/i;
export const wantsEffects = (text = "") => WANTS.test(String(text));

// Deterministic pick: keyword-matched effects first (definition order),
// then a stable default pair. Never more than `max` (default 2).
export function pickEffects(text = "", max = 2) {
  if (!wantsEffects(text)) return [];
  const t = String(text);
  const named = DEFS.filter((d) => new RegExp(d.id.replace(/-/g, "[- ]"), "i").test(t));
  const matched = DEFS.filter((d) => d.match.test(t));
  const fallback = DEFS.filter((d) => ["text-pressure", "fluid-cursor"].includes(d.id));
  const out = [];
  for (const d of [...named, ...matched, ...fallback])
    if (!out.includes(d.id) && out.length < Math.max(0, Math.min(2, max))) out.push(d.id);
  return out;
}

const CSS = {
  "tunnel-3d": `.w-tunnel{position:absolute;inset:0;overflow:hidden;perspective:640px;pointer-events:none}
.w-tunnel i{position:absolute;inset:12% 16%;border:2px solid color-mix(in srgb,var(--accent) 55%,transparent);border-radius:28px;transform:translateZ(calc(var(--d)*-190px)) scale(calc(1 + var(--d)*.34));opacity:calc(.9 - var(--d)*.16);animation:w-tunnel 7s linear infinite;animation-delay:calc(var(--d)*-1.4s)}
@keyframes w-tunnel{from{transform:translateZ(calc(var(--d)*-190px - 190px)) scale(calc(1 + var(--d)*.34))}to{transform:translateZ(calc(var(--d)*-190px)) scale(calc(1 + var(--d)*.34))}}`,
  "fluid-cursor": `.w-fluid{position:fixed;inset:0;z-index:0;overflow:hidden;pointer-events:none}
.w-fluid i{position:absolute;width:44vmax;height:44vmax;border-radius:50%;filter:blur(70px);opacity:.34;background:radial-gradient(circle,var(--accent),transparent 65%);transform:translate(-50%,-50%);left:72%;top:22%}
.w-fluid i+i{background:radial-gradient(circle,var(--accent2,var(--accent)),transparent 65%);left:18%;top:78%;opacity:.22}
main,header,footer{position:relative;z-index:1}`,
  "text-pressure": `.w-pressure span{display:inline-block;transition:font-weight .18s ease,transform .18s ease;will-change:transform}
.w-pressure span.is-near{font-weight:900;transform:scaleY(1.14)}`,
  "carousel-ring": `.w-ring-wrap{overflow:hidden;padding:48px 0;text-align:center}
.w-ring{--n:6;position:relative;height:300px;transform-style:preserve-3d;cursor:grab;touch-action:pan-y;outline-offset:6px}
.w-ring:active{cursor:grabbing}
.w-ring figure{position:absolute;left:50%;top:50%;width:min(240px,62vw);margin:0;transform:translate(-50%,-50%) rotateY(calc(var(--i)*360deg/var(--n))) translateZ(min(380px,58vw));backface-visibility:hidden}
.w-ring img{width:100%;border-radius:18px;display:block}
@media(max-width:760px){.w-ring{height:240px}}`,
  "image-trail": `.w-trail{position:relative;overflow:hidden}
.w-trail img.w-trail-bit{position:absolute;width:150px;aspect-ratio:4/5;object-fit:cover;border-radius:14px;pointer-events:none;transform:translate(-50%,-50%) rotate(var(--r,0deg));animation:w-trail-out .9s ease forwards}
@keyframes w-trail-out{0%{opacity:0;scale:.82}18%{opacity:1}100%{opacity:0;scale:1.06;translate:0 -26px}}`,
  "cloth-flag": `.w-cloth{filter:url(#w-cloth-filter);transform-origin:left center;animation:w-cloth-wave 5s ease-in-out infinite alternate}
@keyframes w-cloth-wave{from{transform:skewY(-.6deg)}to{transform:skewY(.6deg)}}`,
  "metaball-lava": `.w-lava{position:relative;height:220px;overflow:hidden;filter:url(#w-goo)}
.w-lava i{position:absolute;border-radius:50%;background:var(--accent)}
.w-lava i:nth-child(1){width:150px;height:150px;left:16%;top:36px;animation:w-lava-a 9s ease-in-out infinite alternate}
.w-lava i:nth-child(2){width:104px;height:104px;left:42%;top:84px;animation:w-lava-b 7s ease-in-out infinite alternate}
.w-lava i:nth-child(3){width:76px;height:76px;left:63%;top:26px;animation:w-lava-a 11s ease-in-out infinite alternate-reverse}
.w-lava i:nth-child(4){width:56px;height:56px;left:78%;top:110px;animation:w-lava-b 6s ease-in-out infinite alternate-reverse}
@keyframes w-lava-a{to{transform:translate(90px,34px) scale(1.12)}}
@keyframes w-lava-b{to{transform:translate(-80px,-28px) scale(.9)}}`,
};
const REDUCED = `@media(prefers-reduced-motion:reduce){.w-tunnel i,.w-cloth,.w-lava i,.w-trail img.w-trail-bit{animation:none}.w-pressure span{transition:none}.w-ring{cursor:default}}`;

export function effectsCss(ids = []) {
  const picked = ids.filter((id) => CSS[id]).slice(0, 2);
  return picked.length ? [...picked.map((id) => CSS[id]), REDUCED].join("\n") : "";
}

// One small driver; each block no-ops if its markup/effect is absent.
// Guards: reduced-motion, save-data, pointer:fine for cursor/trail,
// rAF-throttled pointermove, hard node caps, hidden-tab pause.
export function effectsJs(ids = []) {
  const has = (id) => ids.includes(id);
  const parts = [`<script>(function(){var reduced=matchMedia('(prefers-reduced-motion: reduce)').matches,fine=matchMedia('(pointer: fine)').matches,saveData=navigator.connection&&navigator.connection.saveData;if(reduced||saveData)return;`];
  if (has("fluid-cursor")) parts.push(`var fluid=document.querySelector('.w-fluid');if(fluid&&fine){var blobs=fluid.children,tx=innerWidth*.72,ty=innerHeight*.22,x=tx,y=ty;addEventListener('pointermove',function(e){tx=e.clientX;ty=e.clientY},{passive:true});(function loop(){if(!document.hidden){x+=(tx-x)*.06;y+=(ty-y)*.06;if(blobs[0]){blobs[0].style.left=x+'px';blobs[0].style.top=y+'px'}if(blobs[1]){blobs[1].style.left=(innerWidth-x)+'px';blobs[1].style.top=(innerHeight-y)+'px'}}requestAnimationFrame(loop)})()}`);
  if (has("text-pressure")) parts.push(`document.querySelectorAll('.w-pressure').forEach(function(h){var text=h.textContent;h.setAttribute('aria-label',text);h.textContent='';var spans=text.split('').map(function(ch){var s=document.createElement('span');s.setAttribute('aria-hidden','true');s.textContent=ch===' '?'\\u00a0':ch;h.appendChild(s);return s});if(!fine)return;h.addEventListener('pointermove',function(e){spans.forEach(function(s){var r=s.getBoundingClientRect(),d=Math.abs(e.clientX-(r.left+r.width/2));s.classList.toggle('is-near',d<90);s.style.fontWeight=d<90?String(Math.round(900-d*3)):''})},{passive:true});h.addEventListener('pointerleave',function(){spans.forEach(function(s){s.classList.remove('is-near');s.style.fontWeight=''})})})`);
  if (has("carousel-ring")) parts.push(`document.querySelectorAll('.w-ring').forEach(function(ring){var n=ring.children.length||1,step=360/n,angle=0,drag=null;ring.style.setProperty('--n',n);function show(){ring.style.transform='rotateY('+angle+'deg)'}show();ring.addEventListener('pointerdown',function(e){drag={x:e.clientX,a:angle};ring.setPointerCapture(e.pointerId)});ring.addEventListener('pointermove',function(e){if(drag){angle=drag.a+(e.clientX-drag.x)*.35;show()}});['pointerup','pointercancel'].forEach(function(ev){ring.addEventListener(ev,function(){drag=null;angle=Math.round(angle/step)*step;show()})});ring.addEventListener('keydown',function(e){if(e.key==='ArrowRight'){angle-=step;show()}if(e.key==='ArrowLeft'){angle+=step;show()}});var wrap=ring.closest('.w-ring-wrap');if(wrap)wrap.querySelectorAll('[data-ring]').forEach(function(b){b.addEventListener('click',function(){angle-=step*Number(b.dataset.ring);show()})})})`);
  if (has("image-trail")) parts.push(`if(fine)document.querySelectorAll('.w-trail[data-trail]').forEach(function(sec){var srcs=sec.dataset.trail.split('|').filter(Boolean),idx=0,lastX=0,lastY=0,live=0;if(!srcs.length)return;sec.addEventListener('pointermove',function(e){var r=sec.getBoundingClientRect(),x=e.clientX-r.left,y=e.clientY-r.top;if(Math.hypot(x-lastX,y-lastY)<90||live>=10)return;lastX=x;lastY=y;var img=document.createElement('img');img.className='w-trail-bit';img.alt='';img.setAttribute('aria-hidden','true');img.src=srcs[idx++%srcs.length];img.style.left=x+'px';img.style.top=y+'px';img.style.setProperty('--r',(Math.random()*14-7)+'deg');live++;sec.appendChild(img);setTimeout(function(){img.remove();live--},920)},{passive:true})})`);
  if (has("cloth-flag") || has("metaball-lava")) parts.push(`var svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('width','0');svg.setAttribute('height','0');svg.setAttribute('aria-hidden','true');svg.innerHTML=${JSON.stringify(
    (has("cloth-flag") ? '<filter id="w-cloth-filter"><feTurbulence type="fractalNoise" baseFrequency="0.012 0.09" numOctaves="2" seed="7" result="n"><animate attributeName="baseFrequency" dur="6s" values="0.012 0.09;0.018 0.07;0.012 0.09" repeatCount="indefinite"/></feTurbulence><feDisplacementMap in="SourceGraphic" in2="n" scale="14"/></filter>' : "") +
    (has("metaball-lava") ? '<filter id="w-goo"><feGaussianBlur stdDeviation="12" result="b"/><feColorMatrix in="b" values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 22 -9"/></filter>' : ""))};document.body.appendChild(svg)`);
  parts.push(`})();</script>`);
  return ids.length ? parts.join("") : "";
}

export function formatEffectsGuidance(text = "", max = 2) {
  const ids = pickEffects(text, max);
  if (!ids.length) return "";
  return [
    `PREMIUM EFFECTS (original WAIS components — patterns only, copy nobody's code/assets): use ONLY these ${ids.length} effect(s), no more (performance guard): ${ids.join(", ")}.`,
    ...ids.map((id) => { const d = DEFS.find((x) => x.id === id); return `- ${d.name}: ${d.markup}`; }),
    "Rules: effects decorate, content leads — real headline/prices/CTA stay readable without JS; touch devices get the static fallback; never hide the real cursor; no canvas, no Three.js, no external library; prefers-reduced-motion leaves a complete static page.",
    "Include EFFECTS CSS verbatim after WAIS component CSS, EFFECTS JS verbatim before </body>:",
    effectsCss(ids),
    effectsJs(ids),
  ].join("\n");
}
