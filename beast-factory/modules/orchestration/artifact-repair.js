// Deterministic artifact repair (stabilize): model repair loops repeatedly
// returned empty-menu / 3-section / emoji-control pages. Fix those exact
// defects in code from objective-supplied facts only — never invent prices.
const esc=(s)=>String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const EMOJI=/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]/gu;
export function menuFromObjective(objective=""){
  const items=[]; const seen=new Set();
  for(const m of String(objective).matchAll(/([A-Z][A-Za-z]*(?:\s+[A-Z][A-Za-z]*){0,3})\s+(?:Rs\.?|PKR)\s*(\d[\d,]*)/g)){
    const name=m[1].trim().replace(/^(?:menu|exactly|with|and)\s+/i,"");
    if(name.length<3||seen.has(name.toLowerCase()))continue;
    seen.add(name.toLowerCase()); items.push({name,price:m[2]});
  }
  return items.slice(0,12);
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
  const visible=body.replace(/<script[\s\S]*?<\/script>/gi," ").replace(/<style[\s\S]*?<\/style>/gi," ");
  const prices=(visible.match(/(?:Rs\.?|PKR)\s*\d/gi)||[]).length;
  const additions=[];
  if(items.length&&prices<items.length){
    additions.push(`<section id="menu"><h2>Our Menu</h2><ul>${items.map(i=>`<li>${esc(i.name)} — Rs ${esc(i.price)}</li>`).join("")}</ul></section>`);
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
