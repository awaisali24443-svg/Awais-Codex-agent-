// Motion pack (P2): one timing system per page, transform/opacity only.
// Profiles: calm (clinic/legal/dashboard), standard (local business),
// premium (hero/effects/showcase briefs). Reduced-motion = static page.
export const MOTION_PROFILES = {
  calm: { intro: 0, reveal: 320, stagger: 40, hover: 160, scene: 0, ease: "cubic-bezier(.22,.8,.28,1)" },
  standard: { intro: 600, reveal: 560, stagger: 70, hover: 180, scene: 720, ease: "cubic-bezier(.22,.8,.28,1)" },
  premium: { intro: 1200, reveal: 720, stagger: 90, hover: 220, scene: 900, ease: "cubic-bezier(.16,1,.3,1)" },
};
const CALM = /^(clinic|legal|dashboard-crud)$/;
const PREMIUM = /\b(premium|luxury|cinematic|immersive|awwwards|3d|animated|motion|scroll|hero-object|showcase|agency|portfolio)\b/i;
export function motionProfileFor(category = "", brief = "") {
  if (CALM.test(category)) return "calm";
  return PREMIUM.test(String(brief)) ? "premium" : "standard";
}
export const motionTokens = (profile = "standard") => MOTION_PROFILES[profile] || MOTION_PROFILES.standard;
// CSS: variables + [data-reveal] entrance, [data-scene] scroll progress
// hook (--scene 0..1 set by JS), hover lift. Static under reduced motion.
export function motionCss(profile = "standard") {
  const t = motionTokens(profile);
  return `:root{--m-intro:${t.intro}ms;--m-reveal:${t.reveal}ms;--m-stagger:${t.stagger}ms;--m-hover:${t.hover}ms;--m-scene:${t.scene}ms;--m-ease:${t.ease}}`
    + `[data-reveal]{opacity:0;transform:translateY(18px);transition:opacity var(--m-reveal) var(--m-ease),transform var(--m-reveal) var(--m-ease);transition-delay:calc(var(--i,0)*var(--m-stagger))}`
    + `[data-reveal].in{opacity:1;transform:none}`
    + `[data-scene]{--scene:0}[data-scene] .w-scene-object{transform:translateY(calc((1 - var(--scene))*24px)) scale(calc(.97 + var(--scene)*.03));transition:transform var(--m-scene) var(--m-ease)}`
    + `.w-hover{transition:transform var(--m-hover) var(--m-ease),box-shadow var(--m-hover) var(--m-ease)}@media(hover:hover){.w-hover:hover{transform:translateY(-3px)}}`
    + `@media(prefers-reduced-motion:reduce){[data-reveal]{opacity:1;transform:none;transition:none}[data-scene] .w-scene-object,.w-hover{transition:none;transform:none}}`;
}
// JS: IntersectionObserver reveal (once), rAF-throttled scene progress.
// Guards: reduced-motion/save-data reveal everything immediately, no loops.
export function motionJs() {
  return `(function(){var els=document.querySelectorAll("[data-reveal]");`
    + `if(matchMedia("(prefers-reduced-motion: reduce)").matches||(navigator.connection&&navigator.connection.saveData)){els.forEach(function(e){e.classList.add("in")});return}`
    + `var io=new IntersectionObserver(function(es){es.forEach(function(e){if(e.isIntersecting){e.target.classList.add("in");io.unobserve(e.target)}})},{threshold:.15});`
    + `els.forEach(function(e,i){e.style.setProperty("--i",i%6);io.observe(e)});`
    + `var scenes=document.querySelectorAll("[data-scene]"),tick=false;`
    + `function upd(){tick=false;scenes.forEach(function(s){var r=s.getBoundingClientRect(),p=Math.min(1,Math.max(0,(innerHeight-r.top)/(innerHeight+r.height)));s.style.setProperty("--scene",p.toFixed(3))})}`
    + `if(scenes.length){addEventListener("scroll",function(){if(!tick){tick=true;requestAnimationFrame(upd)}},{passive:true});upd()}})();`;
}
export function formatMotionGuidance(category = "", brief = "") {
  const profile = motionProfileFor(category, brief), t = motionTokens(profile);
  return [
    `MOTION PACK (${profile}): one timing system — intro ${t.intro}ms, reveal ${t.reveal}ms, stagger ${t.stagger}ms, hover ${t.hover}ms, scene ${t.scene}ms, ease ${t.ease}. Use CSS vars --m-intro/--m-reveal/--m-stagger/--m-hover/--m-scene/--m-ease; do not invent per-section timings.`,
    "Animate transform/opacity only (never width/height/top); reveal once via IntersectionObserver [data-reveal] with --i stagger (max 6 steps); scroll scenes via [data-scene] --scene progress, rAF-throttled, passive listener.",
    profile === "calm"
      ? "Calm profile: no intro/count-in, no parallax/scene camera — gentle reveal + hover only; trust beats spectacle here."
      : "Hero intro plays once and never blocks content/CTA; sections are scenes of one idea, not unrelated animations.",
    "prefers-reduced-motion and save-data: fully static, all content visible immediately; touch devices get no hover-dependent content; pause nothing off-screen because nothing loops forever.",
  ].join("\n");
}
