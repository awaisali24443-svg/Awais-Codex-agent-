// WAIS forms/booking UX — ORIGINAL patterns: multi-step booking
// (service → date/time slots → details → review), inline validation
// + error summary, calendar date strip, WhatsApp fallback.
// Slots/hours/prices come from the brief ONLY — never invented.
// Submits to WAIS app-data appointments/bookings when published;
// offline it keeps the request locally and says so honestly.

export const FORMS = {
  id: "booking-form",
  steps: "service,date-time,details,review",
  collections: ["appointments", "bookings", "messages", "leads"],
  timing: { stepMs: 280, ease: "cubic-bezier(.22,.8,.28,1)" },
};
const WANTS = /\b(book|booking|appointment|reserve|reservation|schedule (a|an|my)? ?(visit|call|appointment|demo)|contact form|get a quote|request (a )?callback|enquir|inquir|lead form|sign ?up form|admission form)\b/i;
export const wantsForms = (text = "") => WANTS.test(String(text));
export const FORM_CATEGORIES = ["booking", "clinic", "salon", "fitness", "education", "legal", "home-services"];
export const collectionForCategory = (cat = "") =>
  cat === "clinic" || cat === "salon" || cat === "fitness" ? "appointments"
  : cat === "booking" || cat === "real-estate" ? "bookings"
  : cat === "education" || cat === "legal" || cat === "home-services" ? "leads" : "messages";

export function formsCss() {
  const t = FORMS.timing;
  return `.w-form{max-width:640px;margin-inline:auto;background:var(--surface);border:1px solid color-mix(in srgb,var(--ink) 10%,transparent);border-radius:var(--radius,18px);padding:26px;display:grid;gap:18px}
.w-form-progress{display:flex;gap:8px}.w-form-progress span{flex:1;height:6px;border-radius:999px;background:color-mix(in srgb,var(--ink) 14%,transparent)}
.w-form-progress span[data-done="true"]{background:var(--accent)}
.w-form-step{display:none;gap:14px}.w-form-step[data-active="true"]{display:grid;animation:w-step-in ${t.stepMs}ms ${t.ease}}
@keyframes w-step-in{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
.w-form h3{margin:0}.w-form label{display:grid;gap:6px;font-weight:600}
.w-form input,.w-form select,.w-form textarea{min-height:50px;padding:12px 14px;border-radius:12px;border:1px solid color-mix(in srgb,var(--ink) 25%,transparent);background:var(--bg);color:var(--ink);font:inherit;width:100%;box-sizing:border-box}
.w-form input:focus-visible,.w-form select:focus-visible,.w-form textarea:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.w-form [aria-invalid="true"]{border-color:#c0392b}
.w-field-error{color:#c0392b;font-size:.88rem;font-weight:600}
.w-form-errors{border:1px solid #c0392b;border-radius:12px;padding:12px 16px;color:#c0392b}
.w-choices{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.w-choice{min-height:52px;padding:12px;border-radius:14px;border:1px solid color-mix(in srgb,var(--ink) 22%,transparent);background:var(--bg);color:var(--ink);cursor:pointer;text-align:left;font:inherit}
.w-choice[aria-pressed="true"]{border-color:var(--accent);box-shadow:inset 0 0 0 2px var(--accent);font-weight:800}
.w-choice small{display:block;color:var(--muted);font-weight:500}
.w-dates{display:flex;gap:8px;overflow-x:auto;padding-bottom:6px;scrollbar-width:thin}
.w-date{flex:0 0 68px;min-height:68px;border-radius:14px;border:1px solid color-mix(in srgb,var(--ink) 22%,transparent);background:var(--bg);color:var(--ink);cursor:pointer;display:grid;place-items:center;gap:2px;padding:8px 4px;font:inherit}
.w-date b{font-size:1.15rem}.w-date small{color:var(--muted);text-transform:uppercase;letter-spacing:.08em}
.w-date[aria-pressed="true"]{background:var(--accent);color:var(--accent-ink);border-color:var(--accent)}
.w-date[aria-pressed="true"] small{color:var(--accent-ink)}
.w-date[disabled]{opacity:.4;cursor:not-allowed}
.w-slots{display:grid;grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:10px}
.w-slot{min-height:48px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ink) 22%,transparent);background:var(--bg);color:var(--ink);cursor:pointer;font:inherit;font-weight:600}
.w-slot[aria-pressed="true"]{background:var(--ink);color:var(--bg)}
.w-slot[disabled]{opacity:.4;cursor:not-allowed;text-decoration:line-through}
.w-form-nav{display:flex;gap:12px;justify-content:space-between;flex-wrap:wrap}
.w-form-next,.w-form-submit{min-height:52px;padding:14px 28px;border:0;border-radius:999px;background:var(--accent);color:var(--accent-ink);font-weight:800;cursor:pointer}
.w-form-back{min-height:52px;padding:14px 24px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ink) 25%,transparent);background:transparent;color:var(--ink);cursor:pointer}
.w-form-next:focus-visible,.w-form-submit:focus-visible,.w-form-back:focus-visible,.w-choice:focus-visible,.w-date:focus-visible,.w-slot:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
.w-wa-btn{display:inline-flex;align-items:center;gap:8px;min-height:52px;padding:14px 24px;border-radius:999px;background:#1faa55;color:#fff;font-weight:800;text-decoration:none}
.w-review{display:grid;gap:8px}.w-review div{display:flex;justify-content:space-between;gap:16px;border-bottom:1px dashed color-mix(in srgb,var(--ink) 16%,transparent);padding:8px 0}
.w-hp{position:absolute;left:-9999px;width:1px;height:1px;opacity:0}
@media(max-width:560px){.w-form{padding:20px}.w-form-nav>*{flex:1}}
@media(prefers-reduced-motion:reduce){.w-form-step[data-active="true"]{animation:none}}`;
}

// JS: step nav + validation, date strip (next 14 days, closed
// weekdays via data-closed="0,5"), slots from data-slots JSON on
// the form (supplied hours only; past slots today disabled),
// review summary, submit to app-data, WhatsApp deep link built
// from the entered summary when data-whatsapp is present.
export function formsJs() {
  return `<script>(function(){var form=document.querySelector('[data-booking-form]');if(!form)return;
var steps=[].slice.call(form.querySelectorAll('.w-form-step')),cur=0,
bars=[].slice.call(form.querySelectorAll('.w-form-progress span')),
errBox=form.querySelector('[data-form-errors]'),msg=form.querySelector('[data-form-msg]'),
state={service:'',date:'',time:''};
function show(n,focus){cur=Math.max(0,Math.min(steps.length-1,n));
steps.forEach(function(s,i){s.dataset.active=i===cur?'true':'false'});
bars.forEach(function(b,i){b.dataset.done=i<=cur?'true':'false'});
var h=focus&&steps[cur].querySelector('h3');if(h){h.tabIndex=-1;h.focus({preventScroll:true})}
if(cur===steps.length-1)review()}
function fieldError(input,text){input.setAttribute('aria-invalid',text?'true':'false');
var id=input.name+'-error',el=form.querySelector('#'+CSS.escape(id));
if(!el&&text){el=document.createElement('span');el.id=id;el.className='w-field-error';
input.setAttribute('aria-describedby',id);input.insertAdjacentElement('afterend',el)}
if(el)el.textContent=text||'';return !text}
function validStepAt(idx){var errs=[],step=steps[idx];
step.querySelectorAll('[required]').forEach(function(inp){
var v=(inp.value||'').trim(),t='';
if(!v)t='This field is required.';
else if(inp.type==='tel'&&!/^[+0-9][0-9\\s-]{6,}$/.test(v))t='Enter a valid phone number.';
else if(inp.type==='email'&&!/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(v))t='Enter a valid email.';
fieldError(inp,t);if(t)errs.push(t)});
if(step.querySelector('[data-choices]')&&!state.service)errs.push('Please choose a service.');
if(step.querySelector('[data-dates]')&&(!state.date||!state.time))errs.push('Please pick a date and time.');
if(errBox&&idx===cur){errBox.hidden=!errs.length;errBox.textContent=errs.length?'Please fix: '+errs.join(' '):''}
return !errs.length}
function validStep(){return validStepAt(cur)}
function validAll(){for(var i=0;i<steps.length;i++){if(!validStepAt(i)){show(i,true);validStepAt(i);return false}}return true}
form.querySelectorAll('[data-form-next]').forEach(function(b){b.addEventListener('click',function(){if(validStep())show(cur+1,true)})});
form.querySelectorAll('[data-form-back]').forEach(function(b){b.addEventListener('click',function(){show(cur-1,true)})});
form.querySelectorAll('[data-choice]').forEach(function(c){c.addEventListener('click',function(){
form.querySelectorAll('[data-choice]').forEach(function(x){x.setAttribute('aria-pressed','false')});
c.setAttribute('aria-pressed','true');state.service=c.dataset.choice})});
var datesEl=form.querySelector('[data-dates]'),slotsEl=form.querySelector('[data-slots]'),
slots=[];try{slots=JSON.parse(form.dataset.slots||'[]')}catch(e){slots=[]}
var closed=(form.dataset.closed||'').split(',').map(function(x){return x.trim()}).filter(function(x){return x!==''}).map(Number).filter(function(x){return x>=0&&x<=6&&Math.floor(x)===x});
function renderSlots(){if(!slotsEl)return;slotsEl.innerHTML='';state.time='';
var now=new Date(),today=state.date===now.getFullYear()+'-'+String(now.getMonth()+1).padStart(2,'0')+'-'+String(now.getDate()).padStart(2,'0');
slots.forEach(function(s){var b=document.createElement('button');b.type='button';
b.className='w-slot';b.textContent=s;b.setAttribute('aria-pressed','false');
var parts=String(s).match(/(\\d+):(\\d+)\\s*(am|pm)?/i);
if(today&&parts){var h=parts[3]?(+parts[1]%12+(/pm/i.test(parts[3])?12:0)):+parts[1];
if(h*60+ +parts[2]<=now.getHours()*60+now.getMinutes())b.disabled=true}
b.addEventListener('click',function(){slotsEl.querySelectorAll('.w-slot').forEach(function(x){x.setAttribute('aria-pressed','false')});
b.setAttribute('aria-pressed','true');state.time=s});slotsEl.appendChild(b)});
if(!slots.length)slotsEl.innerHTML='<p>We will confirm a time on call/WhatsApp.</p>'}
if(datesEl){var days=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'],
mons=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
for(var i=0;i<14;i++){var d=new Date();d.setDate(d.getDate()+i);
var iso=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
var b=document.createElement('button');b.type='button';b.className='w-date';
b.setAttribute('aria-pressed','false');b.dataset.date=iso;
b.innerHTML='<small>'+days[d.getDay()]+'</small><b>'+d.getDate()+'</b><small>'+mons[d.getMonth()]+'</small>';
if(closed.indexOf(d.getDay())>-1)b.disabled=true;
(function(btn,iso2){btn.addEventListener('click',function(){
datesEl.querySelectorAll('.w-date').forEach(function(x){x.setAttribute('aria-pressed','false')});
btn.setAttribute('aria-pressed','true');state.date=iso2;renderSlots()})})(b,iso);
datesEl.appendChild(b)}}
function summary(){var fd=new FormData(form);return{service:state.service,date:state.date,
time:state.time,name:fd.get('name')||'',phone:fd.get('phone')||'',
email:fd.get('email')||'',note:fd.get('note')||''}}
function review(){var s=summary(),el=form.querySelector('[data-review]');if(!el)return;
el.innerHTML='';[['Service',s.service],['Date',s.date],['Time',s.time],['Name',s.name],['Phone',s.phone]]
.forEach(function(r){if(!r[1])return;var row=document.createElement('div');
var a=document.createElement('span'),c=document.createElement('b');
a.textContent=r[0];c.textContent=r[1];row.append(a,c);el.appendChild(row)});
var wa=form.querySelector('[data-wa-link]'),num=form.dataset.whatsapp;
if(wa&&num){wa.hidden=false;wa.href='https://wa.me/'+num.replace(/[^0-9]/g,'')+
'?text='+encodeURIComponent('Assalam-o-Alaikum, I want to book: '+[s.service,s.date,s.time,s.name].filter(Boolean).join(' | '))}}
var appMatch=location.pathname.match(/\\/app\\/([^/]+)/),
col=form.dataset.collection||'appointments',
PENDING_KEY='wais-form-pending-v1:'+(appMatch?appMatch[1]:location.pathname)+':'+col,
sending=false;
function readPending(){try{var v=JSON.parse(localStorage.getItem(PENDING_KEY)||'[]');
return Array.isArray(v)?v.filter(function(r){return r&&typeof r==='object'}):[]}catch(e){return[]}}
function writePending(list){try{localStorage.setItem(PENDING_KEY,JSON.stringify(list));
var back=JSON.parse(localStorage.getItem(PENDING_KEY)||'null');
return Array.isArray(back)&&back.length===list.length}catch(e){return false}}
function persistPending(rec){var list=readPending().filter(function(r){
return !(r.phone===rec.phone&&r.date===rec.date&&r.time===rec.time&&r.service===rec.service)});
list.push(rec);if(list.length>50)list=list.slice(list.length-50);
return writePending(list)}
function dropPending(id){writePending(readPending().filter(function(r){return r.cid!==id}))}
function postRecord(rec){return fetch('/api/app/'+appMatch[1]+'/records/'+col,{method:'POST',
headers:{'content-type':'application/json'},body:JSON.stringify(rec)})
.then(function(r){if(!r.ok)throw 0})}
form.addEventListener('submit',function(e){e.preventDefault();
if(sending||!validAll())return;
var s=summary(),hp=form.querySelector('[name=_hp]');if(hp)s._hp=hp.value;
s.cid='f'+Date.now().toString(36)+Math.random().toString(36).slice(2,8);
function done(t){if(msg)msg.textContent=t}
var saved=persistPending(s);
if(!appMatch){done(saved?'Saved on this device — it has not been sent yet. Please WhatsApp/call to confirm.'
:'Could not save or send your request — your details are still in the form. Please WhatsApp/call to confirm.');review();return}
sending=true;
postRecord(s).then(function(){dropPending(s.cid);
done('Request received. We will call/WhatsApp to confirm.')})
.catch(function(){done(saved?'Saved on this device — it has not been sent yet. Please WhatsApp/call to confirm, or reopen this page when online and it will send automatically.'
:'Could not save or send your request — your details are still in the form. Please try again or WhatsApp/call to confirm.')})
.then(function(){sending=false;review()})});
if(appMatch){readPending().forEach(function(rec){if(!rec.cid)return;
postRecord(rec).then(function(){dropPending(rec.cid);
if(msg)msg.textContent='A saved request was sent. We will call/WhatsApp to confirm.'}).catch(function(){})})}
show(0)})();</script>`;
}

export function formatFormsGuidance(category = "") {
  const col = collectionForCategory(category);
  return [
    "FORMS/BOOKING UX (original WAIS multi-step — service → date/time → details → review):",
    `Use for booking/appointment/quote/admission/contact. Collection: data-collection="${col}" (appointments|bookings|leads|messages).`,
    'Markup: <form class="w-form" data-booking-form data-collection="' + col + '" data-slots=\'["10:00 am","11:00 am","4:00 pm"]\' data-whatsapp="92XXXXXXXXXX"> — data-slots ONLY from supplied hours (omit data-slots if hours unknown; page then says time confirmed on call), data-closed = closed weekdays 0=Sun..6=Sat only if supplied, data-whatsapp ONLY supplied number (omit otherwise, no WhatsApp button then).',
    '<div class="w-form-progress"><span></span><span></span><span></span><span></span></div><p class="w-form-errors" data-form-errors role="alert" hidden></p>',
    'Step1: <section class="w-form-step" data-active="true"><h3>Choose a service</h3><div class="w-choices" data-choices><button type="button" class="w-choice" data-choice="Service name" aria-pressed="false">Service<small>Rs price · 45 min — only if supplied</small></button>…</div><div class="w-form-nav"><span></span><button type="button" class="w-form-next" data-form-next>Next</button></div></section>',
    'Step2: <section class="w-form-step"><h3>Pick date & time</h3><div class="w-dates" data-dates></div><div class="w-slots" data-slots></div><div class="w-form-nav"><button type="button" class="w-form-back" data-form-back>Back</button><button type="button" class="w-form-next" data-form-next>Next</button></div></section> (date strip + slots render by JS; past slots today auto-disable)',
    'Step3: <section class="w-form-step"><h3>Your details</h3><label>Name<input name="name" required autocomplete="name"></label><label>Phone (WhatsApp)<input name="phone" required type="tel" autocomplete="tel" placeholder="03XX-XXXXXXX"></label><label>Email (optional)<input name="email" type="email" autocomplete="email"></label><label>Note (optional)<textarea name="note" rows="3"></textarea></label><input class="w-hp" name="_hp" tabindex="-1" autocomplete="off" aria-hidden="true"><div class="w-form-nav"><button type="button" class="w-form-back" data-form-back>Back</button><button type="button" class="w-form-next" data-form-next>Review</button></div></section>',
    'Step4: <section class="w-form-step"><h3>Review & confirm</h3><div class="w-review" data-review></div><div class="w-form-nav"><button type="button" class="w-form-back" data-form-back>Back</button><button class="w-form-submit" type="submit">Confirm booking</button></div><a class="w-wa-btn" data-wa-link hidden target="_blank" rel="noopener">Confirm on WhatsApp instead</a><p data-form-msg aria-live="polite"></p></section></form>',
    "Rules: labels always visible (no placeholder-only), inline errors + error summary role=alert, aria-invalid/describedby wired by JS, focus moves to step heading, tap targets ≥48px, progress bar shows step, WhatsApp fallback carries the entered summary (never a fake number), if sending fails the request is really saved to localStorage (pending queue, auto-retried on next visit when published) and copy says it has not been sent yet; if saving also fails, copy says so and details stay in the form. Success copy promises only call/WhatsApp confirmation — never 'confirmed' until owner confirms. No invented slots/prices/durations/availability ('only 2 slots left' banned). Without JS: form fields + tel:/wa.me path still readable; add <noscript> note with phone.",
    "Include FORMS CSS verbatim after WAIS component CSS, FORMS JS verbatim before </body>:",
    formsCss(),
    formsJs(),
  ].join("\n");
}
