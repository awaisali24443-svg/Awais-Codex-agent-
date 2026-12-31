// Preview srcdoc wrapper (T2 fix): hash-link clicks inside a srcdoc
// iframe navigate it to the PARENT url fragment; the parent sends
// x-frame-options DENY, so the preview died with "refused to connect"
// (Noor Coffee Menu link). Intercept anchors in-frame: hash links
// scroll to their target, external links open in a new tab. The
// iframe sandbox is allow-scripts allow-popups WITHOUT
// allow-same-origin, so artifact code cannot reach parent/storage.
const ANCHOR_GUARD = `<script>(function(){document.addEventListener("click",function(e){var a=e.target&&e.target.closest?e.target.closest("a[href]"):null;if(!a)return;var h=a.getAttribute("href")||"";if(h.charAt(0)==="#"){e.preventDefault();var t=h.length>1&&document.getElementById(decodeURIComponent(h.slice(1)));if(t)t.scrollIntoView({behavior:"smooth"});else window.scrollTo({top:0,behavior:"smooth"});}else if(/^https?:\\/\\//i.test(h)){a.target="_blank";a.rel="noopener";}else{e.preventDefault();}},true);})();<\/script>`;

export function previewSrcdoc(body) {
  const html = String(body || "");
  if (/<\/body\s*>/i.test(html)) return html.replace(/<\/body\s*>/i, `${ANCHOR_GUARD}</body>`);
  return html + ANCHOR_GUARD;
}
