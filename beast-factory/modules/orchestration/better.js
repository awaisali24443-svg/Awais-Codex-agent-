// Better round (2026-12-30 Awais: "or bhi better banao").
// Preview assert gate (deterministic app-testing without a browser:
// structure/interaction/a11y assertions a real user would hit first),
// preview-per-run records, expanded golden evals. Honest: this is NOT a
// real browser run — no JS execution, no layout; labelled as such.
import { hashOf, executableChecks } from "./gaps.js";
import vm from "node:vm";
const cap=(v,n)=>String(v??"").trim().slice(0,n);

export function previewAssert(artifacts=[]) {
  const findings=[], asserts=[];
  for (const a of artifacts) {
    if (!a||typeof a!=="object") continue;
    const name=a.name||"artifact", body=String(a.content||"");
    if (!/\.html?$/i.test(name)&&!/<html[\s>]/i.test(body.slice(0,2000))) continue;
    const check=(key,pass,detail,severity="warning")=>{asserts.push({artifact:name,key,pass});if(!pass)findings.push({severity,check:`preview-assert:${key}`,detail:`${name}: ${detail}`});};
    check("title",/<title[^>]*>[^<]{2,}<\/title>/i.test(body),"missing/empty <title> — tab/share preview blank");
    check("viewport",/name=["']viewport["']/i.test(body),"no viewport meta — mobile renders zoomed-out desktop");
    check("lang",/<html[^>]*\blang=/i.test(body),"no lang attribute — screen readers/Urdu rendering suffer");
    check("h1",/<h1[\s>]/i.test(body),"no <h1> — user cannot tell what page is");
    check("body-content",body.replace(/<script[\s\S]*?<\/script>/gi,"").replace(/<style[\s\S]*?<\/style>/gi,"").replace(/<[^>]+>/g,"").trim().length>=40,"almost no visible text — blank-page risk","blocker");
    const ids=[...body.matchAll(/\bid=["']([^"']+)["']/gi)].map(m=>m[1]);
    check("unique-ids",new Set(ids).size===ids.length,"duplicate element ids — buttons/labels may target wrong element");
    const buttons=[...body.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)];
    check("button-labels",buttons.every(b=>b[1].replace(/<[^>]+>/g,"").trim().length>0||/aria-label=/i.test(b[0])),"button with no label — user cannot know what it does");
    const imgs=[...body.matchAll(/<img\b[^>]*>/gi)];
    check("img-alt",imgs.every(t=>/\balt=/i.test(t[0])),"image without alt — broken/slow data shows nothing");
    const links=[...body.matchAll(/<a\b[^>]*href=["']([^"']*)["']/gi)].map(m=>m[1]);
    check("link-targets",links.every(h=>h&&h!=="#"&&!/^javascript:/i.test(h)),"dead/unsafe link href (# or javascript:)");
    check("form-submit",!/<form\b/i.test(body)||/<(button|input)[^>]*type=["']submit["']|<button(?![^>]*type=)/i.test(body),"form with no submit control — user stuck");
    const anchors=links.filter(h=>h.startsWith("#")&&h.length>1).map(h=>h.slice(1));
    check("anchor-targets",anchors.every(id=>ids.includes(id)),"in-page link points to a missing section id — tap does nothing");
    check("meta-description",/<meta[^>]+name=["']description["'][^>]+content=["'][^"']{10,}["']/i.test(body),"no meta description — search/share preview weak");
    check("no-placeholder",!/\blorem ipsum\b|TODO:|placeholder text/i.test(body),"placeholder/lorem text left in page");
  }
  return { ok:!findings.some(f=>f.severity==="blocker"), browserRun:false,
    note:"deterministic preview assertions, not a real browser run",
    asserts, passed:asserts.filter(x=>x.pass).length, total:asserts.length, findings };
}

// ---- JS execution gate (comparison gap: Devin/Replit run the app) ----
// Runs inline scripts in a node:vm sandbox with a permissive DOM stub,
// fires DOMContentLoaded/load, then click handlers. Catches runtime
// errors syntax checks miss (null element, undefined fn, bad state).
// Honest label: JS execution, NOT a real browser — no layout, no CSS
// cascade, no network. Stub is permissive so missing browser APIs do
// not false-block; a throw means the page's own code broke.
export function executionGate(artifacts = []) {
  const findings = []; let ran = 0, clicks = 0;
  for (const a of artifacts) {
    if (!a || typeof a !== "object") continue;
    const name = a.name || "artifact", body = String(a.content || "");
    if (!/\.html?$/i.test(name) && !/<html[\s>]/i.test(body.slice(0, 2000))) continue;
    const scripts = [...body.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
      .map((m) => m[1]).filter((x) => x.trim());
    if (!scripts.length) continue;
    const listeners = [];
    const elCache = new Map();
    const makeEl = (key = "") => {
      if (elCache.has(key)) return elCache.get(key);
      const el = {
        style: {}, dataset: {}, children: [], childNodes: [], textContent: "", innerHTML: "",
        value: "", checked: false, disabled: false, className: "", id: "", tagName: "DIV",
        classList: { add() {}, remove() {}, toggle() { return false; }, contains() { return false; } },
        addEventListener(type, fn) { listeners.push({ type, fn }); },
        removeEventListener() {}, setAttribute() {}, getAttribute() { return null; },
        // Phase 0 (live dental task): dialog.showModal / input.removeAttribute
        // returned an element proxy, so calling them threw "is not a function"
        // and QA blocked a page that works in a real browser. Explicit
        // browser APIs pages commonly call; unknown props stay permissive.
        removeAttribute() {}, hasAttribute() { return false; }, toggleAttribute() { return false; },
        showModal() { this.open = true; }, show() { this.open = true; }, close() { this.open = false; },
        insertBefore(c) { return c; }, replaceChild(c) { return c; }, cloneNode() { return makeEl(`${key}-clone`); },
        contains() { return false; }, matches() { return false; }, dispatchEvent() { return true; },
        requestSubmit() {}, checkValidity() { return true; }, reportValidity() { return true; },
        setCustomValidity() {}, select() {}, setSelectionRange() {}, setRangeText() {},
        animate() { return { finished: Promise.resolve(), cancel() {}, finish() {} }; },
        getContext() { return makeEl(`${key}-ctx`); }, play() { return Promise.resolve(); },
        pause() {}, load() {}, canPlayType() { return ""; }, toDataURL() { return ""; },
        getBoundingClientRect2() {}, offsetParent: null, offsetWidth: 100, offsetHeight: 40,
        clientWidth: 100, clientHeight: 40, scrollWidth: 100, scrollHeight: 40,
        appendChild(c) { return c; }, append() {}, prepend() {}, remove() {}, click() {},
        querySelector(sel) { return makeEl(`${key} ${sel}`); },
        querySelectorAll(sel) { return [makeEl(`${key} ${sel}[0]`)]; }, closest() { return null; },
        getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 40, bottom: 40, right: 100 }; },
        focus() {}, blur() {}, submit() {}, reset() {}, scrollIntoView() {},
      };
      const proxy = new Proxy(el, {
        get(t, prop) { if (prop in t) return t[prop]; if (prop === Symbol.toPrimitive) return () => "";
          if (typeof prop === "symbol") return undefined;
          // Unknown member: callable + chainable stub, never "is not a function".
          const fn = function () { return makeEl(`${key}.${String(prop)}()`); };
          return new Proxy(fn, { get: (ft, fp) => fp === Symbol.toPrimitive ? () => "" : makeEl(`${key}.${String(prop)}.${String(fp)}`),
            set: () => true }); },
        set(t, prop, v) { t[prop] = v; return true; },
      });
      elCache.set(key, proxy); return proxy;
    };
    const documentStub = {
      ...makeEl("document"), body: makeEl("body"), head: makeEl("head"),
      documentElement: makeEl("html"), title: "", readyState: "complete",
      querySelector: (sel) => makeEl(sel), querySelectorAll: (sel) => [makeEl(`${sel}[0]`)],
      getElementById: (id) => makeEl(`#${id}`), getElementsByClassName: (c) => [makeEl(`.${c}[0]`)],
      createElement: (tag) => makeEl(`<${tag}>${Math.random()}`),
      addEventListener: (type, fn) => listeners.push({ type, fn }),
    };
    const storeMap = new Map();
    const storage = { getItem: (k) => storeMap.has(k) ? storeMap.get(k) : null,
      setItem(k, v) { storeMap.set(k, String(v)); }, removeItem(k) { storeMap.delete(k); },
      clear() { storeMap.clear(); } };
    const sandbox = {
      console: { log() {}, warn() {}, error() {}, info() {} },
      document: documentStub, navigator: { userAgent: "WAIS-execution-gate", language: "en" },
      location: { href: "https://preview.local/", origin: "https://preview.local", pathname: "/", search: "", hash: "" },
      localStorage: storage, sessionStorage: storage,
      setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
      requestAnimationFrame: () => 0, cancelAnimationFrame() {},
      fetch: () => Promise.resolve({ ok: true, json: async () => ({}), text: async () => "" }),
      alert() {}, confirm: () => true, prompt: () => null,
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      URL, URLSearchParams, JSON, Math, Date, Promise, Intl,
      innerWidth: 390, innerHeight: 844, devicePixelRatio: 2,
      addEventListener: (type, fn) => listeners.push({ type, fn }),
      removeEventListener() {}, scrollTo() {}, getComputedStyle: () => ({}),
    };
    sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
    try {
      const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
      for (const src of scripts) {
        ran++;
        new vm.Script(src.replace(/^\s*(import|export)\s.*$/gm, ""), { filename: name })
          .runInContext(ctx, { timeout: 250 });
      }
      const evt = { preventDefault() {}, stopPropagation() {}, target: makeEl("evt-target"), currentTarget: makeEl("evt-current") };
      for (const l of listeners.filter((x) => ["DOMContentLoaded", "load"].includes(x.type))) l.fn(evt);
      for (const l of listeners.filter((x) => x.type === "click").slice(0, 20)) { clicks++; l.fn(evt); }
    } catch (e) {
      findings.push({ severity: "blocker", check: "js-execution",
        detail: `${name}: page script throws at runtime — ${cap(e?.message || e, 180)}` });
    }
  }
  return { ok: !findings.some((f) => f.severity === "blocker"), browserRun: false,
    jsExecuted: true, scriptsRan: ran, clicksSimulated: clicks,
    note: "inline JS executed in VM DOM stub + click simulation; not a real browser (no layout/network)",
    findings };
}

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


// ---- Rendered DOM content gate (Phase0 Task1: 5/5 done, menu/hours empty
// in preview). Static price-counting passed because prices sat in a JS data
// array that never rendered (id mismatch / render bug). This gate builds a
// REAL element registry from the markup (getElementById/querySelector return
// null/[] for absent nodes, unlike the permissive execution stub), runs the
// inline scripts + DOMContentLoaded + timers, then inspects the RENDERED
// text of objective sections. Empty dynamic section = blocker -> repair.
const SECTION_RULES=[
  {key:"menu",obj:/\b(menu|prices?|rates?)\b/i,sel:/menu|items|price|rates/i,
   ok:(t)=>((t.match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi)||[]).length>=3),
   need:"at least 3 rendered menu items with Rs prices"},
  {key:"hours",obj:/\b(hours|timings?|opening)\b/i,sel:/hours|timing|opening|schedule/i,
   ok:(t)=>/\d{1,2}(:\d{2})?\s*(am|pm|baje)/i.test(t)||/\b(open|close[sd]?|subah|sham|raat)\b[^<]{0,40}\d/i.test(t),
   need:"rendered opening hours with times"},
  {key:"location",obj:/\b(location|address|map)\b/i,sel:/location|address|map|visit/i,
   ok:(t)=>t.trim().length>=15,need:"rendered location/address text"},
  {key:"services",obj:/\b(services?|treatments?)\b/i,sel:/services|treatments/i,
   ok:(t)=>t.trim().length>=30,need:"rendered services list"},
  {key:"fees",obj:/\b(fees?|courses?)\b/i,sel:/fees|courses|classes/i,
   ok:(t)=>t.trim().length>=20,need:"rendered courses/fees"},
  {key:"teachers",obj:/\b(teachers?|faculty|doctors?)\b/i,sel:/teachers|faculty|doctors|staff/i,
   ok:(t)=>t.trim().length>=15,need:"rendered teachers/doctors"},
  {key:"gallery",obj:/\bgallery\b/i,sel:/gallery|photos/i,
   ok:(t,el)=>t.trim().length>=10||el.htmlKids>0,need:"rendered gallery items"},
];
const stripTags=(h)=>String(h||"").replace(/<script[\s\S]*?<\/script>/gi," ").replace(/<style[\s\S]*?<\/style>/gi," ")
  .replace(/<[^>]+>/g," ").replace(/&nbsp;/gi," ").replace(/\s+/g," ").trim();
export function renderedDomGate(artifacts=[],objective=""){
  const findings=[]; const sections=[];
  // Primary deliverable only: an older mock/draft body beside a repaired
  // page must not block (same selection as fullQaGate primary).
  const htmlArts=artifacts.filter(a=>a?.content&&(/\.html?$/i.test(a.name||"")||/<html[\s>]/i.test(String(a.content).slice(0,2000))));
  const score=(a)=>(["code","design"].includes(a.owner)?3:a.gate||["qa","security"].includes(a.owner)?0:1);
  const primary=[...htmlArts].sort((x,y)=>score(y)-score(x)||(y.step||0)-(x.step||0)
    ||String(y.content).length-String(x.content).length)[0];
  for(const a of primary?[primary]:[]){
    if(!a||typeof a!=="object")continue;
    const name=a.name||"artifact",body=String(a.content||"");
    if(!/\.html?$/i.test(name)&&!/<html[\s>]/i.test(body.slice(0,2000)))continue;
    // Element registry from real markup.
    const els=[];const byId=new Map();
    const mkEl=(tag,id,classes,staticText)=>{
      const el={tagName:String(tag||"DIV").toUpperCase(),id:id||"",className:(classes||[]).join(" "),
        _classes:new Set(classes||[]),_static:staticText||"",_html:"",_text:null,_kids:[],htmlKids:0,
        style:{},dataset:{},value:"",checked:false,disabled:false,open:false,
        classList:{add(c){el._classes.add(c);},remove(c){el._classes.delete(c);},
          toggle(c){el._classes.has(c)?el._classes.delete(c):el._classes.add(c);return el._classes.has(c);},
          contains(c){return el._classes.has(c);}},
        addEventListener(t,fn){listeners.push({type:t,fn,el});},removeEventListener(){},
        setAttribute(k,v){if(k==="id"){el.id=v;byId.set(v,el);}if(k==="class"){el.className=v;el._classes=new Set(String(v).split(/\s+/).filter(Boolean));}},
        getAttribute(k){return k==="id"?el.id||null:k==="class"?el.className||null:null;},
        removeAttribute(){},hasAttribute(){return false;},toggleAttribute(){return false;},
        showModal(){el.open=true;},show(){el.open=true;},close(){el.open=false;},
        appendChild(c){if(c&&typeof c==="object"){el._kids.push(c);el.htmlKids++;}return c;},
        append(...cs){cs.forEach(c=>el.appendChild(typeof c==="string"?{_static:c,_kids:[],_html:"",_text:null,htmlKids:0}:c));},
        prepend(...cs){cs.forEach(c=>el.appendChild(c));},
        insertAdjacentHTML(pos,html){el._html+=String(html||"");el.htmlKids++;},
        insertBefore(c){return el.appendChild(c);},replaceChild(c){return c;},
        cloneNode(){return mkEl(el.tagName,"",[...el._classes],el._static);},
        remove(){},click(){},focus(){},blur(){},submit(){},reset(){},scrollIntoView(){},
        querySelector(sel){return query(sel)[0]||null;},querySelectorAll(sel){return query(sel);},
        closest(){return null;},matches(){return false;},contains(){return false;},
        getBoundingClientRect(){return{top:0,left:0,width:100,height:40,bottom:40,right:100};},
        getContext(){return new Proxy({},{get:()=>()=>({})});},
        requestSubmit(){},checkValidity(){return true;},reportValidity(){return true;},
        setCustomValidity(){},select(){},setSelectionRange(){},animate(){return{finished:Promise.resolve(),cancel(){},finish(){}};},
        play(){return Promise.resolve();},pause(){},load(){},canPlayType(){return "";},toDataURL(){return "";},
        offsetParent:null,offsetWidth:100,offsetHeight:40,clientWidth:100,clientHeight:40,scrollWidth:100,scrollHeight:40};
      Object.defineProperty(el,"innerHTML",{get(){return el._html;},
        set(v){el._html=String(v??"");el._kids=[];el.htmlKids=(el._html.match(/<(li|div|article|tr|p|span|a|button|img)\b/gi)||[]).length;}});
      Object.defineProperty(el,"textContent",{get(){return renderedText(el);},
        set(v){el._text=String(v??"");el._html="";el._kids=[];}});
      Object.defineProperty(el,"innerText",{get(){return renderedText(el);},set(v){el.textContent=v;}});
      Object.defineProperty(el,"children",{get(){return el._kids;}});
      Object.defineProperty(el,"childNodes",{get(){return el._kids;}});
      return new Proxy(el,{get(t,prop){if(prop in t)return t[prop];
          if(typeof prop==="symbol")return undefined;
          const fn=function(){return mkEl("DIV","",[],"");};
          return new Proxy(fn,{get:(ft,fp)=>fp===Symbol.toPrimitive?()=>"":undefined,set:()=>true});},
        set(t,prop,v){t[prop]=v;return true;}});
    };
    const renderedText=(el)=>{if(!el)return"";
      if(el._text!=null&&el._text!=="")return el._text;
      return [el._static,stripTags(el._html),...(el._kids||[]).map(renderedText)].filter(Boolean).join(" ").replace(/\s+/g," ").trim();};
    const listeners=[];
    const voidTags=new Set(["IMG","INPUT","BR","HR","META","LINK","SOURCE"]);
    for(const m of body.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/gi)){
      const tag=m[1].toUpperCase();if(["SCRIPT","STYLE","META","LINK","TITLE"].includes(tag))continue;
      const attrs=m[2]||"";
      const id=attrs.match(/\bid=(?:["']([^"']+)["']|([^\s>]+))/i)?.slice(1).find(Boolean)||"";
      const classes=((attrs.match(/\bclass=(?:["']([^"']+)["']|([^\s>]+))/i)?.slice(1).find(Boolean))||"").split(/\s+/).filter(Boolean);
      if(!id&&!classes.length&&!["BODY","MAIN","SECTION","UL","OL","TABLE","FORM","DIALOG"].includes(tag))continue;
      let staticText="";
      if(!voidTags.has(tag)){
        const rest=body.slice(m.index+m[0].length);
        const close=rest.search(new RegExp(`</${tag.toLowerCase()}\\s*>`,"i"));
        if(close>=0)staticText=stripTags(rest.slice(0,close));
      }
      const el=mkEl(tag,id,classes,staticText);els.push(el);
      if(id&&!byId.has(id))byId.set(id,el);
    }
    const query=(sel)=>{
      const parts=String(sel||"").trim().split(/\s+/);const last=parts[parts.length-1]||"";
      if(last.startsWith("#")){const e=byId.get(last.slice(1));return e?[e]:[];}
      if(last.startsWith("."))return els.filter(e=>e._classes.has(last.slice(1).split(/[.:[]/)[0]));
      const tag=last.split(/[.#[:]/)[0].toUpperCase();
      let out=tag?els.filter(e=>e.tagName===tag):[];
      const cls=last.match(/\.([a-z0-9_-]+)/i)?.[1];if(cls)out=out.filter(e=>e._classes.has(cls));
      const idm=last.match(/#([a-z0-9_-]+)/i)?.[1];if(idm)out=out.filter(e=>e.id===idm);
      return out;
    };
    const bodyEl=els.find(e=>e.tagName==="BODY")||mkEl("BODY","","",stripTags(body));
    const doc={body:bodyEl,head:mkEl("HEAD"),documentElement:mkEl("HTML"),title:"",readyState:"complete",
      getElementById:(id)=>byId.get(id)||null,
      querySelector:(sel)=>query(sel)[0]||null,querySelectorAll:(sel)=>query(sel),
      getElementsByClassName:(c)=>els.filter(e=>e._classes.has(c)),
      getElementsByTagName:(t)=>els.filter(e=>e.tagName===String(t).toUpperCase()),
      createElement:(tag)=>mkEl(tag),createTextNode:(t)=>({_static:String(t),_kids:[],_html:"",_text:null,htmlKids:0}),
      addEventListener:(type,fn)=>listeners.push({type,fn}),removeEventListener(){}};
    const storeMap=new Map();
    const storage={getItem:k=>storeMap.has(k)?storeMap.get(k):null,setItem(k,v){storeMap.set(k,String(v));},
      removeItem(k){storeMap.delete(k);},clear(){storeMap.clear();}};
    let timerRuns=0;
    const runTimer=(fn)=>{if(typeof fn==="function"&&timerRuns++<50){try{fn();}catch{}}return 0;};
    const sandbox={console:{log(){},warn(){},error(){},info(){}},document:doc,
      navigator:{userAgent:"WAIS-rendered-gate",language:"en"},
      location:{href:"https://preview.local/",origin:"https://preview.local",pathname:"/",search:"",hash:""},
      localStorage:storage,sessionStorage:storage,
      setTimeout:runTimer,clearTimeout(){},setInterval:()=>0,clearInterval(){},
      requestAnimationFrame:runTimer,cancelAnimationFrame(){},
      fetch:()=>Promise.resolve({ok:true,json:async()=>({}),text:async()=>""}),
      alert(){},confirm:()=>true,prompt:()=>null,
      matchMedia:()=>({matches:false,addEventListener(){}}),
      IntersectionObserver:class{observe(){}unobserve(){}disconnect(){}},
      ResizeObserver:class{observe(){}disconnect(){}},
      MutationObserver:class{observe(){}disconnect(){}},
      URL,URLSearchParams,JSON,Math,Date,Promise,Intl,
      innerWidth:390,innerHeight:844,devicePixelRatio:2,
      addEventListener:(type,fn)=>listeners.push({type,fn}),removeEventListener(){},
      scrollTo(){},getComputedStyle:()=>({})};
    sandbox.window=sandbox;sandbox.self=sandbox;sandbox.globalThis=sandbox;
    const scripts=[...body.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(m=>m[1]).filter(x=>x.trim());
    let scriptError=null;
    try{
      const ctx=vm.createContext(sandbox,{codeGeneration:{strings:false,wasm:false}});
      for(const src of scripts)
        new vm.Script(src.replace(/^\s*(import|export)\s.*$/gm,""),{filename:name}).runInContext(ctx,{timeout:250});
      const evt={preventDefault(){},stopPropagation(){},target:bodyEl,currentTarget:bodyEl};
      for(const l of listeners.filter(x=>["DOMContentLoaded","load"].includes(x.type)))l.fn(evt);
    }catch(e){scriptError=cap(e?.message||e,180);}
    // Objective sections must be visibly populated AFTER rendering.
    for(const rule of SECTION_RULES){
      const wanted=rule.obj.test(objective);
      const containers=els.filter(e=>rule.sel.test(`${e.id} ${e.className}`));
      if(!wanted&&!["menu","hours"].includes(rule.key))continue;
      if(!containers.length){
        if(wanted&&rule.key==="menu"){
          // No container, but a static visible menu (plain list) still counts.
          const visible=stripTags(body);
          const prices=(visible.match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi)||[]).length;
          if(!(/menu/i.test(visible)&&prices>=3))
            findings.push({severity:"blocker",check:"objective-content",
              detail:`${name}: objective asks for menu/prices but no menu container exists and visible text carries ${prices} price(s)`});
        }
        continue;
      }
      // Best container wins (a populated one beside an empty wrapper is fine
      // only if the populated one is the visible section; require the
      // largest-id/class match to carry content, else report the emptiest).
      const scored=containers.map(el=>({el,text:renderedText(el)}))
        .sort((x,y)=>y.text.length-x.text.length);
      const best=scored[0];
      sections.push({artifact:name,section:rule.key,renderedChars:best.text.length,
        container:best.el.id?`#${best.el.id}`:best.el.className||best.el.tagName});
      if(wanted&&!rule.ok(best.text,best.el))
        findings.push({severity:"blocker",check:"objective-content",
          detail:`${name}: ${rule.key} section renders empty/incomplete (${best.text.length} chars${scriptError?`, script error: ${scriptError}`:""}) — needs ${rule.need}; data in a JS array that never reaches the DOM does not count`});
      else if(!wanted&&best.text.length<10)
        findings.push({severity:"blocker",check:"objective-content",
          detail:`${name}: ${rule.key} container renders empty (${best.text.length} chars) — blank section in preview`});
    }
  }
  return{ok:!findings.some(f=>f.severity==="blocker"),browserRun:false,renderedDom:true,
    note:"scripts executed against a real element registry; objective sections inspected after render (not a real browser: no layout/network)",
    sections,findings};
}


// ---- Interaction QA gate (Phase0 all-5: artifacts rendered, controls dead:
// +Add total stayed Rs0, Book modal never opened, calculator options empty/
// total Rs0, search did not filter). Click/type/submit simulation against a
// real element tree (inline handlers, addEventListener + delegation, dialog,
// forms, search, calculator inputs). Targeted rules only — navigation/theme
// buttons are not false-blocked. Not a real browser: no layout/network.
export function interactionGate(artifacts=[],objective=""){
  const findings=[],checks=[];
  const htmlArts=artifacts.filter(a=>a?.content&&(/\.html?$/i.test(a.name||"")||/<html[\s>]/i.test(String(a.content).slice(0,2000))));
  const score=a=>(["code","design"].includes(a.owner)?3:a.gate||["qa","security"].includes(a.owner)?0:1);
  const primary=[...htmlArts].sort((x,y)=>score(y)-score(x)||(y.step||0)-(x.step||0)||String(y.content).length-String(x.content).length)[0];
  if(!primary)return{ok:true,browserRun:false,interactionSimulated:true,checks,findings};
  const name=primary.name||"artifact",body=String(primary.content||"");
  const VOID=new Set(["IMG","INPUT","BR","HR","META","LINK","SOURCE","AREA","BASE","COL","EMBED","TRACK","WBR"]);
  let els=[],listeners=[],docListeners=[],winListeners=[],ctx=null;
  const parseAttrs=str=>{const o={};for(const m of String(str||"").matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g))o[m[1].toLowerCase()]=m[2]??m[3]??m[4]??"";return o;};
  const camel=s=>s.replace(/-([a-z])/g,(_,c)=>c.toUpperCase());
  function mkEl(tag,attrs={}){
    const el={tagName:String(tag||"DIV").toUpperCase(),_attrs:{...attrs},_kids:[],_text:"",_listeners:{},
      parentNode:null,parentElement:null,style:{},dataset:{},value:attrs.value??"",checked:"checked" in attrs,
      disabled:"disabled" in attrs,open:"open" in attrs,selectedIndex:0,files:[],validity:{valid:true}};
    el.id=attrs.id||"";el.className=attrs.class||"";el.name=attrs.name||"";el.type=(attrs.type||(el.tagName==="BUTTON"?"submit":el.tagName==="INPUT"?"text":"")).toLowerCase();
    el._classes=new Set(el.className.split(/\s+/).filter(Boolean));
    for(const[k,v]of Object.entries(attrs)){if(k.startsWith("data-"))el.dataset[camel(k.slice(5))]=v;
      if(k==="style")for(const d of v.split(";")){const[i,...rest]=d.split(":");if(i)el.style[camel(i.trim())]=rest.join(":").trim();}}
    el.classList={add(...cs){cs.forEach(c=>el._classes.add(c));el.className=[...el._classes].join(" ");},
      remove(...cs){cs.forEach(c=>el._classes.delete(c));el.className=[...el._classes].join(" ");},
      toggle(c,force){const on=force??!el._classes.has(c);on?el._classes.add(c):el._classes.delete(c);el.className=[...el._classes].join(" ");return on;},
      contains:c=>el._classes.has(c)};
    el.setAttribute=(k,v)=>{el._attrs[k.toLowerCase()]=String(v);if(k==="id")el.id=String(v);if(k==="class"){el.className=String(v);el._classes=new Set(el.className.split(/\s+/).filter(Boolean));}if(k.startsWith("data-"))el.dataset[camel(k.slice(5))]=String(v);};
    el.getAttribute=k=>el._attrs[k.toLowerCase()]??null;
    el.removeAttribute=k=>{delete el._attrs[k.toLowerCase()];if(k==="hidden")el.hidden=false;};
    el.hasAttribute=k=>k.toLowerCase() in el._attrs;
    el.toggleAttribute=(k,force)=>{const on=force??!el.hasAttribute(k);on?el.setAttribute(k,""):el.removeAttribute(k);return on;};
    Object.defineProperty(el,"hidden",{get:()=>"hidden" in el._attrs,set:v=>{v?el._attrs.hidden="":delete el._attrs.hidden;}});
    Object.defineProperty(el,"children",{get:()=>el._kids.filter(k=>k.tagName)});
    Object.defineProperty(el,"childNodes",{get:()=>el._kids});
    Object.defineProperty(el,"options",{get:()=>el._kids.filter(k=>k.tagName==="OPTION")});
    Object.defineProperty(el,"elements",{get:()=>descendants(el).filter(k=>["INPUT","SELECT","TEXTAREA","BUTTON"].includes(k.tagName))});
    Object.defineProperty(el,"textContent",{get:()=>textOf(el),set:v=>{el._kids=[];el._text=String(v??"");}});
    Object.defineProperty(el,"innerText",{get:()=>textOf(el),set:v=>{el.textContent=v;}});
    Object.defineProperty(el,"innerHTML",{get:()=>el._kids.map(k=>k.tagName?`<${k.tagName.toLowerCase()}>${textOf(k)}</${k.tagName.toLowerCase()}>`:k._text||"").join("")||el._text,
      set:v=>{el._kids=[];el._text="";parseInto(String(v??""),el);registerTree(el);}});
    el.appendChild=c=>{if(c&&typeof c==="object"){c.parentNode=el;c.parentElement=el;el._kids.push(c);registerTree(c);}return c;};
    el.append=(...cs)=>cs.forEach(c=>el.appendChild(typeof c==="string"?{_text:c,_kids:[]}:c));
    el.prepend=(...cs)=>cs.forEach(c=>{if(c&&typeof c==="object"){c.parentNode=el;c.parentElement=el;el._kids.unshift(c);registerTree(c);}});
    el.replaceChildren=(...cs)=>{el._kids=[];el.append(...cs);};
    el.insertAdjacentHTML=(pos,html)=>{const frag=mkEl("DIV");parseInto(String(html||""),frag);
      if(pos==="beforeend")frag._kids.forEach(k=>el.appendChild(k));else if(pos==="afterbegin")[...frag._kids].reverse().forEach(k=>el.prepend(k));
      else if(el.parentNode)frag._kids.forEach(k=>el.parentNode.appendChild(k));};
    el.insertBefore=(c)=>el.appendChild(c);el.replaceChild=c=>c;el.remove=()=>{if(el.parentNode)el.parentNode._kids=el.parentNode._kids.filter(k=>k!==el);};
    el.cloneNode=()=>mkEl(el.tagName,{...el._attrs});
    el.addEventListener=(t,fn)=>{(el._listeners[t]??=[]).push(fn);};
    el.removeEventListener=(t,fn)=>{el._listeners[t]=(el._listeners[t]||[]).filter(f=>f!==fn);};
    el.dispatchEvent=ev=>dispatch(el,ev.type||"click",ev);
    el.click=()=>dispatch(el,"click");
    el.focus=()=>{};el.blur=()=>{};el.scrollIntoView=()=>{};el.select=()=>{};el.setSelectionRange=()=>{};
    el.showModal=()=>{el.open=true;el._attrs.open="";};el.show=()=>{el.open=true;};el.close=()=>{el.open=false;delete el._attrs.open;};
    el.requestSubmit=()=>dispatch(el,"submit");el.submit=()=>dispatch(el,"submit");
    el.reset=()=>{descendants(el).forEach(k=>{if("value"in k)k.value=k._attrs?.value??"";if("checked"in k)k.checked="checked"in(k._attrs||{});});};
    el.checkValidity=()=>descendants(el).every(k=>!("required"in(k._attrs||{}))||String(k.value||"").trim());
    el.reportValidity=el.checkValidity;el.setCustomValidity=()=>{};
    el.querySelector=sel=>query(sel,el)[0]||null;el.querySelectorAll=sel=>query(sel,el);
    el.closest=sel=>{let n=el;while(n){if(matches(n,sel))return n;n=n.parentNode;}return null;};
    el.matches=sel=>matches(el,sel);el.contains=o=>o===el||descendants(el).includes(o);
    el.getBoundingClientRect=()=>({top:0,left:0,width:100,height:40,bottom:40,right:100});
    el.getContext=()=>new Proxy({},{get:()=>()=>({})});
    el.animate=()=>({finished:Promise.resolve(),cancel(){},finish(){}});
    el.play=()=>Promise.resolve();el.pause=()=>{};el.load=()=>{};el.canPlayType=()=>"";el.toDataURL=()=>"";
    el.offsetParent=null;el.offsetWidth=100;el.offsetHeight=40;el.clientWidth=100;el.clientHeight=40;
    return new Proxy(el,{get(t,prop){if(prop in t)return t[prop];if(typeof prop==="symbol")return undefined;
      const fn=function(){return mkEl("DIV");};
      return new Proxy(fn,{get:(ft,fp)=>fp===Symbol.toPrimitive?()=>"":undefined,set:()=>true});},
      set(t,prop,v){t[prop]=v;return true;}});
  }
  const textOf=el=>!el?"":String(el._text||"")+" "+(el._kids||[]).map(textOf).join(" ");
  const clean=t=>String(t||"").replace(/\s+/g," ").trim();
  function descendants(el){const out=[];const walk=n=>{(n._kids||[]).forEach(k=>{if(k.tagName){out.push(k);walk(k);}});};walk(el);return out;}
  function registerTree(el){if(el.tagName&&!els.includes(el))els.push(el);descendants(el).forEach(k=>{if(!els.includes(k))els.push(k);});}
  function parseInto(html,root){
    const stack=[root];
    const re=/<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
    let m;while((m=re.exec(html))){
      if(m[5]!=null){const t=m[5].replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&");if(t.trim())stack[stack.length-1]._kids.push({_text:t,_kids:[]});continue;}
      if(!m[2])continue;const tag=m[2].toUpperCase();
      if(m[1]){for(let i=stack.length-1;i>0;i--)if(stack[i].tagName===tag){stack.length=i;break;}continue;}
      const el=mkEl(tag,parseAttrs(m[3]||""));const parent=stack[stack.length-1];
      el.parentNode=parent;el.parentElement=parent;parent._kids.push(el);
      if(!VOID.has(tag)&&m[4]!=="/")stack.push(el);
    }
  }
  function matches(el,sel){
    if(!el?.tagName)return false;
    return String(sel).split(",").some(part=>{part=part.trim().split(/\s+|>/).pop()||"";
      if(!part||part==="*")return true;
      const id=part.match(/#([a-zA-Z0-9_-]+)/)?.[1];if(id&&el.id!==id)return false;
      const classes=[...part.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(x=>x[1]);
      if(classes.some(c=>!el._classes.has(c)))return false;
      const tag=part.match(/^[a-zA-Z][a-zA-Z0-9-]*/)?.[0];if(tag&&el.tagName!==tag.toUpperCase())return false;
      for(const am of part.matchAll(/\[([a-zA-Z-]+)(?:\s*=\s*["']?([^"'\]]+)["']?)?\]/g)){
        const v=el.getAttribute(am[1]);if(v==null)return false;if(am[2]!=null&&v!==am[2])return false;}
      if(/:checked/.test(part)&&!el.checked)return false;
      return true;});
  }
  function query(sel,root=null){
    const pool=root?descendants(root):els;
    return pool.filter(el=>matches(el,sel));
  }
  const rootEl=mkEl("HTML");parseInto(body,rootEl);els=[];registerTree(rootEl);
  const bodyEl=els.find(e=>e.tagName==="BODY")||rootEl;
  const doc={body:bodyEl,head:els.find(e=>e.tagName==="HEAD")||mkEl("HEAD"),documentElement:rootEl,title:"",readyState:"complete",
    getElementById:id=>els.find(e=>e.id===id)||null,querySelector:sel=>query(sel)[0]||null,
    querySelectorAll:sel=>query(sel),getElementsByClassName:c=>els.filter(e=>e._classes.has(c)),
    getElementsByTagName:t=>els.filter(e=>e.tagName===String(t).toUpperCase()),
    createElement:t=>mkEl(t),createTextNode:t=>({_text:String(t),_kids:[]}),
    addEventListener:(t,fn)=>docListeners.push({type:t,fn}),removeEventListener(){}};
  function dispatch(target,type,extra={}){
    const ev={type,target,currentTarget:target,preventDefault(){ev.defaultPrevented=true;},stopPropagation(){ev._stop=true;},
      stopImmediatePropagation(){ev._stop=true;},key:extra.key||"",code:extra.code||"",...extra};
    const chain=[];let n=target;while(n){chain.push(n);n=n.parentNode;}
    for(const node of chain){
      ev.currentTarget=node;
      for(const fn of [...(node._listeners?.[type]||[])]){try{fn.call(node,ev);}catch{}}
      const inline=node._attrs?.["on"+type];
      if(inline&&ctx){try{new vm.Script(`(function(event){${inline}})`).runInContext(ctx,{timeout:250}).call(node,ev);}catch{}}
      if(ev._stop)break;
    }
    if(!ev._stop){ev.currentTarget=doc;for(const l of docListeners.filter(x=>x.type===type)){try{l.fn(ev);}catch{}}
      ev.currentTarget=sandbox;for(const l of winListeners.filter(x=>x.type===type)){try{l.fn(ev);}catch{}}}
    // Native form submit via submit button.
    if(type==="click"&&target.tagName==="BUTTON"&&(target.type==="submit"||!target._attrs.type)){
      const form=target.closest?.("form");if(form&&!ev.defaultPrevented)dispatch(form,"submit");}
    return !ev.defaultPrevented;
  }
  const storeMap=new Map();
  const storage={getItem:k=>storeMap.has(k)?storeMap.get(k):null,setItem(k,v){storeMap.set(k,String(v));},
    removeItem(k){storeMap.delete(k);},clear(){storeMap.clear();}};
  let timerRuns=0;const runTimer=fn=>{if(typeof fn==="function"&&timerRuns++<80){try{fn();}catch{}}return 0;};
  const sandbox={console:{log(){},warn(){},error(){},info(){}},document:doc,
    navigator:{userAgent:"WAIS-interaction-gate",language:"en"},
    location:{href:"https://preview.local/",origin:"https://preview.local",pathname:"/",search:"",hash:"",assign(){},replace(){},reload(){}},
    localStorage:storage,sessionStorage:storage,setTimeout:runTimer,clearTimeout(){},setInterval:()=>0,clearInterval(){},
    requestAnimationFrame:runTimer,cancelAnimationFrame(){},
    fetch:()=>Promise.resolve({ok:true,json:async()=>({}),text:async()=>""}),
    alert(){},confirm:()=>true,prompt:()=>null,matchMedia:()=>({matches:false,addEventListener(){}}),
    IntersectionObserver:class{observe(){}unobserve(){}disconnect(){}},
    ResizeObserver:class{observe(){}disconnect(){}},
    MutationObserver:class{observe(){}disconnect(){}},
    URL,URLSearchParams,JSON,Math,Date,Promise,Intl,innerWidth:390,innerHeight:844,devicePixelRatio:2,
    addEventListener:(t,fn)=>winListeners.push({type:t,fn}),removeEventListener(){},scrollTo(){},getComputedStyle:()=>({})};
  sandbox.window=sandbox;sandbox.self=sandbox;sandbox.globalThis=sandbox;
  let scriptError=null;
  try{ctx=vm.createContext(sandbox,{codeGeneration:{strings:false,wasm:false}});
    for(const m of body.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)){
      const src=m[1];if(!src.trim())continue;
      new vm.Script(src.replace(/^\s*(import|export)\s.*$/gm,""),{filename:name}).runInContext(ctx,{timeout:250});}
    for(const l of docListeners.filter(x=>["DOMContentLoaded","load"].includes(x.type))){try{l.fn({preventDefault(){},target:doc});}catch{}}
    for(const l of winListeners.filter(x=>["DOMContentLoaded","load"].includes(x.type))){try{l.fn({preventDefault(){},target:sandbox});}catch{}}
  }catch(e){scriptError=cap(e?.message||e,180);}
  els=[];registerTree(rootEl);
  const label=el=>clean(`${textOf(el)} ${el.getAttribute?.("aria-label")||""} ${el.getAttribute?.("placeholder")||""} ${el.getAttribute?.("title")||""} ${el.id||""} ${el.name||""} ${el.className||""} ${el.value||""}`);
  const visible=el=>{let n=el;while(n&&n.tagName){if(n.hidden||n._classes?.has("hidden")||n._classes?.has("d-none")
      ||/display\s*:\s*none/i.test(n._attrs?.style||"")||n.style?.display==="none"
      ||n.getAttribute?.("aria-hidden")==="true")return false;
      if(n.tagName==="DIALOG"&&!n.open)return false;n=n.parentNode;}return true;};
  const snapshot=(exclude=null)=>els.filter(e=>e!==exclude).map(e=>
    `${e.tagName}#${e.id}.${e.className}|${clean(textOf(e)).slice(0,160)}|v=${e===exclude?"":e.value??""}|c=${e.checked?1:0}|o=${e.open?1:0}|h=${e.hidden?1:0}|d=${e.style?.display||""}|vis=${visible(e)?1:0}`).join("\n");
  const totalText=()=>clean(textOf(bodyEl)).match(/(?:total|grand total|subtotal|kul|majmooa)[^0-9]{0,30}(?:Rs\.?|PKR)?\s*([0-9,]+)/i)?.[1]||"";
  const block=(check,detail)=>findings.push({severity:"blocker",check:`interaction:${check}`,detail:`${name}: ${detail}${scriptError?` (script error: ${scriptError})`:""}`});
  const buttons=()=>els.filter(e=>["BUTTON","A"].includes(e.tagName)||(e.tagName==="INPUT"&&["button","submit"].includes(e.type)));
  // 1) Add-to-cart/order: click must move total/count.
  const addBtn=buttons().find(b=>/(\+\s*add|add to (cart|order)|^add$|cart me|shamil)/i.test(label(b))
    &&!/wa\.me|whatsapp/i.test(b.getAttribute?.("href")||""));
  if(addBtn||/\b(add to cart|cart|order button)\b/i.test(objective)){
    if(!addBtn)block("add-to-cart","objective needs add/cart control but none exists");
    else{const before=snapshot(),beforeTotal=totalText();dispatch(addBtn,"click");
      const changed=snapshot()!==before,totalChanged=totalText()!==beforeTotal;
      checks.push({key:"add-to-cart",pass:changed&&(totalChanged||/cart|item|order/i.test(clean(textOf(bodyEl))))});
      if(!changed)block("add-to-cart",`'${label(addBtn).slice(0,40)}' click changed nothing — order total/count stays put`);}
  }
  // 2) Book/modal: click must open dialog/modal/form.
  const modalEls=()=>els.filter(e=>e.tagName==="DIALOG"||/modal|dialog|popup|booking-form|appointment-form/i.test(`${e.id} ${e.className}`));
  const bookBtn=buttons().find(b=>/\b(book|appointment|admission|register|enroll|apply now)\b/i.test(label(b))
    &&!/wa\.me|whatsapp/i.test(b.getAttribute?.("href")||""));
  if(/\b(modal|dialog|popup)\b/i.test(objective)||(bookBtn&&modalEls().length)){
    if(!modalEls().length)block("modal","objective needs a modal/dialog but none exists in the page");
    else if(!bookBtn)block("modal","modal exists but no book/open control to open it");
    else{const beforeOpen=modalEls().filter(visible).length,before=snapshot();
      dispatch(bookBtn,"click");
      const opened=beforeOpen>0||(modalEls().some(e=>e.open||visible(e))&&modalEls().filter(visible).length>beforeOpen);
      checks.push({key:"modal-open",pass:opened||snapshot()!==before});
      if(!opened&&snapshot()===before)block("modal",`'${label(bookBtn).slice(0,40)}' click did not open the modal/dialog`);}
  }
  // 3) Search/filter: typing must filter the list.
  const searchInput=els.find(e=>e.tagName==="INPUT"&&(e.type==="search"||/search|filter|talash|dhoond/i.test(label(e))));
  if(searchInput||/\b(search|filter)\b/i.test(objective)){
    if(!searchInput)block("search","objective needs search/filter but no search input exists");
    else{const items=els.filter(e=>["LI","TR","ARTICLE"].includes(e.tagName)||/item|card|row|product/i.test(e.className||""));
      const words=clean(items.map(textOf).join(" ")).split(/\s+/).filter(w=>w.length>=3&&!/^(rs|pkr|total|items?)$/i.test(w));
      const q=(words.find(w=>/chini|sugar|atta|chai/i.test(w))||words[0]||"test").replace(/[^a-zA-Z0-9]/g,"");
      const before=snapshot(searchInput),beforeVisible=items.filter(visible).length;
      searchInput.value=q;dispatch(searchInput,"input");dispatch(searchInput,"keyup",{key:q.slice(-1)});dispatch(searchInput,"change");
      const afterVisible=els.filter(e=>["LI","TR","ARTICLE"].includes(e.tagName)||/item|card|row|product/i.test(e.className||"")).filter(visible).length;
      const changed=snapshot(searchInput)!==before;
      checks.push({key:"search-filter",pass:changed});
      if(!changed)block("search",`typing '${q}' in search changed nothing (${beforeVisible} items still visible, no filter)`);}
  }
  // 4) Calculator: options populated + changing inputs moves the total.
  if(/\b(calculator|calculate|live total|price calculator)\b/i.test(objective)){
    const selects=els.filter(e=>e.tagName==="SELECT");
    const emptySelect=selects.find(s=>s.options.filter(o=>clean(textOf(o))&&!/select|choose|chunein/i.test(clean(textOf(o)))).length<1);
    const optionGroups=els.filter(e=>/cloth|suit|options?|choices?/i.test(`${e.id} ${e.className}`)
      &&!/total|summary/i.test(`${e.id} ${e.className}`));
    const emptyGroup=optionGroups.find(g=>descendants(g).filter(k=>["BUTTON","INPUT","SELECT","LABEL","OPTION"].includes(k.tagName)).length===0
      &&clean(textOf(g)).length<25);
    if(emptySelect)block("calculator-options",`select '${label(emptySelect).slice(0,40)}' has no real options to choose`);
    if(emptyGroup)block("calculator-options",`option group '${emptyGroup.id||emptyGroup.className}' renders empty — nothing to select`);
    const controls=els.filter(e=>["SELECT","INPUT"].includes(e.tagName)&&e.type!=="search"&&!/search/i.test(label(e)));
    if(!controls.length)block("calculator","objective needs a calculator but no inputs/selects exist");
    else{const before=snapshot(),beforeTotal=totalText();
      for(const c of controls.slice(0,12)){
        if(c.tagName==="SELECT"){const opts=c.options;const idx=opts.findIndex((o,i)=>i>0&&clean(textOf(o)));
          if(idx>0){c.selectedIndex=idx;c.value=opts[idx].getAttribute("value")??clean(textOf(opts[idx]));}}
        else if(c.type==="radio"||c.type==="checkbox"){c.checked=true;}
        else if(["number","range"].includes(c.type)){c.value=String(Math.max(2,Number(c.value)||0)+1);}
        else if(c.type==="text"&&/quantity|qty|tadad|amount/i.test(label(c))){c.value="2";}
        else continue;
        dispatch(c,"input");dispatch(c,"change");if(c.type==="radio"||c.type==="checkbox")dispatch(c,"click");
      }
      const changed=snapshot()!==before,totalChanged=totalText()!==beforeTotal&&totalText()!=="0";
      checks.push({key:"calculator-total",pass:changed&&totalChanged});
      if(!totalChanged)block("calculator-total",`changing calculator inputs did not move the live total (stays '${totalText()||"blank"}')`);}
  }
  // 5) Form submit: filled form must validate/succeed visibly.
  const forms=els.filter(e=>e.tagName==="FORM");
  if(forms.length&&/\b(booking|appointment|admission|contact|order|inventory|crud|add item)\b/i.test(objective)){
    const form=forms.find(f=>visible(f))||forms[0];
    for(const f of descendants(form).filter(k=>["INPUT","SELECT","TEXTAREA"].includes(k.tagName))){
      const l=label(f);
      if(f.tagName==="SELECT"){const idx=f.options.findIndex((o,i)=>i>0&&clean(textOf(o)));if(idx>0){f.selectedIndex=idx;f.value=f.options[idx].getAttribute("value")??clean(textOf(f.options[idx]));}}
      else if(f.type==="checkbox"||f.type==="radio")f.checked=true;
      else if(f.type==="email")f.value="test@example.com";
      else if(f.type==="tel"||/phone|mobile|whatsapp/i.test(l))f.value="03001234567";
      else if(f.type==="date")f.value="2027-01-15";
      else if(f.type==="number")f.value="2";
      else if(!["submit","button","hidden"].includes(f.type))f.value="Test";
      dispatch(f,"input");dispatch(f,"change");
    }
    const before=snapshot();
    const submitBtn=descendants(form).find(k=>k.tagName==="BUTTON"||(k.tagName==="INPUT"&&k.type==="submit"));
    if(submitBtn)dispatch(submitBtn,"click");else dispatch(form,"submit");
    const changed=snapshot()!==before;
    checks.push({key:"form-submit",pass:changed});
    if(!changed)block("form-submit","submitting the filled form produced no success/validation/state change");
  }
  return{ok:!findings.some(f=>f.severity==="blocker"),browserRun:false,interactionSimulated:true,
    note:"click/type/submit simulation on a real element tree; not a real browser (no layout/network)",
    checks,findings};
}

export function fullQaGate(artifacts=[], objective="") {
  const exec=executableChecks(artifacts), prev=previewAssert(artifacts), run=executionGate(artifacts), layout=layoutGate(artifacts), rendered=renderedDomGate(artifacts, objective), interaction=interactionGate(artifacts, objective);
  // Shrink guard: same-name later body <50% of largest = overwrite/report
  // masquerading as deliverable; build objective needs a real page.
  const byName={}; for(const a of artifacts){ if(a?.content)(byName[a.name]=byName[a.name]||[]).push(a); }
  for(const [name,list] of Object.entries(byName)){ const sizes=list.map(a=>String(a.content).length); const max=Math.max(...sizes);
    if(list.length>1 && Math.min(...sizes)<max*0.5) exec.findings.push({severity:"warning",check:"artifact-shrink",detail:`${name}: ${Math.min(...sizes)}B version vs ${max}B — smaller report must not replace deliverable`}); }
  if(/\b(landing page|website|web ?app)\b/i.test(objective)){
    const html=artifacts.filter(a=>a?.content&&/\.html?$/i.test(a.name||""));
    const score=(a)=>(["code","design"].includes(a.owner)?3:a.gate||["qa","security"].includes(a.owner)?0:1);
    const primary=html.sort((a,b)=>score(b)-score(a)||(b.step||0)-(a.step||0)||String(b.content).length-String(a.content).length)[0];
    if(!primary) exec.findings.push({severity:"blocker",check:"primary-deliverable",detail:"build objective produced no HTML deliverable"});
    else if(String(primary.content).length<1000) exec.findings.push({severity:"blocker",check:"primary-deliverable",detail:`primary HTML only ${String(primary.content).length}B — report/stub, not a landing page`});
    else if(/\b(test report|qa report|verification report)\b/i.test(String(primary.content).slice(0,3000)) && !/<section|<nav|<header/i.test(primary.content))
      exec.findings.push({severity:"blocker",check:"primary-deliverable",detail:"primary HTML is a test report, not the requested page"});
  }
  // Objective blank-content: renderedDomGate above (rendered text, not raw markup/data arrays).
  exec.ok=!exec.findings.some(f=>f.severity==="blocker");
  return { ok:exec.ok&&prev.ok&&run.ok&&layout.ok&&rendered.ok&&interaction.ok, executable:exec, previewAssert:prev, execution:run, layout, renderedDom:rendered, interaction,
    findings:[...exec.findings,...prev.findings,...run.findings,...layout.findings,...rendered.findings,...interaction.findings] };
}
// Preview-per-run: one record per checkpoint artifact version, hash-bound,
// path only when a registry artifact id exists (never a fake URL).
export function previewPerRun(orch, registryArtifacts=[]) {
  const byHash=new Map(registryArtifacts.filter(a=>a.content||a.sha256).map(a=>[a.sha256||hashOf(a.content),a]));
  const out=[];
  for (const cp of orch?.checkpoints||[]) for (const h of cp.artifactHashes||[]) {
    const reg=[...byHash.values()].find(a=>(a.sha256||"").startsWith(h.hash)||hashOf(a.content||"")===h.hash);
    out.push({ afterStep:cp.afterStep, at:cp.at, name:h.name, hash:h.hash,
      previewPath:reg?`/preview/${reg.id}`:null,
      note:reg?"shareable preview of this run version":"inline result preview only — no saved artifact, no public URL claimed" });
  }
  return out;
}
// Expanded golden evals: plan-shape expectations, deterministic scoring.
export const GOLDEN_EVALS_V2=Object.freeze([
  ["landing-page","Build a landing page website for a shop",["code","qa"],"index.html"],
  ["research-compare","Research and compare budget phones with sources",["research"],null],
  ["auth-app","Build a dashboard app with login auth",["code","qa","security"],null],
  ["clinic-crud","Build a clinic appointments dashboard app",["code","qa"],null],
  ["ecommerce","Build an ecommerce store with payment checkout",["code","qa","security"],null],
  ["portfolio","Design a portfolio website with gallery",["design","code","qa"],null],
  ["api-backend","Build a REST API backend with database",["architect","code","qa"],null],
  ["saas-billing","Build a SaaS dashboard with billing subscriptions",["architect","code","qa","security"],null],
  ["video-script","Write a video script and storyboard",["video"],null],
  ["study-plan","Make a study plan for exams",["study"],null],
  ["security-audit","Audit this app security and secrets",["security","qa"],null],
  ["deploy-site","Deploy the website to production",["deploy","qa"],null],
  ["mobile-ui","Design a mobile-first app UI",["design","qa"],null],
  ["data-report","Research market data and report findings",["research"],null],
  ["chat-app","Build a chat app with user login",["code","qa","security"],null],
  ["booking","Build a booking system for a salon",["code","qa"],null],
  ["invoice","Build an invoice generator app",["code","qa"],null],
  ["blog","Build a blog website with posts",["code","qa"],null],
  ["quiz","Build a quiz app for students",["code","qa"],null],
  ["inventory","Build inventory management dashboard",["code","qa"],null],
].map(([id,objective,must,artifact])=>({id,objective,must,artifact})));
export function scoreGoldenV2(orch,evidence) {
  const owners=new Set((orch?.steps||[]).map(s=>s.owner));
  const qa=fullQaGate((evidence?.artifacts||[]).filter(a=>a?.content));
  const checks=[
    {key:"all-steps-done",pass:(orch?.steps||[]).length>0&&(orch.steps).every(s=>s.status==="done")},
    {key:"qa-cross-check",pass:owners.has("qa")||orch?.effort?.tier==="trivial"},
    {key:"executable-qa",pass:qa.executable.ok},
    {key:"preview-assert",pass:qa.previewAssert.ok},
    {key:"trace-recorded",pass:(orch?.spans||[]).length>0},
    {key:"checkpoint-recorded",pass:(orch?.checkpoints||[]).length>0},
    {key:"preview-per-run",pass:(orch?.checkpoints||[]).length>0},
    {key:"within-budget",pass:(orch?.modelCalls||0)<=(orch?.budget?.maxModelCalls||25)},
    {key:"no-silent-failure",pass:!(orch?.steps||[]).some(s=>s.status==="failed"&&!s.error)},
  ];
  return { score:Math.round(100*checks.filter(c=>c.pass).length/checks.length), checks,
    evalSet:GOLDEN_EVALS_V2.length };
}
export const approvalView=(orch)=>(orch?.steps||[])
  .filter(s=>s.requiresApproval&&!s.approved&&s.status!=="done")
  .map(s=>({step:s.n,owner:s.owner,title:cap(s.title,160),detail:cap(s.detail,400),
    why:"deploy/publish/delete/payment/production step — owner approval required before it runs"}));
