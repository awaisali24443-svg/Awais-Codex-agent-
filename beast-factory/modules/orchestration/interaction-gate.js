// Split mechanically from better.js (modularization M6, zero behavior change).
// Interaction QA gate (single function, kept whole).

import vm from "node:vm";
import { cap } from "./shared.js";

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
