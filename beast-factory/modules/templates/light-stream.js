// WAIS "light-stream" premium dark recipe — ORIGINAL implementation of
// a pattern the owner liked in a reference reel (dark page, one stream
// of lime light running through the whole page: counts the page in,
// folds into the logo, flows through sections on scroll). Pattern and
// motion timing only — no code, assets or design copied from anyone.
// Canvas-free: CSS + inline SVG + one tiny scroll listener (rAF,
// passive). Three.js *feel* (depth, glow, easing) without the weight.
// Contrast: ink on bg 18.1:1, lime on bg 13.2:1,
// accent-ink on lime 11.8:1, muted on bg 10.2:1 — all pass WCAG AA.
// Reduced motion: intro hidden, stream static, reveals instant.

export const LIGHT_STREAM = {
  id: "light-stream",
  palette: { bg: "#07090a", surface: "#0e1210", ink: "#f2f5e9", muted: "#b3bda3",
    accent: "#a3e635", accent2: "#65a30d", accentInk: "#131a05" },
  timing: { introMs: 1400, logoFoldMs: 900, revealMs: 720, staggerMs: 90,
    ease: "cubic-bezier(.22,.8,.28,1)" },
  sections: "intro-count,hero,marquee,work-or-services,process,proof,cta,footer",
};
const PREMIUM = /\b(premium|dark|3d|three\.?js|awwwards|immersive|futuristic|neon|light[- ]?stream|relay|cinematic|agency[- ]?style)\b/i;
export const wantsLightStream = (text = "") => PREMIUM.test(String(text));

export function lightStreamCss() {
  const p = LIGHT_STREAM.palette, t = LIGHT_STREAM.timing;
  return `:root{--bg:${p.bg};--surface:${p.surface};--ink:${p.ink};--muted:${p.muted};--accent:${p.accent};--accent2:${p.accent2};--accent-ink:${p.accentInk};--stream:0}
body{background:var(--bg);color:var(--ink)}
.w-stream{position:fixed;inset:0;z-index:1;pointer-events:none}
.w-stream svg{width:100%;height:100%}
.w-stream .track{fill:none;stroke:color-mix(in srgb,var(--accent) 16%,transparent);stroke-width:2}
.w-stream .flow{fill:none;stroke:var(--accent);stroke-width:2.5;stroke-linecap:round;filter:drop-shadow(0 0 6px color-mix(in srgb,var(--accent) 80%,transparent));stroke-dasharray:100;stroke-dashoffset:calc(100 - var(--stream)*100)}
.w-stream .head{fill:var(--accent);filter:drop-shadow(0 0 10px var(--accent))}
main,header,footer{position:relative;z-index:2}
.w-stream-intro{position:fixed;inset:0;z-index:80;display:grid;place-items:center;background:var(--bg);animation:w-intro-out 500ms ${t.ease} ${t.introMs}ms both}
.w-stream-count{font-family:var(--display);font-size:clamp(4rem,14vw,9rem);font-weight:800;color:var(--accent);letter-spacing:-.03em}
@keyframes w-intro-out{to{opacity:0;visibility:hidden}}
.w-stream-logo{display:inline-flex;align-items:center;gap:10px;text-decoration:none;font-weight:800}
.w-stream-logo .fold{width:26px;height:26px;perspective:300px}
.w-stream-logo .fold i{display:block;width:100%;height:100%;background:linear-gradient(135deg,var(--accent),var(--accent2));border-radius:6px;transform-origin:left center;animation:w-fold ${t.logoFoldMs}ms ${t.ease} ${t.introMs}ms both}
@keyframes w-fold{from{transform:rotateY(88deg) scaleX(.12);opacity:.2}to{transform:none;opacity:1}}
[data-stream]{opacity:0;transform:translateY(26px);transition:opacity ${t.revealMs}ms ${t.ease},transform ${t.revealMs}ms ${t.ease};transition-delay:calc(var(--i,0)*${t.staggerMs}ms)}
[data-stream].is-in{opacity:1;transform:none}
.w-stream-node{width:11px;height:11px;border-radius:50%;background:var(--bg);border:3px solid var(--accent);box-shadow:0 0 12px color-mix(in srgb,var(--accent) 70%,transparent)}
@media(max-width:760px){.w-stream{opacity:.55}}
@media(prefers-reduced-motion:reduce){.w-stream-intro{display:none}[data-stream]{opacity:1;transform:none;transition:none}.w-stream-logo .fold i{animation:none}}`;
}

// Tiny original scroll driver: sets --stream (0..1), moves the glow
// head along the SVG path, counts the intro in, reveals sections.
// No library, no canvas. Safe if elements are missing.
export function lightStreamJs() {
  return `<script>(function(){var r=document.documentElement,path=document.querySelector('.w-stream .flow'),head=document.querySelector('.w-stream .head'),count=document.querySelector('.w-stream-count');
var reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
if(count&&!reduced){var t0=performance.now();(function tick(now){var k=Math.min(1,(now-t0)/${LIGHT_STREAM.timing.introMs});count.textContent=Math.round(k*100);if(k<1)requestAnimationFrame(tick)})(t0)}
else if(count){count.textContent='100'}
var len=path?path.getTotalLength():0,ticking=false;
function update(){ticking=false;var max=r.scrollHeight-innerHeight,k=max>0?Math.min(1,scrollY/max):1;r.style.setProperty('--stream',k);
if(path&&head&&len){var pt=path.getPointAtLength(k*len);head.setAttribute('cx',pt.x);head.setAttribute('cy',pt.y)}}
addEventListener('scroll',function(){if(!ticking){ticking=true;requestAnimationFrame(update)}},{passive:true});update();
var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){e.target.classList.add('is-in');io.unobserve(e.target)}})},{threshold:.18});
document.querySelectorAll('[data-stream]').forEach(function(el,i){el.style.setProperty('--i',i%4);io.observe(el)})})();</script>`;
}

export function formatLightStreamGuidance() {
  const t = LIGHT_STREAM.timing;
  return [
    "LIGHT-STREAM PREMIUM DARK RECIPE (owner-requested pattern — original WAIS implementation, copy nobody's code/assets):",
    "One continuous lime light stream runs through the WHOLE page. Structure exactly:",
    "1. Count-in intro: <div class=\"w-stream-intro\"><span class=\"w-stream-count\">0</span></div> — counts 0→100 over ~1.4s, then fades out. Never block content longer; reduced-motion hides it.",
    "2. Stream layer right after <body>: <div class=\"w-stream\" aria-hidden=\"true\"><svg viewBox=\"0 0 100 100\" preserveAspectRatio=\"none\"><path class=\"track\" pathLength=\"100\" d=\"M50 0 C 78 18, 22 34, 50 50 C 78 66, 22 82, 50 100\"/><path class=\"flow\" pathLength=\"100\" d=\"M50 0 C 78 18, 22 34, 50 50 C 78 66, 22 82, 50 100\"/><circle class=\"head\" r=\"1.1\" cx=\"50\" cy=\"0\"/></svg></div> — the S-curve path may bend around YOUR sections, but it is ONE path top→bottom; scroll draws it (dashoffset) with a glowing head. No canvas, no Three.js, no external library.",
    "3. Logo fold: nav logo = <a class=\"w-stream-logo\" href=\"#top\"><span class=\"fold\"><i></i></span>Brand</a> — the lime mark folds open after the count-in, as if the stream folded into the logo.",
    `4. Section flow: put data-stream on every section head/card (stagger ${t.staggerMs}ms, reveal ${t.revealMs}ms ${t.ease}); drop a .w-stream-node dot where the stream crosses each section. Sections: ${LIGHT_STREAM.sections.split(",").join(" → ")}.`,
    "5. Palette override (dark, high contrast — QA-checked): --bg:#07090a; --surface:#0e1210; --ink:#f2f5e9; --muted:#b3bda3; --accent:#a3e635; --accent2:#65a30d; --accent-ink:#131a05. Lime is the ONLY accent colour; text stays ink/muted, lime for stream, nodes, eyebrows, primary CTA. No purple/blue gradient, no glass blobs (anti-slop gate).",
    "6. Include the LIGHT-STREAM CSS below after the WAIS component CSS, and the LIGHT-STREAM JS verbatim before </body>. Motion decisions are the design: slow ease-out reveals, nothing bounces, nothing spins, hover stays subtle. prefers-reduced-motion must leave a complete static page.",
    "LIGHT-STREAM CSS (include verbatim):",
    lightStreamCss(),
    "LIGHT-STREAM JS (include verbatim before </body>):",
    lightStreamJs(),
  ].join("\n");
}
