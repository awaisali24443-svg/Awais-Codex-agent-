// Split mechanically from better.js (modularization M6, zero behavior change).
// Rendered DOM content gate.

import vm from "node:vm";
import { cap } from "./shared.js";

// ---- Rendered DOM content gate (Phase0 Task1: 5/5 done, menu/hours empty
// in preview). Static price-counting passed because prices sat in a JS data
// array that never rendered (id mismatch / render bug). This gate builds a
// REAL element registry from the markup (getElementById/querySelector return
// null/[] for absent nodes, unlike the permissive execution stub), runs the
// inline scripts + DOMContentLoaded + timers, then inspects the RENDERED
// text of objective sections. Empty dynamic section = blocker -> repair.
const SECTION_RULES=[
  {key:"menu",obj:/\b(menu|prices?|rates?)\b/i,sel:/menu|items|price[-_ ]?list|pricing|rates/i,
   // Supplied-facts: require min(3, prices supplied in brief); demanding
   // 3 when brief gave 2 forced inventing a price (Phase0 template page).
   ok:(t,el,objective="")=>{const supplied=(String(objective).match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi)||[]).length;
     const rendered=(t.match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi)||[]).length;
     return t.trim().length>=20 && rendered>=Math.min(3,supplied);},
   need:"rendered menu items with the Rs prices supplied in the brief (up to 3)"},
  {key:"hours",obj:/\b(hours|timings?|opening)\b/i,sel:/hours|timing|opening|schedule/i,
   ok:(t,el,objective="")=>/\d{1,2}(:\d{2})?\s*(am|pm|baje)/i.test(t)||/\b(open|close[sd]?|subah|sham|raat)\b[^<]{0,40}\d/i.test(t)
     || (!/\d{1,2}(:\d{2})?\s*(am|pm|baje)/i.test(objective) && t.trim().length>=20), // no times supplied: populated honest line passes, never invent hours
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
      if(wanted&&!rule.ok(best.text,best.el,objective))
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
