// WAIS gallery/media system — ORIGINAL patterns: photo grid +
// lightbox, before/after slider, video poster (click-to-play).
// Single-file friendly CSS + tiny JS. Honest media only: owner
// photos first, free stock only with a source log; before/after
// must be the same subject/angle, never faked or filtered apart.

export const GALLERY = {
  id: "gallery-media",
  sections: "gallery-grid,lightbox,before-after,video-poster",
  timing: { fadeMs: 260, slideMs: 320, ease: "cubic-bezier(.22,.8,.28,1)" },
  categories: ["salon", "real-estate", "agency", "restaurant-cafe",
    "bakery", "fitness", "home-services", "ecommerce"],
};
const WANTS = /\b(gallery|photos?|pictures?|portfolio|before[ /-]?after|showcase work|our work|video|reel|tour|walkthrough)\b/i;
export const wantsGallery = (text = "", category = "") =>
  WANTS.test(String(text)) || GALLERY.categories.includes(category);

export function galleryCss() {
  const t = GALLERY.timing;
  return `.w-gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:16px}
.w-gallery figure{margin:0;position:relative;border-radius:var(--radius,18px);overflow:hidden;background:var(--surface)}
.w-gallery button{display:block;width:100%;padding:0;border:0;background:none;cursor:zoom-in}
.w-gallery img{width:100%;aspect-ratio:4/3;object-fit:cover;display:block;transition:transform ${t.slideMs}ms ${t.ease}}
.w-gallery button:hover img{transform:scale(1.04)}
.w-gallery button:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
.w-gallery figcaption{padding:12px 14px;color:var(--ink);font-size:.92rem}
.w-gallery .w-wide{grid-column:span 2}.w-gallery .w-wide img{aspect-ratio:16/9}
.w-lightbox{position:fixed;inset:0;z-index:70;display:none;background:rgb(0 0 0/.92);color:#fff}
.w-lightbox[data-open="true"]{display:grid;grid-template-rows:1fr auto;place-items:center}
.w-lightbox figure{margin:0;max-width:min(1100px,94vw);text-align:center}
.w-lightbox img{max-width:100%;max-height:78vh;object-fit:contain;border-radius:14px}
.w-lightbox figcaption{padding:14px 8px 4px}
.w-lb-bar{display:flex;gap:12px;align-items:center;padding:0 0 22px}
.w-lb-btn{min-width:52px;min-height:52px;border-radius:999px;border:1px solid rgb(255 255 255/.4);background:rgb(255 255 255/.08);color:#fff;font-size:1.15rem;cursor:pointer}
.w-lb-btn:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
.w-lb-count{font-variant-numeric:tabular-nums;letter-spacing:.08em}
.w-ba{position:relative;border-radius:var(--radius,18px);overflow:hidden;--pos:50%;background:var(--surface)}
.w-ba img{display:block;width:100%;aspect-ratio:16/10;object-fit:cover}
.w-ba .w-ba-after{position:absolute;inset:0;clip-path:inset(0 0 0 var(--pos))}
.w-ba .w-ba-line{position:absolute;top:0;bottom:0;left:var(--pos);width:3px;background:#fff;box-shadow:0 0 0 1px rgb(0 0 0/.25);pointer-events:none}
.w-ba .w-ba-tag{position:absolute;top:14px;padding:6px 12px;border-radius:999px;background:rgb(0 0 0/.55);color:#fff;font-size:.72rem;font-weight:700;letter-spacing:.12em;text-transform:uppercase;pointer-events:none}
.w-ba .w-ba-tag.before{left:14px}.w-ba .w-ba-tag.after{right:14px}
.w-ba input[type=range]{position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:ew-resize;margin:0}
.w-ba input[type=range]:focus-visible{opacity:1;outline:3px solid var(--accent);outline-offset:-3px}
.w-video{position:relative;border-radius:var(--radius,18px);overflow:hidden;background:#000;aspect-ratio:16/9}
.w-video video,.w-video img{width:100%;height:100%;object-fit:cover;display:block}
.w-video-play{position:absolute;inset:0;display:grid;place-items:center;border:0;background:linear-gradient(rgb(0 0 0/.08),rgb(0 0 0/.45));color:#fff;cursor:pointer}
.w-video-play span{width:76px;height:76px;border-radius:999px;display:grid;place-items:center;background:var(--accent);color:var(--accent-ink);font-size:1.6rem;transition:transform ${t.fadeMs}ms ${t.ease}}
.w-video-play:hover span{transform:scale(1.07)}
.w-video-play:focus-visible{outline:3px solid var(--accent);outline-offset:-3px}
.w-video[data-playing="true"] .w-video-play{display:none}
.w-video figcaption{position:absolute;left:16px;bottom:14px;color:#fff;font-weight:700;pointer-events:none}
@media(max-width:760px){.w-gallery{grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px}.w-gallery .w-wide{grid-column:span 1}}
@media(prefers-reduced-motion:reduce){.w-gallery img,.w-video-play span{transition:none}.w-gallery button:hover img{transform:none}}`;
}

// Lightbox over [data-gallery] figures, before/after range,
// video poster click-to-play. Keyboard: Esc/arrows; swipe on
// touch; focus returns to the thumbnail that opened it.
export function galleryJs() {
  return `<script>(function(){
var figs=[].slice.call(document.querySelectorAll('[data-gallery] figure')),
box=document.querySelector('.w-lightbox'),img=box&&box.querySelector('img'),
cap=box&&box.querySelector('figcaption'),count=box&&box.querySelector('[data-lb-count]'),
idx=0,lastFocus=null;
function show(i){if(!figs.length||!box)return;idx=(i+figs.length)%figs.length;
var src=figs[idx].querySelector('img'),text=figs[idx].querySelector('figcaption');
img.src=src.dataset.full||src.src;img.alt=src.alt||'';
cap.textContent=text?text.textContent:src.alt||'';
if(count)count.textContent=(idx+1)+' / '+figs.length}
function open(i,btn){lastFocus=btn||document.activeElement;show(i);
box.dataset.open='true';document.body.style.overflow='hidden';
var c=box.querySelector('[data-lb-close]');if(c)c.focus()}
function close(){if(!box)return;box.dataset.open='false';
document.body.style.overflow='';if(lastFocus)lastFocus.focus()}
figs.forEach(function(f,i){var b=f.querySelector('button');
if(b)b.addEventListener('click',function(){open(i,b)})});
if(box){box.querySelector('[data-lb-close]').addEventListener('click',close);
box.querySelector('[data-lb-prev]').addEventListener('click',function(){show(idx-1)});
box.querySelector('[data-lb-next]').addEventListener('click',function(){show(idx+1)});
box.addEventListener('click',function(e){if(e.target===box)close()});
var tx=null;box.addEventListener('touchstart',function(e){tx=e.touches[0].clientX},{passive:true});
box.addEventListener('touchend',function(e){if(tx===null)return;
var dx=e.changedTouches[0].clientX-tx;tx=null;
if(Math.abs(dx)>48)show(idx+(dx<0?1:-1))},{passive:true})}
document.addEventListener('keydown',function(e){
if(!box||box.dataset.open!=='true')return;
if(e.key==='Escape')close();
if(e.key==='ArrowRight')show(idx+1);
if(e.key==='ArrowLeft')show(idx-1)});
document.querySelectorAll('.w-ba input[type=range]').forEach(function(r){
var wrap=r.closest('.w-ba');function sync(){wrap.style.setProperty('--pos',r.value+'%');
r.setAttribute('aria-valuetext',r.value+'% after shown')}
r.addEventListener('input',sync);sync()});
document.querySelectorAll('.w-video').forEach(function(v){
var btn=v.querySelector('.w-video-play'),vid=v.querySelector('video');
if(!btn||!vid)return;btn.addEventListener('click',function(){
v.dataset.playing='true';vid.controls=true;vid.play()});
vid.addEventListener('pause',function(){if(vid.currentTime>0&&!vid.ended)return;
v.dataset.playing='false';vid.controls=false})});
})();</script>`;
}

export function formatGalleryGuidance() {
  return [
    "GALLERY/MEDIA SYSTEM (original WAIS patterns — grid + lightbox, before/after, video poster):",
    'Grid: <div class="w-gallery" data-gallery><figure class="w-wide (first/hero only)"><button type="button" aria-label="View larger: caption"><img src="owner-or-stock-logged" data-full="large-version" alt="Real description" loading="lazy" decoding="async" width="1200" height="900"></button><figcaption>Real caption: dish/room/work + area if supplied</figcaption></figure>…6–12 figures, vary one wide, rest 4/3…</div>',
    'Lightbox (once, before </body>): <div class="w-lightbox" data-open="false" role="dialog" aria-modal="true" aria-label="Photo viewer"><figure><img alt=""><figcaption></figcaption></figure><div class="w-lb-bar"><button class="w-lb-btn" data-lb-prev aria-label="Previous photo">‹</button><span class="w-lb-count" data-lb-count></span><button class="w-lb-btn" data-lb-next aria-label="Next photo">›</button><button class="w-lb-btn" data-lb-close aria-label="Close viewer">×</button></div></div> — Esc/arrows/swipe built in, focus returns to thumbnail.',
    'Before/after (salon, dental, cleaning, renovation, fitness — ONLY with real pair): <div class="w-ba"><img src="before" alt="Before: …"><img class="w-ba-after" src="after" alt="After: …"><span class="w-ba-tag before">Before</span><span class="w-ba-tag after">After</span><span class="w-ba-line"></span><input type="range" min="0" max="100" value="50" aria-label="Reveal after photo"></div>',
    'Video poster: <figure class="w-video" data-playing="false"><video poster="owner-poster.jpg" preload="none" playsinline src="owner-video.mp4"></video><button class="w-video-play" type="button" aria-label="Play video: title"><span aria-hidden="true">▶</span></button><figcaption>Real title</figcaption></figure> — click-to-play only, never autoplay with sound, poster is a real frame/photo.',
    "Honesty: owner photos/video first; stock only free + source-logged (stock contract), never stock people as owner/team/patients/results. Before/after = same subject, same angle/light, no filter/beauty edit on one side, label real timeframe only if supplied; no pair supplied = no before/after section. Alt text describes the actual image (no keyword stuffing, decorative = alt=\"\"). Performance: loading=lazy + width/height on every img (no layout shift), data-full only for lightbox, video preload=none. Tap targets ≥52px in lightbox, reduced motion static, without JS grid/captions/before-after images still readable.",
    "Include GALLERY CSS verbatim after WAIS component CSS, GALLERY JS verbatim before </body>:",
    galleryCss(),
    galleryJs(),
  ].join("\n");
}
