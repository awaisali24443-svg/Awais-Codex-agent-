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

export function fullQaGate(artifacts=[], objective="") {
  const exec=executableChecks(artifacts), prev=previewAssert(artifacts), run=executionGate(artifacts), layout=layoutGate(artifacts);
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
  // Objective-aware blank-content gate (live Task 1 preview menu blank):
  // hero text passed body-content while the JS-rendered menu container
  // was empty. If the objective asks for a menu/prices, the primary page
  // (static text + script data) must actually carry menu items + prices;
  // an empty menu/list container with no item data anywhere blocks.
  if (/\b(menu|prices?|rates?)\b/i.test(objective)) {
    const score=(a)=>(["code","design"].includes(a.owner)?3:a.gate||["qa","security"].includes(a.owner)?0:1);
    const html = artifacts.filter(a=>a?.content&&/\.html?$/i.test(a.name||""))
      .sort((a,b)=>score(b)-score(a)||(b.step||0)-(a.step||0)||String(b.content).length-String(a.content).length)[0];
    if (html) {
      const body = String(html.content);
      const priceHits = (body.match(/(?:Rs\.?|PKR|\/)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi) || []).length;
      const emptyMenu = /<(?:div|ul|section)[^>]*(?:id|class)=["'][^"']*(?:menu|items|list)[^"']*["'][^>]*>\s*<\/(?:div|ul|section)>/i.test(body);
      if (!/menu/i.test(body) || priceHits < 3)
        exec.findings.push({severity:"blocker",check:"objective-content",
          detail:`${html.name}: objective asks for menu/prices but page carries ${priceHits} price(s)${/menu/i.test(body)?"":" and no menu"} — blank menu section`});
      else if (emptyMenu && priceHits < 3)
        exec.findings.push({severity:"blocker",check:"objective-content",
          detail:`${html.name}: menu container is empty in markup and no item/price data renders it — blank menu`});
    }
  }
  exec.ok=!exec.findings.some(f=>f.severity==="blocker");
  return { ok:exec.ok&&prev.ok&&run.ok&&layout.ok, executable:exec, previewAssert:prev, execution:run, layout,
    findings:[...exec.findings,...prev.findings,...run.findings,...layout.findings] };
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
