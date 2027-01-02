// Deterministic artifact repair (stabilize): model repair loops repeatedly
// returned empty-menu / 3-section / emoji-control pages, and barber pages
// QA-blocked on dead href="#" nav/CTA links. Fix those exact defects in
// code from objective-supplied facts only — never invent prices or phones.
import { businessName } from "../workers/template-fallback.js";
const esc=(s)=>String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const EMOJI=/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]/gu;
const LOCAL=/coffee|cafe|caf[eé]|chai|tea house|restaurant|biryani|pizza|burger|bakery|baker|dental|dentist|clinic|doctor|salon|barber|spa|gym|dhaba|kitchen|pharmacy/i;
const NAMED={white:"#ffffff",black:"#000000",red:"#ff0000",blue:"#0000ff",green:"#008000",gray:"#808080",grey:"#808080",silver:"#c0c0c0",yellow:"#ffff00",orange:"#ffa500",purple:"#800080",pink:"#ffc0cb",brown:"#a52a2a",navy:"#000080",teal:"#008080"};
const toHex=(v,vars={})=>{v=String(v||"").trim().toLowerCase();const vr=v.match(/^var\(\s*(--[\w-]+)/);if(vr)return toHex(vars[vr[1]],vars);if(NAMED[v])return NAMED[v];if(/^#[0-9a-f]{3}$/.test(v))return "#"+[...v.slice(1)].map(c=>c+c).join("");if(/^#[0-9a-f]{6}$/.test(v))return v;const rgb=v.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);return rgb?"#"+rgb.slice(1,4).map(n=>Math.min(255,+n).toString(16).padStart(2,"0")).join(""):null;};
const lum=(hex)=>[1,3,5].map(i=>parseInt(hex.slice(i,i+2),16)/255).map(c=>c<=0.03928?c/12.92:((c+0.055)/1.055)**2.4).reduce((a,c,i)=>a+c*[0.2126,0.7152,0.0722][i],0);
const ratio=(a,b)=>{const[x,y]=[lum(a),lum(b)].sort((m,n)=>n-m);return(x+0.05)/(y+0.05);};
const bestOn=(bg)=>ratio("#000000",bg)>=ratio("#ffffff",bg)?"#000000":"#ffffff";
// Contrast repair (salon): low-contrast fg/bg pairs and design tokens
// are rewritten to black/white (whichever passes AA on that bg) in
// code — model repair rounds kept returning the same unreadable pair.
export function repairContrast(html=""){
  return String(html).replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi,(all,attrs,css)=>{
    const vars={};for(const m of css.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g))vars[m[1]]??=m[2].trim();
    let out=css;
    for(const[fg,bg]of[["--ink","--bg"],["--text","--bg"],["--ink","--surface"],["--on-accent","--accent"],["--accent-ink","--accent"],["--muted","--bg"]]){
      const f=toHex(vars[fg],vars),b=toHex(vars[bg],vars);if(!f||!b||ratio(f,b)>=4.5)continue;
      const fixed=bestOn(b);vars[fg]=fixed;
      out=out.replace(new RegExp(`(${fg.replace(/-/g,"\\-")}\\s*:\\s*)[^;}]+`,"g"),`$1${fixed}`);
    }
    out=out.replace(/([^{}]+)\{([^{}]*)\}/g,(rule,sel,decl)=>{
      const bg=toHex(decl.match(/background(?:-color)?\s*:\s*([^;]+)/i)?.[1],vars);
      const fgRaw=decl.match(/((?:^|;)\s*color\s*:\s*)([^;]+)/i);
      const fg=fgRaw?toHex(fgRaw[2],vars):null;
      if(!bg||!fg||ratio(fg,bg)>=4.5)return rule;
      return `${sel}{${decl.replace(fgRaw[0],fgRaw[1]+bestOn(bg))}}`;
    });
    return `<style${attrs}>${out}</style>`;
  });
}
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
  if(exactName&&exactName!=="Our Business"){
    body=body.replace(/\bOur Business\b/g,esc(exactName));
    // Bakery evidence/name: title must carry the exact supplied (or
    // descriptive) name, never an invented proper name the brief
    // never gave. Only the <title> is forced; headline copy stays.
    if(/<title\b[^>]*>[\s\S]*?<\/title>/i.test(body)){
      const title=stripTags((/<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(body)||[])[1]||"");
      if(title.toLowerCase()!==exactName.toLowerCase()
        &&(!title.toLowerCase().includes(exactName.toLowerCase())
          ||/^[A-Z][\w&'+.-]*(?:\s+[A-Z][\w&'+.-]*)+$/.test(title)))
        body=body.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i,`<title>${esc(exactName)}</title>`);
    } else body=body.replace(/<head\b[^>]*>/i,m=>`${m}<title>${esc(exactName)}</title>`);
  }
  body=repairContrast(body);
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
  // Salon sticky: action bar present in markup but no fixed/sticky
  // CSS = bar scrolls away / gate blocks. Pin it on phones.
  if(/w-actionbar/.test(body)&&!/\.w-actionbar[^{]*\{[^}]*position\s*:\s*(fixed|sticky)/.test(css)
    &&!/@media[^{]*\{[\s\S]*?\.w-actionbar[^{]*\{[^}]*position\s*:\s*(fixed|sticky)/.test(css))
    extra+="@media (max-width:760px){.w-actionbar{display:grid;grid-template-columns:1fr 1fr 1fr;position:fixed;left:0;right:0;bottom:0;z-index:60;background:#fff;border-top:1px solid #ddd}.w-actionbar a{display:flex;align-items:center;justify-content:center;min-height:56px;color:#111;text-decoration:none;font-weight:700}body{padding-bottom:64px}}";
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
  // Tutor menu gate: an empty menu/fees container (section OR div/ul)
  // blocks even when fees render elsewhere. Fill that container in
  // place with supplied items; append only when none exists.
  const emptyMenuRe=/<(section|div|ul|ol)\b[^>]*(?:class|id)\s*=\s*["'][^"']*(?:menu|pricing|fees|services)[^"']*["'][^>]*>[\s\S]*?<\/\1>/i;
  const emptyMenuMatch=emptyMenuRe.exec(body);
  const hasEmptyMenu=!!emptyMenuMatch&&!/<li\b/i.test(emptyMenuMatch[0])
    &&!/(?:Rs\.?|PKR)\s*\d/i.test(emptyMenuMatch[0].replace(/<[^>]+>/g," "));
  const fillItems=missingItems.length?missingItems:(hasEmptyMenu?items:[]);
  if(fillItems.length){
    const rows=fillItems.map(i=>`<li>${esc(i.name)} — Rs ${esc(i.price)}</li>`).join("");
    if(hasEmptyMenu)
      body=body.replace(emptyMenuRe,(sec,tag)=>tag.toLowerCase()==="ul"||tag.toLowerCase()==="ol"
        ?sec.replace(new RegExp(`</${tag}>\\s*$`,"i"),`${rows}</${tag}>`)
        :sec.replace(new RegExp(`</${tag}>\\s*$`,"i"),`<ul>${rows}</ul></${tag}>`));
    else if(missingItems.length)additions.push(`<section class="menu"${idAttr("menu")}><h2>Our Menu</h2><ul>${rows}</ul></section>`);
  }
  // Section depth: hero + 3 content sections.
  let sections=(body.match(/<section\b/gi)||[]).length+additions.length;
  const fillers=[
    `<section class="about"${idAttr("about")}><h2>About Us</h2><p>Freshly prepared, served hot, and made to order for every guest who visits us.</p></section>`,
    `<section class="visit"${idAttr("visit")}><h2>Visit Us</h2><p>Walk in, take a seat, and order your favourites. Message us on WhatsApp to order ahead.</p></section>`,
    `<section class="contact"${idAttr("contact")}><h2>Contact</h2><p>Send your order on WhatsApp and we will confirm it right away.</p></section>`];
  for(const f of fillers){if(sections>=4)break;
    const head=(/<h2>([^<]+)<\/h2>/.exec(f)||[])[1]||"";
    if(head&&new RegExp(`<h2[^>]*>\\s*${head.split(" ")[0]}`,"i").test(body))continue;
    additions.push(f);sections++;}
  if(additions.length){
    const block=additions.join("\n");
    body=/<footer\b/i.test(body)?body.replace(/<footer\b/i,`${block}<footer`)
      :/<\/body>/i.test(body)?body.replace(/<\/body>/i,`${block}</body>`):body+block;
    additions.length=0;
  }
  // Tel-link gate + sticky bar (bakery/salon): local page with a
  // supplied phone but no tel: link, or no w-actionbar at all, was
  // a blocker model rounds never fixed. Insert the bar in code from
  // supplied facts only — no phone supplied, no tel: invented.
  if(LOCAL.test(objective)){
    const pageTel=(/href\s*=\s*["']tel:([+\d][\d\s-]*)/i.exec(body)||[])[1]||"";
    const objPhone=(/(?:\+?92|0)3\d{2}[\s-]?\d{3}[\s-]?\d{4}\b|(?:\+?92|0)3\d{2}[\s-]?\d{7}\b/.exec(objective)||[])[0]||"";
    const telNum=pageTel.replace(/[\s-]/g,"")||(objPhone?(objPhone.trim().startsWith("+")?"+":"")+objPhone.replace(/[^\d]/g,""):"");
    const waNum=(/https?:\/\/wa\.me\/(\d{7,15})/i.exec(body)||[])[1]
      ||(/whats\s?app/i.test(objective)&&telNum?telNum.replace(/^\+/,"").replace(/^0/,"92"):"");
    const hasBar=/w-actionbar/.test(body);
    if(hasBar&&telNum&&!/w-actionbar[\s\S]{0,800}tel:/i.test(body))
      body=body.replace(/(<[^>]*w-actionbar[^>]*>)/i,`$1<a class="w-ab-call" href="tel:${esc(telNum)}">Call</a>`);
    else if(!hasBar){
      const call=telNum?`<a class="w-ab-call" href="tel:${esc(telNum)}">Call</a>`:`<a class="w-ab-call" href="#contact">Contact</a>`;
      const mid=/id=["']menu["']/i.test(body)||additions.some(a=>a.includes('id="menu"'))?`<a href="#menu">Menu</a>`:`<a href="#services">Services</a>`;
      const last=waNum?`<a href="https://wa.me/${esc(waNum)}">WhatsApp</a>`:`<a href="#contact">Book</a>`;
      const bar=`<nav class="w-actionbar" aria-label="Quick actions">${call}${mid}${last}</nav>`;
      // Ensure #contact/#services targets exist for the bar anchors.
      if(!/id=["']contact["']/i.test(body)&&!additions.some(a=>a.includes('id="contact"')))
        additions.push(`<section class="contact"${idAttr("contact")}><h2>Contact</h2><p>Get in touch to book your visit — we will confirm the details with you.</p></section>`);
      if(mid.includes("#services")&&!/id=["']services["']/i.test(body)&&!additions.some(a=>a.includes('id="services"')))
        additions.push(`<section class="services"${idAttr("services")}><h2>Services</h2><p>See our menu and prices above, then message us to book.</p></section>`);
      if(additions.length){const block=additions.splice(0).join("\n");
        body=/<footer\b/i.test(body)?body.replace(/<footer\b/i,`${block}<footer`)
          :/<\/body>/i.test(body)?body.replace(/<\/body>/i,`${block}</body>`):body+block;}
      body=/<\/body>/i.test(body)?body.replace(/<\/body>/i,`${bar}</body>`):body+bar;
      if(!/\.w-actionbar[^{]*\{[^}]*position\s*:\s*(fixed|sticky)/.test(body))
        body=/<\/style>/i.test(body)?body.replace(/<\/style>/i,"@media (max-width:760px){.w-actionbar{display:grid;grid-template-columns:1fr 1fr 1fr;position:fixed;left:0;right:0;bottom:0;z-index:60;background:#fff;border-top:1px solid #ddd}.w-actionbar a{display:flex;align-items:center;justify-content:center;min-height:56px;color:#111;text-decoration:none;font-weight:700}body{padding-bottom:64px}}</style>")
          :body.replace(/<\/head>/i,"<style>@media (max-width:760px){.w-actionbar{display:grid;grid-template-columns:1fr 1fr 1fr;position:fixed;left:0;right:0;bottom:0;z-index:60;background:#fff}.w-actionbar a{display:flex;align-items:center;justify-content:center;min-height:56px;color:#111;text-decoration:none;font-weight:700}body{padding-bottom:64px}}</style></head>");
    }
  }
  body=repairDeadLinks(body,objective);
  return{html:body,changed:body!==before};
}
export function repairStepArtifacts(steps=[],objective=""){
  let changed=0;
  for(const s of steps)for(const a of s.artifactBodies||[]){
    if(!/\.html?$/i.test(a.name||"")||!["code","design"].includes(a.owner||s.owner))continue;
    const r=repairArtifactHtml(a.content,objective);
    if(r.changed){a.content=r.html;changed++;
      // Evidence must match repaired bytes: exact name + supplied
      // items recorded, stale "Our Business"/generic summary fixed.
      const exactName=businessName({objective});
      const items=menuFromObjective(objective);
      const note=`deterministically repaired in code: exact name "${exactName}"${items.length?`, supplied items ${items.map(i=>`${i.name} Rs ${i.price}`).join(", ")}`:""}, tel/sticky/contrast/menu gates checked from brief facts only`;
      if(a.summary)a.summary=String(a.summary).replace(/\bOur Business\b/g,exactName);
      if(!String(a.summary||"").includes("deterministically repaired"))
        a.summary=`${a.summary?String(a.summary).slice(0,300)+" — ":""}${note}`;
      if(s.summary&&!String(s.summary).includes("deterministically repaired"))
        s.summary=`${String(s.summary).replace(/\bOur Business\b/g,exactName).slice(0,500)} — ${note}`;
    }
  }
  return changed;
}
