// WAIS ecommerce recipe — ORIGINAL patterns: product grid, product
// detail (PDP), cart drawer, checkout form. Single-file friendly
// CSS + tiny JS, cart in localStorage, honest data only (prices,
// stock, delivery, returns come from the brief — never invented).
// Checkout submits to the WAIS app-data "orders" collection when
// published; offline it keeps the order locally and says so.

export const ECOMMERCE = {
  id: "ecommerce-store",
  sections: "announcement,header-cart,hero,category-chips,product-grid,pdp,proof,delivery-returns,faq,footer",
  timing: { drawerMs: 340, ease: "cubic-bezier(.22,.8,.28,1)" },
};
const WANTS = /\b(e-?commerce|online (shop|store)|shop|store|boutique|retail|products?|cart|checkout|add to (cart|bag)|buy online|sell online)\b/i;
const NOT = /\b(coffee shop|tea shop|workshop|barber ?shop|repair shop)\b/i;
export const wantsEcommerce = (text = "") =>
  WANTS.test(String(text).replace(new RegExp(NOT.source, "gi"), " "));

export function ecommerceCss() {
  const t = ECOMMERCE.timing;
  return `.w-shop-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:20px}
.w-product{background:var(--surface);border:1px solid color-mix(in srgb,var(--ink) 10%,transparent);border-radius:var(--radius,18px);overflow:hidden;display:flex;flex-direction:column}
.w-product img,.w-product svg{width:100%;aspect-ratio:4/3;object-fit:cover;display:block}
.w-product-body{padding:16px;display:grid;gap:8px;flex:1}
.w-price{font-weight:800;font-size:1.15rem}.w-price s{color:var(--muted);font-weight:500;margin-right:8px}
.w-badge{align-self:start;font-size:.7rem;letter-spacing:.12em;text-transform:uppercase;padding:4px 10px;border-radius:999px;background:var(--accent);color:var(--accent-ink);font-weight:700}
.w-add{min-height:48px;border:0;border-radius:999px;background:var(--accent);color:var(--accent-ink);font-weight:800;cursor:pointer;margin-top:auto}
.w-add:hover{filter:brightness(1.06)}.w-add:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
.w-add[disabled]{opacity:.45;cursor:not-allowed}
.w-chips{display:flex;gap:10px;flex-wrap:wrap;margin:18px 0}
.w-chip{min-height:44px;padding:10px 18px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ink) 22%,transparent);background:transparent;color:var(--ink);cursor:pointer}
.w-chip[aria-pressed="true"]{background:var(--ink);color:var(--bg)}
.w-pdp{display:grid;grid-template-columns:1.05fr .95fr;gap:36px;align-items:start}
.w-pdp-media img,.w-pdp-media svg{width:100%;border-radius:var(--radius,18px);display:block}
.w-qty{display:inline-flex;align-items:center;gap:4px;border:1px solid color-mix(in srgb,var(--ink) 22%,transparent);border-radius:999px;padding:4px}
.w-qty button{width:44px;height:44px;border:0;border-radius:999px;background:transparent;color:var(--ink);font-size:1.1rem;cursor:pointer}
.w-cart-btn{position:relative;min-height:48px;padding:12px 20px;border-radius:999px;border:1px solid color-mix(in srgb,var(--ink) 22%,transparent);background:var(--surface);color:var(--ink);font-weight:700;cursor:pointer}
.w-cart-count{position:absolute;top:-8px;right:-8px;min-width:24px;height:24px;border-radius:999px;background:var(--accent);color:var(--accent-ink);font-size:.75rem;display:grid;place-items:center;padding:0 6px}
.w-drawer{position:fixed;inset:0;z-index:60;visibility:hidden}
.w-drawer[data-open="true"]{visibility:visible}
.w-drawer-scrim{position:absolute;inset:0;background:rgb(0 0 0/.45);opacity:0;transition:opacity ${t.drawerMs}ms ${t.ease}}
.w-drawer[data-open="true"] .w-drawer-scrim{opacity:1}
.w-drawer-panel{position:absolute;top:0;right:0;height:100%;width:min(420px,92vw);background:var(--bg);color:var(--ink);transform:translateX(102%);transition:transform ${t.drawerMs}ms ${t.ease};display:flex;flex-direction:column;padding:22px;overflow:auto}
.w-drawer[data-open="true"] .w-drawer-panel{transform:none}
.w-cart-line{display:grid;grid-template-columns:64px 1fr auto;gap:14px;padding:14px 0;border-bottom:1px solid color-mix(in srgb,var(--ink) 10%,transparent);align-items:center}
.w-cart-line img,.w-cart-line svg{width:64px;height:64px;object-fit:cover;border-radius:12px}
.w-checkout{display:grid;gap:14px}.w-checkout label{display:grid;gap:6px;font-weight:600}
.w-checkout input,.w-checkout textarea,.w-checkout select{min-height:50px;padding:12px 14px;border-radius:12px;border:1px solid color-mix(in srgb,var(--ink) 25%,transparent);background:var(--surface);color:var(--ink);font:inherit}
.w-checkout input:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.w-totals{display:grid;gap:6px;padding:16px 0;border-top:1px solid color-mix(in srgb,var(--ink) 14%,transparent)}
.w-totals div{display:flex;justify-content:space-between}.w-totals .grand{font-size:1.2rem;font-weight:800}
@media(max-width:760px){.w-pdp{grid-template-columns:1fr}.w-shop-grid{grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:14px}}
@media(prefers-reduced-motion:reduce){.w-drawer-panel,.w-drawer-scrim{transition:none}}`;
}

// Cart: [data-add] buttons with data-id/name/price, drawer lines,
// qty +/-, remove, subtotal; checkout form [data-checkout] posts
// orders collection when a publish key is in the URL, else local.
export function ecommerceJs() {
  return `<script>(function(){var appMatch=location.pathname.match(/\\/app\\/([^/]+)/),
SCOPE=appMatch?appMatch[1]:location.pathname,
KEY='wais-cart-v1:'+SCOPE,ORDERS_KEY='wais-orders-pending-v1:'+SCOPE,cart=[];
function cleanCart(v){if(!Array.isArray(v))return[];
return v.filter(function(i){return i&&typeof i==='object'}).map(function(i){
return{id:String(i.id||i.name||''),name:String(i.name||'Item'),
price:Number(i.price),qty:Math.floor(Number(i.qty))}})
.filter(function(i){return i.id&&isFinite(i.price)&&i.price>=0&&i.qty>=1})
.map(function(i){i.qty=Math.min(i.qty,999);return i})}
try{cart=cleanCart(JSON.parse(localStorage.getItem(KEY)||'[]'))}catch(e){cart=[]}
var drawer=document.querySelector('.w-drawer'),lines=document.querySelector('[data-cart-lines]'),
count=document.querySelector('[data-cart-count]'),sub=document.querySelector('[data-cart-subtotal]'),
empty=document.querySelector('[data-cart-empty]');
function money(n){return 'Rs '+Math.round(n).toLocaleString('en-PK')}
function save(){try{localStorage.setItem(KEY,JSON.stringify(cart));
return localStorage.getItem(KEY)===JSON.stringify(cart)}catch(e){return false}}
function render(){var n=cart.reduce(function(a,i){return a+i.qty},0),
total=cart.reduce(function(a,i){return a+i.qty*i.price},0);
if(count)count.textContent=n;if(sub)sub.textContent=money(total);
if(empty)empty.hidden=cart.length>0;
if(lines){lines.innerHTML='';cart.forEach(function(i,idx){
var row=document.createElement('div');row.className='w-cart-line';
var mid=document.createElement('div'),nm=document.createElement('b'),pr=document.createElement('div');
nm.textContent=i.name;pr.textContent=money(i.price)+' × '+i.qty;mid.append(nm,pr);
var ctl=document.createElement('div');
[['−',-1],['+',1],['Remove',0]].forEach(function(b){var btn=document.createElement('button');
btn.type='button';btn.textContent=b[0];btn.setAttribute('aria-label',b[0]+' '+i.name);
btn.addEventListener('click',function(){if(b[1]===0)cart.splice(idx,1);
else{i.qty+=b[1];if(i.qty<1)cart.splice(idx,1)}save();render()});ctl.appendChild(btn)});
row.append(mid,ctl);lines.appendChild(row)})}}
function open(v){if(!drawer)return;drawer.dataset.open=v?'true':'false';
document.body.style.overflow=v?'hidden':'';if(v){var f=drawer.querySelector('button,input');if(f)f.focus()}}
document.querySelectorAll('[data-add]').forEach(function(b){b.addEventListener('click',function(){
var id=b.dataset.id||b.dataset.name,found=cart.filter(function(i){return i.id===id})[0];
if(found)found.qty++;else cart.push({id:id,name:b.dataset.name||'Item',
price:Number(b.dataset.price)||0,qty:1});save();render();open(true)})});
document.querySelectorAll('[data-cart-open]').forEach(function(b){b.addEventListener('click',function(){open(true)})});
document.querySelectorAll('[data-cart-close]').forEach(function(b){b.addEventListener('click',function(){open(false)})});
document.addEventListener('keydown',function(e){if(e.key==='Escape')open(false)});
document.querySelectorAll('[data-chip]').forEach(function(c){c.addEventListener('click',function(){
document.querySelectorAll('[data-chip]').forEach(function(x){x.setAttribute('aria-pressed','false')});
c.setAttribute('aria-pressed','true');var cat=c.dataset.chip;
document.querySelectorAll('[data-product]').forEach(function(p){
p.hidden=cat!=='all'&&p.dataset.product!==cat})})});
var form=document.querySelector('[data-checkout]'),sending=false;
function readOrders(){try{var v=JSON.parse(localStorage.getItem(ORDERS_KEY)||'[]');
return Array.isArray(v)?v.filter(function(o){return o&&typeof o==='object'&&o.cid&&
Array.isArray(o.items)&&o.items.length&&o.items.every(function(i){
return i&&typeof i==='object'&&i.name!=null&&isFinite(Number(i.qty))})}):[]}catch(e){return[]}}
function writeOrders(list){try{localStorage.setItem(ORDERS_KEY,JSON.stringify(list));
var back=JSON.parse(localStorage.getItem(ORDERS_KEY)||'null');
return Array.isArray(back)&&back.length===list.length}catch(e){return false}}
function persistOrder(order){var list=readOrders().filter(function(o){return o.cid!==order.cid});
list.push(order);if(list.length>50)list=list.slice(list.length-50);
return writeOrders(list)}
function dropOrder(cid){writeOrders(readOrders().filter(function(o){return o.cid!==cid}))}
function orderPayload(o){var p={items:o.items.map(function(i){
return i.name+' x'+i.qty}).join('; ').slice(0,1000),total:o.total,
name:o.name,phone:o.phone,address:o.address,note:o.note||'',cid:o.cid};
if(o._hp!=null)p._hp=o._hp;return p}
function postOrder(o){return fetch('/api/app/'+appMatch[1]+'/records/orders',{method:'POST',
headers:{'content-type':'application/json'},body:JSON.stringify(orderPayload(o))})
.then(function(r){if(!r.ok)throw 0})}
if(form)form.addEventListener('submit',function(e){e.preventDefault();
if(sending)return;
if(!cart.length){alert('Cart is empty');return}
var fd=new FormData(form),order={cid:'o'+Date.now().toString(36)+Math.random().toString(36).slice(2,8),
items:JSON.parse(JSON.stringify(cart)),
total:cart.reduce(function(a,i){return a+i.qty*i.price},0),
name:fd.get('name'),phone:fd.get('phone'),address:fd.get('address'),note:fd.get('note')||'',
savedAt:new Date().toISOString()};
if(fd.get('_hp')!=null)order._hp=fd.get('_hp');
var msg=form.querySelector('[data-checkout-msg]');
function done(t){if(msg)msg.textContent=t}
function clearCart(){cart=[];save();render();form.reset()}
var saved=persistOrder(order);
if(!appMatch){if(saved){clearCart();
done('Saved on this device — it has not been sent yet. Please call/WhatsApp to confirm your order.')}
else done('Could not save or send your order — your cart is still here. Please call/WhatsApp to place it.');return}
sending=true;
postOrder(order).then(function(){dropOrder(order.cid);clearCart();
done('Order received. We will call to confirm.')})
.catch(function(){if(saved){clearCart();
done('Saved on this device — it has not been sent yet. Please call/WhatsApp to confirm, or reopen this page when online and it will send automatically.')}
else done('Could not save or send your order — your cart is still here. Please try again or call/WhatsApp to place it.')})
.then(function(){sending=false})});
if(appMatch)readOrders().forEach(function(o){
postOrder(o).then(function(){dropOrder(o.cid)}).catch(function(){})});
render()})();</script>`;
}

export function formatEcommerceGuidance() {
  return [
    "ECOMMERCE RECIPE (original WAIS patterns — grid, PDP, cart drawer, checkout):",
    `Sections: ${ECOMMERCE.sections.split(",").join(" → ")}.`,
    'Grid: <div class="w-chips"><button class="w-chip" data-chip="all" aria-pressed="true">All</button>…category chips…</div><div class="w-shop-grid"><article class="w-product" data-product="category"><img src="supplied-or-stock-logged" alt="Product name"><div class="w-product-body"><span class="w-badge">Only if true: New/Bestseller</span><h3>Product</h3><p class="w-price"><s>Rs old</s>Rs price</p><button class="w-add" data-add data-id="slug" data-name="Product" data-price="1234">Add to cart</button></div></article>…</div>',
    'PDP (featured product): <section class="w-pdp"><div class="w-pdp-media"><img alt="…"></div><div><h2>Name</h2><p class="w-price">Rs …</p><p>Real description/sizes/material from brief</p><div class="w-qty">qty buttons</div> <button class="w-add" data-add …>Add to cart</button><p>Delivery/returns ONLY if supplied</p></div></section>',
    'Cart: header <button class="w-cart-btn" data-cart-open>Cart <span class="w-cart-count" data-cart-count>0</span></button> + <div class="w-drawer" data-open="false" role="dialog" aria-label="Cart"><div class="w-drawer-scrim" data-cart-close></div><aside class="w-drawer-panel"><button data-cart-close aria-label="Close cart">×</button><h2>Your cart</h2><p data-cart-empty>Cart is empty.</p><div data-cart-lines></div><div class="w-totals"><div><span>Subtotal</span><b data-cart-subtotal>Rs 0</b></div></div> checkout form below </aside></div>',
    'Checkout: <form class="w-checkout" data-checkout><label>Name<input name="name" required autocomplete="name"></label><label>Phone<input name="phone" required type="tel" autocomplete="tel"></label><label>Address<textarea name="address" required autocomplete="street-address"></textarea></label><label>Note (optional)<input name="note"></label><input type="hidden" name="_hp" value=""><button class="w-add" type="submit">Place order</button><p data-checkout-msg aria-live="polite"></p></form> — honeypot field per app-data contract when published.',
    "Honesty: prices/stock/discounts/delivery charges/return policy ONLY from brief; no fake strikethrough, ratings, countdowns or 'only 2 left'. Out of stock = disabled button 'Out of stock'. Currency from brief (default Rs). Tap targets ≥44px, Esc closes drawer, focus moves into drawer, reduced motion static. Cart and pending orders are stored per-shop in localStorage; a failed checkout really saves the order (auto-retried on next visit when published) before the cart is cleared, and if saving also fails the cart/form are kept and copy says so. Without JS products+prices+phone/WhatsApp order path must still be readable.",
    "Include ECOMMERCE CSS verbatim after WAIS component CSS, ECOMMERCE JS verbatim before </body>:",
    ecommerceCss(),
    ecommerceJs(),
  ].join("\n");
}
