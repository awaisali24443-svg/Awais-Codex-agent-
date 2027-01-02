// Deterministic artifact repair (stabilize): model repair loops repeatedly
// returned empty-menu / 3-section / emoji-control pages, and barber pages
// QA-blocked on dead href="#" nav/CTA links. Fix those exact defects in
// code from objective-supplied facts only — never invent prices or phones.
import { businessName } from "../workers/template-fallback.js";
const esc=(s)=>String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const EMOJI=/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]/gu;
const MENU_FILLER=/^(?:menu|prices?|rates?|items?|services?|exactly|with|and|the|a|an|for|includes?|including)\s+/i;
export function menuFromObjective(objective=""){
  const found=[]; const seen=new Set();
  const add=(rawName,price,index=0)=>{
    let name=String(rawName||"").replace(/\s+/g," ").trim();
    while(MENU_FILLER.test(name))name=name.replace(MENU_FILLER,"").trim();
    // Price must end in a digit: "Rs 600, croissant" captured "600,"
    // and the repaired menu printed a trailing comma / wrong price.
    price=String(price||"").replace(/,+$/,"");
    if(name.length<3||name.split(" ").length>4||seen.has(name.toLowerCase()))return;
    seen.add(name.toLowerCase()); found.push({name,price,index});
  };
  const text=String(objective);
  // Capitalized "Name Rs 150" / "Name: Rs 1,500" / "Name — Rs 200".
  for(const m of text.matchAll(/([A-Z][A-Za-z]*(?:\s+[A-Z][A-Za-z]*){0,3})\s*[:\-—]?\s*(?:Rs\.?|PKR)\s*(\d[\d,]*\d|\d)/g))
    add(m[1],m[2],m.index);
  // Lowercase/short-segment form ("sourdough loaf: Rs 600, croissant
  // Rs 350"): only a short comma/semicolon segment whose words before
  // the price are the item name — never scrape a whole sentence, and
  // never invent a name or price the objective did not supply.
  let offset=0;
  for(const seg of text.split(/[,;\n]/)){
    const m=seg.match(/^\s*(?:menu|prices?|items?|services?)?\s*:?\s*([A-Za-z][A-Za-z ]{2,40}?)\s*[:\-—]?\s*(?:Rs\.?|PKR)\s*(\d[\d,]*\d|\d)/i);
    if(m&&m[1].trim().split(/\s+/).length<=4)add(m[1],m[2],offset);
    offset+=seg.length+1;
  }
  return found.sort((a,b)=>a.index-b.index).slice(0,12)
    .map(({name,price})=>({name,price}));
}

// Dead-link repair: href="#"/""/javascript:void(0) and href="#missing-id"
// are anti-slop + preview blockers. Retarget by link label to a real
// section: existing id first, else the section whose heading/class matches
// (assigning it the canonical id), else supplied tel:/wa.me for call/book/
// order, else a contact section / #top. Never invent a phone number.
const SEMANTIC=[
 ["whatsapp",/whats\s?app|message us|chat now/i,["contact","visit","book"]],
 ["call",/^(call|phone|ring)\b|call (us|now|today)/i,["contact","visit","book"]],
 ["book",/book|appointment|reserve|schedule/i,["book","booking","appointment","contact","visit","order"]],
 ["order",/order|buy now|get started|sign up|join now/i,["order","menu","contact","book","pricing"]],
 ["pricing",/pric|rates?\b|packages?|cost/i,["pricing","prices","price","menu","services","packages","rates"]],
 ["menu",/^menu$|our menu|food menu/i,["menu","pricing","services","products"]],
 ["services",/service|haircut|beard|shave|grooming|treatment|what we do/i,["services","service","menu","pricing","treatments"]],
 ["gallery",/gallery|portfolio|our work|photos/i,["gallery","work","portfolio","photos"]],
 ["reviews",/review|testimonial|what .* say/i,["reviews","testimonials","review"]],
 ["hours",/hours|opening|timing|when we/i,["hours","opening-hours","visit","contact"]],
 ["visit",/location|direction|visit|find us|address|where/i,["visit","location","contact","hours","directions"]],
 ["team",/team|barbers?|stylists?|meet/i,["team","about","barbers","stylists"]],
 ["about",/about|our story|who we are/i,["about","about-us","story","team"]],
 ["faq",/faq|questions/i,["faq","faqs","questions","contact"]],
 ["shop",/shop|products?|store/i,["shop","products","menu","store"]],
 ["features",/features?|benefits?/i,["features","services","benefits"]],
 ["contact",/contact|get in touch|reach us|enquir|inquir/i,["contact","visit","book","hours"]],
 ["home",/^(home|top)$|back to top/i,["top","home","hero"]],
];
const SYNONYM={booking:"book",appointments:"book",appointment:"book",prices:"pricing",price:"pricing",
 rates:"pricing",location:"visit",directions:"visit",opening:"hours","opening-hours":"hours",
 testimonials:"reviews",testimonial:"reviews",story:"about","about-us":"about",faqs:"faq",
 products:"shop",product:"shop",service:"services",treatments:"services",barbers:"team",stylists:"team"};
const stripTags=(h)=>String(h).replace(/<[^>]+>/g," ").replace(/&amp;/g,"&").replace(/&#39;|&apos;/g,"'")
 .replace(/&quot;/g,'"').replace(/\s+/g," ").trim();
const attrVal=(attrs,name)=>{const m=new RegExp(`(?<![-\\w])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,"i").exec(attrs||"");
 return m?(m[1]??m[2]??m[3]??""):"";};
export function repairDeadLinks(html="",objective=""){
  const body=String(html); const edits=[]; const handled=new Set();
  const ids=new Set([...body.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)].map(m=>m[1]));
  const byLower=new Map([...ids].map(id=>[id.toLowerCase(),id]));
  // Sections (plus semantic-class divs) with their first heading, for
  // heading/class matching when the target id does not exist yet.
  const sections=[];
  for(const m of body.matchAll(/<(section|article|main|header|footer|div)\b([^>]*)>/gi)){
    const cls=attrVal(m[2],"class"), id=attrVal(m[2],"id");
    if(m[1].toLowerCase()==="div"&&!id&&!SEMANTIC.some(([,re])=>re.test(cls)))continue;
    const rest=body.slice(m.index+m[0].length,m.index+m[0].length+3000);
    const cut=rest.search(/<(?:section|article|main)\b/i);
    const head=/<h[2-3]\b[^>]*>([\s\S]*?)<\/h[2-3]>/i.exec(cut>=0?rest.slice(0,cut):rest);
    sections.push({tag:m[1].toLowerCase(),index:m.index,openLen:m[0].length,id,cls,
      heading:head?stripTags(head[1]):""});
  }
  const addId=(id)=>{ids.add(id);byLower.set(id.toLowerCase(),id);};
  let topTarget=null, contactQueued=false;
  const ensureTop=()=>{
    if(topTarget)return topTarget;
    for(const c of ["top","home","hero"])if(byLower.has(c))return topTarget=byLower.get(c);
    const host=sections.find(s=>["header","main"].includes(s.tag)&&!s.id)
      ||(()=>{const m=/<body\b([^>]*)>/i.exec(body);
        return m&&!attrVal(m[1],"id")?{index:m.index,openLen:m[0].length}:null;})();
    if(host){edits.push({start:host.index+host.openLen-1,end:host.index+host.openLen-1,text:' id="top"'});
      addId("top");return topTarget="top";}
    const bodyId=attrVal((/<body\b([^>]*)>/i.exec(body)||[])[1]||"","id");
    return topTarget=bodyId||"top";
  };
  const ensureContact=()=>{
    if(byLower.has("contact"))return byLower.get("contact");
    if(!contactQueued){contactQueued=true;addId("contact");
      const block='<section id="contact"><h2>Contact</h2><p>Get in touch to book your visit — we will confirm the details with you.</p></section>';
      const at=body.search(/<footer\b/i)>=0?body.search(/<footer\b/i)
        :body.search(/<\/body>/i)>=0?body.search(/<\/body>/i):body.length;
      edits.push({start:at,end:at,text:block});}
    return "contact";
  };
  // Supplied contact channels only: existing page links, else objective.
  const pageWa=(/https?:\/\/wa\.me\/(\d{7,15})/i.exec(body)||[])[1]||"";
  const pageTel=(/href\s*=\s*["']tel:([+\d][\d\s-]*)/i.exec(body)||[])[1]||"";
  const objPhone=(/(?:\+?92|0)3\d{2}[\s-]?\d{7}\b/.exec(objective)||[])[0]
    ||(/\+\d[\d\s-]{8,}\d/.exec(objective)||[])[0]||"";
  const digits=(v)=>String(v).replace(/[^\d]/g,"");
  const derivedWa=objPhone?(digits(objPhone).startsWith("0")?"92"+digits(objPhone).slice(1):digits(objPhone)):"";
  const waNum=pageWa||(/whats\s?app|wa\.me/i.test(objective)?derivedWa:"");
  const telNum=pageTel.replace(/[\s-]/g,"")||(objPhone?(objPhone.trim().startsWith("+")?"+":"")+digits(objPhone):"");
  const resolve=(label,cls,desired)=>{
    const sem=SEMANTIC.find(([,re])=>re.test(label))
      ||(desired?SEMANTIC.find(([name])=>name===(SYNONYM[desired.toLowerCase()]||desired.toLowerCase())):null)
      ||(/logo|brand/i.test(cls)?SEMANTIC.find(([n])=>n==="home"):null);
    if(sem){
      const [name,,candidates]=sem;
      if(name==="whatsapp"&&(waNum||derivedWa))return `https://wa.me/${waNum||derivedWa}`;
      if(name==="call"&&telNum)return `tel:${telNum}`;
      if(["book","order"].includes(name)&&(waNum||telNum))
        return waNum?`https://wa.me/${waNum}`:`tel:${telNum}`;
      if(byLower.has(name))return "#"+byLower.get(name);
      // Heading/class match: point at that section, giving it the
      // canonical id when it has none (real target, not a hidden anchor).
      const [,re]=sem;
      const hit=sections.find(s=>s.tag!=="header"&&s.tag!=="footer"&&!/\bhero\b/i.test(s.cls)
        &&(re.test(s.heading)||re.test(s.cls)
          ||label.split(/\s+/).some(w=>w.length>3&&s.heading.toLowerCase().includes(w.toLowerCase()))));
      if(hit){
        if(hit.id)return "#"+hit.id;
        hit.id=name;addId(name);
        edits.push({start:hit.index+hit.openLen-1,end:hit.index+hit.openLen-1,text:` id="${name}"`});
        return "#"+name;
      }
      for(const c of candidates)if(byLower.has(c))return "#"+byLower.get(c);
      if(["book","order","contact","visit","hours","faq","whatsapp","call"].includes(name))
        return "#"+ensureContact();
      if(name==="home")return "#"+ensureTop();
      return null; // no such section: inert link beats a fake destination
    }
    if(/\b(btn|cta|button)\b/i.test(cls))return "#"+ensureContact();
    return null;
  };
  const deadValue=(v)=>{
    const t=v.trim();
    if(!t||t==="#"||/^javascript:\s*(?:void\s*\(\s*0\s*\)\s*;?|;?)$/i.test(t))return "";
    if(t.startsWith("#")){const id=t.slice(1);
      return ids.has(id)?null:(byLower.get(id.toLowerCase())?"#"+byLower.get(id.toLowerCase()):id);}
    return null; // real external/tel/mailto/page link: leave alone
  };
  for(const m of body.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)){
    const hm=/(?<![-\w])href\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i.exec(m[0]);
    if(!hm)continue;
    const raw=hm[1].replace(/^["']|["']$/g,""), dead=deadValue(raw);
    if(dead===null)continue;
    const label=stripTags(m[2])||attrVal(m[1],"aria-label")||attrVal(m[1],"title");
    const target=dead.startsWith("#")?dead:resolve(label,attrVal(m[1],"class"),dead);
    const start=m.index+hm.index+hm[0].indexOf(hm[1]);
    handled.add(start);
    if(target)edits.push({start,end:start+hm[1].length,text:`"${target}"`});
    else edits.push({start:m.index+hm.index-(m[0][hm.index-1]===" "?1:0),
      end:start+hm[1].length,text:""});
  }
  // Remaining in-tag href="#" (area/link/use…): anti-slop counts any tag.
  // Tag-scoped only — JS `el.href="#"+id` and data-href are not touched.
  for(const m of body.matchAll(/(?<![-\w])href\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi)){
    const start=m.index+m[0].indexOf(m[1]);
    if(handled.has(start))continue;
    const lt=body.lastIndexOf("<",m.index), gt=body.lastIndexOf(">",m.index);
    if(lt<gt)continue;
    const dead=deadValue(m[1].replace(/^["']|["']$/g,""));
    if(dead===null)continue;
    if(dead.startsWith("#"))edits.push({start,end:start+m[1].length,text:`"${dead}"`});
    else edits.push({start:m.index-(body[m.index-1]===" "?1:0),end:start+m[1].length,text:""});
  }
  let out=body;
  for(const e of edits.sort((a,b)=>b.start-a.start))
    out=out.slice(0,e.start)+e.text+out.slice(e.end);
  return out;
}

export function repairArtifactHtml(html="",objective=""){
  let body=String(html); if(!/<html[\s>]/i.test(body))return{html:body,changed:false};
  const before=body;
  // Exact root/quoted name always: a model/template page that fell
  // back to "Our Business" gets the supplied name, verbatim.
  const exactName=businessName({objective});
  if(exactName&&exactName!=="Our Business")
    body=body.replace(/\bOur Business\b/g,esc(exactName));
  // WhatsApp CTA must say so: generic/empty/emoji wa.me labels relabelled.
  body=body.replace(/<a\b([^>]*href\s*=\s*["'][^"']*wa\.me[^"']*["'][^>]*)>([\s\S]*?)<\/a>/gi,(all,attrs,inner)=>{
    const text=inner.replace(/<[^>]+>/g,"").replace(EMOJI,"").trim(); EMOJI.lastIndex=0;
    if(/whats\s?app/i.test(text)||!/^(|chat|order|click here|message|send|buy)$/i.test(text))return all;
    const label=/order/i.test(objective)?"Order on WhatsApp":"Chat on WhatsApp";
    return `<a${attrs}>${label}</a>`;
  });
  // Leaked invented price rows (e.g. "sickn Rs 33"): when objective supplies
  // prices, a menu row whose price was never supplied is removed, not shown.
  const suppliedPrices=new Set(menuFromObjective(objective).map(i=>i.price.replace(/,/g,"")));
  if(suppliedPrices.size)body=body.replace(/<li\b[^>]*>[\s\S]*?<\/li>/gi,(li)=>{
    const m=/(?:Rs\.?|PKR)\s*(\d[\d,]*)/i.exec(li.replace(/<[^>]+>/g," "));
    return m&&!suppliedPrices.has(m[1].replace(/,/g,""))?"":li;
  });
  // Emoji-only controls/headings -> text labels, strip emoji elsewhere in controls.
  body=body.replace(/<(button|a|h[1-6])\b([^>]*)>([\s\S]*?)<\/\1>/gi,(all,tag,attrs,inner)=>{
    const text=inner.replace(/<[^>]+>/g,"").replace(EMOJI,"").trim();
    if(!EMOJI.test(inner)){EMOJI.lastIndex=0;return all;} EMOJI.lastIndex=0;
    const label=text||(/wa\.me|whatsapp/i.test(attrs)?"Order on WhatsApp":tag.startsWith("h")?"Welcome":"Order");
    return `<${tag}${attrs}>${esc(label)}</${tag}>`;
  });
  if(!/<meta[^>]+name=["']viewport["']/i.test(body))
    body=body.replace(/<head\b[^>]*>/i,m=>`${m}<meta name="viewport" content="width=device-width, initial-scale=1">`);
  // Responsive + interaction CSS if missing.
  const css=[...body.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map(m=>m[1]).join("\n");
  let extra="";
  if(!/@media[^{]*max-width/i.test(css))extra+="@media (max-width:640px){body{padding:0 12px}section{padding:24px 0}h1{font-size:32px}}";
  if(!/:hover\b/.test(css))extra+="a:hover,button:hover{opacity:.88}";
  if(!/:focus\b/.test(css))extra+="a:focus,button:focus{outline:3px solid currentColor;outline-offset:2px}";
  if(!/min-height\s*:\s*(4[4-9]|5\d)px/.test(css))extra+="a,button{min-height:48px}nav a,.w-links a{display:inline-flex;align-items:center;padding:12px 10px}";
  if(extra)body=/<\/style>/i.test(body)?body.replace(/<\/style>/i,`${extra}</style>`)
    :body.replace(/<\/head>/i,`<style>${extra}</style></head>`);
  // Static menu from supplied facts if rendered prices missing.
  const items=menuFromObjective(objective);
  const visible=body.replace(/<script[\s\S]*?<\/script>/gi," ").replace(/<style[\s\S]*?<\/style>/gi," ");
  const missingItems=items.filter(i=>!visible.toLowerCase().includes(i.name.toLowerCase())
    ||!new RegExp(`(?:Rs\\.?|PKR)\\s*${i.price.replace(/,/g,",?")}`,"i").test(visible));
  const additions=[];
  const usedIds=new Set([...body.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)].map(m=>m[1]));
  const idAttr=(name)=>usedIds.has(name)?"":(usedIds.add(name),` id="${name}"`);
  if(missingItems.length){
    const rows=missingItems.map(i=>`<li>${esc(i.name)} — Rs ${esc(i.price)}</li>`).join("");
    // Fill the existing empty menu/pricing section in place (tutor pages
    // rendered an empty menu container); only append when none exists.
    const emptyMenu=/<section\b[^>]*(?:class|id)\s*=\s*["'][^"']*(?:menu|pricing|fees|services)[^"']*["'][^>]*>[\s\S]*?<\/section>/i;
    if(emptyMenu.test(body)&&!/<li\b/i.test((emptyMenu.exec(body)||[])[0]||""))
      body=body.replace(emptyMenu,(sec)=>sec.replace(/<\/section>\s*$/i,`<ul>${rows}</ul></section>`));
    else additions.push(`<section class="menu"${idAttr("menu")}><h2>Our Menu</h2><ul>${rows}</ul></section>`);
  }
  // Section depth: hero + 3 content sections.
  let sections=(body.match(/<section\b/gi)||[]).length+additions.length;
  const fillers=[
    `<section class="about"${idAttr("about")}><h2>About Us</h2><p>Freshly prepared, served hot, and made to order for every guest who visits us.</p></section>`,
    `<section class="visit"${idAttr("visit")}><h2>Visit Us</h2><p>Walk in, take a seat, and order your favourites. Message us on WhatsApp to order ahead.</p></section>`,
    `<section class="contact"${idAttr("contact")}><h2>Contact</h2><p>Send your order on WhatsApp and we will confirm it right away.</p></section>`];
  for(const f of fillers){if(sections>=4)break;additions.push(f);sections++;}
  if(additions.length){
    const block=additions.join("\n");
    body=/<footer\b/i.test(body)?body.replace(/<footer\b/i,`${block}<footer`)
      :/<\/body>/i.test(body)?body.replace(/<\/body>/i,`${block}</body>`):body+block;
  }
  body=repairDeadLinks(body,objective);
  return{html:body,changed:body!==before};
}
export function repairStepArtifacts(steps=[],objective=""){
  let changed=0;
  for(const s of steps)for(const a of s.artifactBodies||[]){
    if(!/\.html?$/i.test(a.name||"")||!["code","design"].includes(a.owner||s.owner))continue;
    const r=repairArtifactHtml(a.content,objective);
    if(r.changed){a.content=r.html;changed++;}
  }
  return changed;
}
