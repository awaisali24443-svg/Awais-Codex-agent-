// Deterministic artifact repair (stabilize): model repair loops repeatedly
// returned empty-menu / 3-section / emoji-control pages. Fix those exact
// defects in code from objective-supplied facts only — never invent prices.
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
export function repairArtifactHtml(html="",objective=""){
  let body=String(html); if(!/<html[\s>]/i.test(body))return{html:body,changed:false};
  const before=body;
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
  if(extra)body=/<\/style>/i.test(body)?body.replace(/<\/style>/i,`${extra}</style>`)
    :body.replace(/<\/head>/i,`<style>${extra}</style></head>`);
  // Static menu from supplied facts if rendered prices missing.
  const items=menuFromObjective(objective);
  const visible=body.replace(/<script[\s\S]*?<\/script>/gi," ").replace(/<style[\s\S]*?<\/style>/gi," ")
    .replace(/<[^>]+>/g," ").replace(/\s+/g," ");
  // Exact supplied facts, not a price count: a page carrying the same
  // NUMBER of prices at wrong values (or wrong names) passed the old
  // count check and then blocked at QA on exact menu prices. Add only
  // the supplied items whose name+price pair is not visibly present.
  const missing=items.filter(i=>{
    const price=new RegExp(`(?:Rs\\.?|PKR)\\s*${i.price.replace(/,/g,",?")}\\b`,"i");
    return !(visible.toLowerCase().includes(i.name.toLowerCase())&&price.test(visible));
  });
  const additions=[];
  if(missing.length){
    const id=/\bid=["']menu["']/i.test(body)?"menu-prices":"menu";
    additions.push(`<section id="${id}"><h2>Our Menu</h2><ul>${missing.map(i=>`<li>${esc(i.name)} — Rs ${esc(i.price)}</li>`).join("")}</ul></section>`);
  }
  // Section depth: hero + 3 content sections.
  let sections=(body.match(/<section\b/gi)||[]).length+additions.length;
  const fillers=[
    `<section id="about"><h2>About Us</h2><p>Freshly prepared, served hot, and made to order for every guest who visits us.</p></section>`,
    `<section id="visit"><h2>Visit Us</h2><p>Walk in, take a seat, and order your favourites. Message us on WhatsApp to order ahead.</p></section>`,
    `<section id="contact"><h2>Contact</h2><p>Send your order on WhatsApp and we will confirm it right away.</p></section>`];
  for(const f of fillers){if(sections>=4)break;additions.push(f);sections++;}
  if(additions.length){
    const block=additions.join("\n");
    body=/<footer\b/i.test(body)?body.replace(/<footer\b/i,`${block}<footer`)
      :/<\/body>/i.test(body)?body.replace(/<\/body>/i,`${block}</body>`):body+block;
  }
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
