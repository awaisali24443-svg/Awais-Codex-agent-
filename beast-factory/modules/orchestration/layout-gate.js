// Split mechanically from better.js (modularization M6, zero behavior change).
// Deterministic CSS layout gate + real-browser layout gate when a driver exists.

// ---- Layout gate (comparison gap: Devin/Replit render in a real browser) ----
// Vercel serverless has no Chromium, so this is a deterministic CSS layout
// model at phone (390px) + desktop widths: it parses style blocks/inline
// styles and flags what a real render would show as broken — fixed widths
// overflowing the phone, 100vw+padding scrollbars, unguarded media/tables,
// sub-44px tap targets, tiny text, same-colour text, fixed bars covering
// content, multi-column layouts with no media query. Honest label: layout
// MODEL, not a browser render; browserLayoutGate() below does the real
// render when a Chromium driver is installed (local/CI), never fakes it.
const lum=(hex)=>{const h=hex.replace("#","");const v=h.length===3?[...h].map(c=>c+c).join(""):h;
  const [r,g,b]=[0,2,4].map(i=>parseInt(v.slice(i,i+2),16)/255).map(c=>c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4);
  return 0.2126*r+0.7152*g+0.0722*b;};
export function layoutGate(artifacts=[]) {
  const findings=[]; let checked=0;
  for (const a of artifacts) {
    if (!a||typeof a!=="object") continue;
    const name=a.name||"artifact", body=String(a.content||"");
    if (!/\.html?$/i.test(name)&&!/<html[\s>]/i.test(body.slice(0,2000))) continue;
    checked++;
    const css=[...body.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(m=>m[1]).join("\n")
      +" "+[...body.matchAll(/\bstyle=["']([^"']+)["']/gi)].map(m=>`{${m[1]}}`).join("\n");
    const rules=[...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m=>({sel:m[1].trim(),decl:m[2]}));
    const hasMedia=/@media[^{]*max-width/i.test(css);
    const add=(severity,check,detail)=>findings.push({severity,check:`layout:${check}`,detail:`${name}: ${detail}`});
    for (const {sel,decl} of rules) {
      const d=decl.toLowerCase();
      const w=d.match(/(?:^|;)\s*(?:min-)?width\s*:\s*(\d+(?:\.\d+)?)px/);
      if (w&&+w[1]>390&&!/max-width\s*:\s*(100%|\d+vw)/.test(d)&&!hasMedia)
        add(+w[1]>=600?"blocker":"warning","fixed-width-overflow",
          `${sel.slice(0,60)} fixed ${w[1]}px wide, no max-width:100%/media query — horizontal scroll on a 390px phone`);
      if (/width\s*:\s*100vw/.test(d)&&/padding/.test(d)&&!/box-sizing\s*:\s*border-box/.test(css))
        add("warning","100vw-padding","width:100vw + padding without border-box — permanent horizontal scrollbar");
      const fs=d.match(/font-size\s*:\s*(\d+(?:\.\d+)?)px/);
      if (fs&&+fs[1]<12) add(+fs[1]<10?"blocker":"warning","tiny-text",
        `${sel.slice(0,60)} font-size ${fs[1]}px — unreadable on phone`);
      if (/(^|[\s,])(button|a|input|select)(\b|:|\.|#|\[)/.test(sel)) {
        const h=d.match(/(?:^|;)\s*(?:min-)?height\s*:\s*(\d+(?:\.\d+)?)px/);
        if (h&&+h[1]<40) add("warning","tap-target",
          `${sel.slice(0,60)} height ${h[1]}px < 44px tap target — hard to tap`);
      }
      const fg=d.match(/(?:^|;)\s*color\s*:\s*(#[0-9a-f]{3,6})\b/);
      const bg=d.match(/background(?:-color)?\s*:\s*(#[0-9a-f]{3,6})\b/);
      if (fg&&bg){const [l1,l2]=[lum(fg[1]),lum(bg[1])].sort((x,y)=>y-x);
        const ratio=(l1+0.05)/(l2+0.05);
        if (ratio<3) add("warning","contrast",
          `${sel.slice(0,60)} text ${fg[1]} on ${bg[1]} contrast ${ratio.toFixed(1)}:1 — washed out/invisible`);}
      if (/position\s*:\s*fixed/.test(d)&&/bottom\s*:\s*0/.test(d)
          &&!/padding-bottom/.test(css))
        add("warning","fixed-bar-cover",
          `${sel.slice(0,60)} fixed bottom bar, no body padding-bottom — covers last content/buttons`);
      if (/height\s*:\s*100vh/.test(d)&&!/100dvh|100svh/.test(css))
        add("warning","100vh-mobile","height:100vh without dvh/svh — mobile browser chrome crops the bottom");
    }
    if (/<(img|video|iframe)\b/i.test(body)&&!/max-width\s*:\s*100%/.test(css))
      add("warning","media-overflow","img/video/iframe present, no max-width:100% rule — wide media overflows phone");
    if (/<table\b/i.test(body)&&!/overflow-x\s*:\s*(auto|scroll)/.test(css))
      add("warning","table-overflow","table without overflow-x:auto wrapper — wide table breaks phone layout");
    if (!hasMedia&&/grid-template-columns\s*:\s*(repeat\(\s*[3-9]|[^;]*(\dfr\s+){2,})/.test(css))
      add("warning","no-media-query","multi-column grid, no max-width media query — columns crush on phone");
    if (/white-space\s*:\s*nowrap/.test(css)&&!/overflow(-x)?\s*:\s*(auto|scroll|hidden)/.test(css))
      add("warning","nowrap-overflow","white-space:nowrap without overflow guard — long text pushes page sideways");
  }
  return { ok:!findings.some(f=>f.severity==="blocker"), browserRun:false, layoutModel:true,
    viewports:[390,1280], artifactsChecked:checked,
    note:"deterministic CSS layout model at 390/1280px; not a real browser render",
    findings };
}
// Real browser render when a driver exists (local/CI with puppeteer or
// playwright installed). On Vercel serverless neither is bundled, so this
// reports available:false honestly instead of claiming a browser run.
export async function browserLayoutGate(artifacts=[]) {
  let driver=null;
  for (const mod of ["puppeteer","playwright"]) {
    try { driver={mod,lib:await import(mod)}; break; } catch {}
  }
  if (!driver) return { available:false, browserRun:false,
    note:"no Chromium driver installed (puppeteer/playwright) — layout model only, no browser render claimed",
    findings:[] };
  const findings=[];
  const browser=driver.mod==="puppeteer"
    ? await driver.lib.default.launch({args:["--no-sandbox"]})
    : await driver.lib.chromium.launch();
  try {
    for (const a of artifacts) {
      const body=String(a?.content||"");
      if (!/\.html?$/i.test(a?.name||"")&&!/<html[\s>]/i.test(body.slice(0,2000))) continue;
      for (const width of [390,1280]) {
        const page=await browser.newPage();
        await page.setViewport?.({width,height:844});
        await page.setContent(body,{waitUntil:"load"});
        const m=await page.evaluate(()=>({sw:document.documentElement.scrollWidth,
          iw:window.innerWidth,
          small:[...document.querySelectorAll("button,a,input")].filter(e=>{
            const r=e.getBoundingClientRect();return r.width>0&&(r.height<40);}).length}));
        if (m.sw>m.iw+1) findings.push({severity:"blocker",check:"browser:h-overflow",
          detail:`${a.name} @${width}px: scrollWidth ${m.sw} > viewport ${m.iw}`});
        if (m.small) findings.push({severity:"warning",check:"browser:tap-target",
          detail:`${a.name} @${width}px: ${m.small} tap targets under 40px tall`});
        await page.close();
      }
    }
  } finally { await browser.close(); }
  return { available:true, browserRun:true, driver:driver.mod,
    ok:!findings.some(f=>f.severity==="blocker"), findings };
}
