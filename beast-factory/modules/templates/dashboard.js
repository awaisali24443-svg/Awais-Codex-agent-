// WAIS premium dashboard recipe — ORIGINAL implementation of patterns
// studied from best-in-class product dashboards (Stripe/Linear class):
// quiet neutral surface, one accent, hairline borders, tabular numbers,
// KPI cards with delta + sparkline, SVG charts, dense scannable tables,
// status pills, command-palette hint, empty/loading states.
// Patterns only — no code, assets, logos or design copied. CSS/SVG only,
// no chart library, no canvas. Calm motion; reduced-motion static.

export const DASHBOARD = {
  id: "dashboard-premium",
  palette: { bg: "#f6f7f9", surface: "#ffffff", ink: "#171a21", muted: "#5b6472",
    line: "#e3e6ec", accent: "#2456d6", accentInk: "#ffffff",
    good: "#117a4c", bad: "#c62f3b", warn: "#9a6206" },
  dark: { bg: "#0c0e12", surface: "#14171d", ink: "#eceef2", muted: "#9aa3b2",
    line: "#232833", accent: "#6f9bff", accentInk: "#0a1633",
    good: "#3ecf8e", bad: "#ff7a85", warn: "#f5c15c" },
  sections: "sidebar,topbar,kpi-row,chart-card,table-card,activity",
};
const WANTS = /\b(dashboard|admin panel|crm|analytics|inventory|crud|back ?office|control panel)\b|\b(orders?|bookings?|appointments?|leads?|sales|revenue)\b[^.]{0,40}\b(dashboard|panel|management|tracker|report)\b/i;
export const wantsDashboard = (text = "") => WANTS.test(String(text));

const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const nums = (v) => (Array.isArray(v) ? v : []).map(Number).filter(Number.isFinite);

// Pure SVG chart builders (server/model can inline the output verbatim).
export function sparklineSvg(values, { w = 120, h = 36, stroke = "currentColor" } = {}) {
  const v = nums(values); if (v.length < 2) return "";
  const min = Math.min(...v), max = Math.max(...v), span = max - min || 1;
  const pts = v.map((n, i) => `${(i / (v.length - 1) * w).toFixed(1)},${(h - 3 - (n - min) / span * (h - 6)).toFixed(1)}`);
  return `<svg class="w-spark" viewBox="0 0 ${w} ${h}" role="img" aria-label="Trend ${esc(v[0])} to ${esc(v[v.length - 1])}"><polyline points="${pts.join(" ")}" fill="none" stroke="${esc(stroke)}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}
export function areaChartSvg(values, labels = [], { w = 640, h = 220 } = {}) {
  const v = nums(values); if (v.length < 2) return "";
  const max = Math.max(...v) || 1, pad = 8;
  const xy = v.map((n, i) => [pad + i / (v.length - 1) * (w - pad * 2), h - 24 - n / max * (h - 48)]);
  const line = xy.map((p) => p.map((n) => n.toFixed(1)).join(",")).join(" ");
  const grid = [0.25, 0.5, 0.75, 1].map((f) => { const y = (h - 24 - f * (h - 48)).toFixed(1);
    return `<line x1="${pad}" x2="${w - pad}" y1="${y}" y2="${y}" class="w-chart-grid"/>`; }).join("");
  const ticks = labels.slice(0, v.length).map((l, i) =>
    `<text x="${xy[i][0].toFixed(1)}" y="${h - 6}" class="w-chart-tick" text-anchor="middle">${esc(l)}</text>`).join("");
  return `<svg class="w-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Chart, peak ${esc(max)}">${grid}<polygon points="${pad},${h - 24} ${line} ${w - pad},${h - 24}" class="w-chart-area"/><polyline points="${line}" class="w-chart-line"/>${ticks}</svg>`;
}
export function barChartSvg(values, labels = [], { w = 640, h = 220 } = {}) {
  const v = nums(values); if (!v.length) return "";
  const max = Math.max(...v) || 1, slot = w / v.length, bw = Math.min(44, slot * 0.58);
  const bars = v.map((n, i) => { const bh = Math.max(2, n / max * (h - 48));
    return `<rect x="${(i * slot + (slot - bw) / 2).toFixed(1)}" y="${(h - 24 - bh).toFixed(1)}" width="${bw.toFixed(1)}" height="${bh.toFixed(1)}" rx="4" class="w-chart-bar"/><text x="${(i * slot + slot / 2).toFixed(1)}" y="${h - 6}" class="w-chart-tick" text-anchor="middle">${esc(labels[i] ?? "")}</text>`; }).join("");
  return `<svg class="w-chart" viewBox="0 0 ${w} ${h}" role="img" aria-label="Bar chart, peak ${esc(max)}">${bars}</svg>`;
}
export function donutSvg(parts, { size = 180 } = {}) {
  const v = nums(parts); const total = v.reduce((a, b) => a + b, 0); if (!total) return "";
  const r = size / 2 - 14, c = 2 * Math.PI * r; let off = 0;
  const segs = v.map((n, i) => { const len = n / total * c;
    const s = `<circle cx="${size / 2}" cy="${size / 2}" r="${r}" class="w-donut-seg" data-seg="${i % 5}" stroke-dasharray="${len.toFixed(1)} ${(c - len).toFixed(1)}" stroke-dashoffset="${(-off).toFixed(1)}"/>`;
    off += len; return s; }).join("");
  return `<svg class="w-donut" viewBox="0 0 ${size} ${size}" role="img" aria-label="Share chart, total ${esc(total)}">${segs}</svg>`;
}

export function dashboardCss() {
  const p = DASHBOARD.palette, d = DASHBOARD.dark;
  return `:root{--bg:${p.bg};--surface:${p.surface};--ink:${p.ink};--muted:${p.muted};--line:${p.line};--accent:${p.accent};--accent-ink:${p.accentInk};--good:${p.good};--bad:${p.bad};--warn:${p.warn}}
@media(prefers-color-scheme:dark){:root{--bg:${d.bg};--surface:${d.surface};--ink:${d.ink};--muted:${d.muted};--line:${d.line};--accent:${d.accent};--accent-ink:${d.accentInk};--good:${d.good};--bad:${d.bad};--warn:${d.warn}}}
body{background:var(--bg);color:var(--ink);font-variant-numeric:tabular-nums}
.w-dash{display:grid;grid-template-columns:232px 1fr;min-height:100svh}
.w-side{background:var(--surface);border-right:1px solid var(--line);padding:20px 14px;display:flex;flex-direction:column;gap:4px}
.w-side a{display:flex;gap:10px;align-items:center;min-height:40px;padding:8px 10px;border-radius:8px;color:var(--muted);text-decoration:none;font-size:.92rem}
.w-side a:hover{background:var(--bg);color:var(--ink)}
.w-side a[aria-current="page"]{background:color-mix(in srgb,var(--accent) 10%,transparent);color:var(--accent);font-weight:650}
.w-main{padding:22px clamp(16px,3vw,36px) 48px;min-width:0}
.w-topbar{display:flex;flex-wrap:wrap;gap:14px;align-items:center;justify-content:space-between;margin-bottom:20px}
.w-topbar h1{font-size:1.45rem;letter-spacing:-.02em;margin:0}
.w-cmdk{display:inline-flex;gap:8px;align-items:center;min-height:40px;padding:8px 12px;border:1px solid var(--line);border-radius:9px;background:var(--surface);color:var(--muted);font-size:.88rem;cursor:pointer}
.w-cmdk kbd{font-family:ui-monospace,Menlo,monospace;font-size:.72rem;border:1px solid var(--line);border-bottom-width:2px;border-radius:5px;padding:1px 5px}
.w-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:14px;margin-bottom:14px}
.w-kpi,.w-card{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:18px}
.w-kpi:hover,.w-card:hover{border-color:color-mix(in srgb,var(--ink) 22%,transparent)}
.w-kpi-label{font-size:.78rem;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);margin:0 0 6px}
.w-kpi-value{font-size:1.9rem;font-weight:720;letter-spacing:-.03em;line-height:1.05;margin:0}
.w-delta{font-size:.84rem;font-weight:650}.w-delta[data-dir="up"]{color:var(--good)}.w-delta[data-dir="down"]{color:var(--bad)}
.w-spark{width:100%;height:36px;color:var(--accent);margin-top:10px}
.w-grid{display:grid;grid-template-columns:1.7fr 1fr;gap:14px;margin-bottom:14px}
.w-card h2{font-size:1rem;margin:0 0 4px}.w-card-sub{color:var(--muted);font-size:.86rem;margin:0 0 14px}
.w-chart{width:100%;height:auto;display:block}
.w-chart-grid{stroke:var(--line);stroke-width:1}
.w-chart-area{fill:color-mix(in srgb,var(--accent) 14%,transparent)}
.w-chart-line{fill:none;stroke:var(--accent);stroke-width:2.5;stroke-linejoin:round;stroke-linecap:round}
.w-chart-bar{fill:var(--accent)}.w-chart-bar:hover{opacity:.78}
.w-chart-tick{fill:var(--muted);font-size:11px}
.w-donut{width:min(180px,60%);height:auto;display:block;margin-inline:auto;transform:rotate(-90deg)}
.w-donut-seg{fill:none;stroke-width:22}
.w-donut-seg[data-seg="0"]{stroke:var(--accent)}.w-donut-seg[data-seg="1"]{stroke:var(--good)}
.w-donut-seg[data-seg="2"]{stroke:var(--warn)}.w-donut-seg[data-seg="3"]{stroke:var(--bad)}
.w-donut-seg[data-seg="4"]{stroke:var(--muted)}
.w-table-wrap{overflow-x:auto;border:1px solid var(--line);border-radius:14px;background:var(--surface)}
.w-table{width:100%;border-collapse:collapse;font-size:.92rem;min-width:620px}
.w-table caption{text-align:left;font-weight:700;padding:16px 18px 6px}
.w-table th{font-size:.74rem;letter-spacing:.08em;text-transform:uppercase;color:var(--muted);text-align:left;padding:10px 18px;border-bottom:1px solid var(--line)}
.w-table td{padding:13px 18px;border-bottom:1px solid var(--line);vertical-align:middle}
.w-table tbody tr:hover{background:var(--bg)}
.w-table .w-num{text-align:right}
.w-pill{display:inline-flex;align-items:center;gap:6px;padding:3px 10px;border-radius:999px;font-size:.78rem;font-weight:650;border:1px solid var(--line)}
.w-pill::before{content:"";width:7px;height:7px;border-radius:50%;background:currentColor}
.w-pill[data-status="new"]{color:var(--accent)}.w-pill[data-status="done"]{color:var(--good)}
.w-pill[data-status="seen"]{color:var(--warn)}.w-pill[data-status="cancelled"]{color:var(--bad)}
.w-empty{padding:44px 20px;text-align:center;color:var(--muted)}
.w-skel{border-radius:8px;background:linear-gradient(90deg,var(--line),var(--bg),var(--line));background-size:200% 100%;animation:w-shimmer 1.4s infinite;min-height:16px}
@keyframes w-shimmer{to{background-position:-200% 0}}
a:focus-visible,button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
@media(max-width:860px){.w-dash{grid-template-columns:1fr}.w-side{flex-direction:row;overflow-x:auto;border-right:0;border-bottom:1px solid var(--line)}.w-grid{grid-template-columns:1fr}}
@media(prefers-reduced-motion:reduce){.w-skel{animation:none}}`;
}

export function dashboardJs() {
  return `<script>(function(){var q=document.querySelector('[data-dash-search]'),
rows=[].slice.call(document.querySelectorAll('[data-dash-row]'));
if(q&&rows.length)q.addEventListener('input',function(){var t=q.value.toLowerCase();
rows.forEach(function(r){r.hidden=t&&r.textContent.toLowerCase().indexOf(t)===-1})});
document.addEventListener('keydown',function(e){if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'&&q){e.preventDefault();q.focus()}});
document.querySelectorAll('[data-dash-sort]').forEach(function(th){th.addEventListener('click',function(){
var i=[].indexOf.call(th.parentNode.children,th),body=th.closest('table').tBodies[0],
dir=th.dataset.dashSort==='asc'?-1:1;th.dataset.dashSort=dir===1?'asc':'desc';
[].slice.call(body.rows).sort(function(a,b){var x=a.cells[i].textContent.trim(),y=b.cells[i].textContent.trim(),
nx=parseFloat(x.replace(/[^0-9.-]/g,'')),ny=parseFloat(y.replace(/[^0-9.-]/g,''));
return dir*(isFinite(nx)&&isFinite(ny)?nx-ny:x.localeCompare(y))}).forEach(function(r){body.appendChild(r)})})})})();</script>`;
}

export function formatDashboardGuidance() {
  return [
    "PREMIUM DASHBOARD RECIPE (Stripe/Linear-class patterns, original WAIS implementation — copy nobody's code/assets/logos):",
    "Quiet neutral surface, hairline borders, ONE accent, tabular numbers, calm motion. No hero, no gradients-as-decoration, no emoji headings, no purple-blue gradient. Structure:",
    '<div class="w-dash"><nav class="w-side" aria-label="Dashboard"><a href="#overview" aria-current="page">Overview</a><a href="#orders">Orders</a><a href="#customers">Customers</a><a href="#settings">Settings</a></nav><main class="w-main">',
    '<div class="w-topbar"><h1>Overview</h1><button class="w-cmdk" type="button">Search… <kbd>Ctrl K</kbd></button></div>',
    '<section class="w-kpis" aria-label="Key numbers"> 3–4 KPI cards: <article class="w-kpi"><p class="w-kpi-label">Revenue</p><p class="w-kpi-value">Rs 128,400</p><p><span class="w-delta" data-dir="up">▲ 12.4%</span> <span>vs last week</span></p> + inline sparkline SVG </article></section>',
    '<div class="w-grid"><section class="w-card"><h2>Revenue</h2><p class="w-card-sub">Last 7 days</p> area/bar chart inline SVG with gridlines + day ticks </section><section class="w-card"><h2>By status</h2><p class="w-card-sub">Share of orders</p> donut SVG + legend list with counts </section></div>',
    '<div class="w-table-wrap"><table class="w-table"><caption>Recent orders</caption><thead><tr><th scope="col" data-dash-sort>Order</th><th scope="col">Customer</th><th scope="col">Status</th><th scope="col" class="w-num">Total</th></tr></thead><tbody><tr data-dash-row><td>#1042</td><td>Name</td><td><span class="w-pill" data-status="new">New</span></td><td class="w-num">Rs 2,450</td></tr></tbody></table></div>',
    "Search input labelled (data-dash-search) filters rows; sortable headers; status pills new/seen/done/cancelled; empty state (.w-empty, one line + one action) and loading skeletons (.w-skel) included in markup patterns. Sidebar collapses to top row ≤860px; table scrolls inside its card, page never scrolls sideways at 390px.",
    "Data honesty: real records from the brief/backend only; demo numbers must be labelled 'Sample data' visibly — never present invented revenue/customers as real. Currency + totals computed consistently (KPI = table sum where both shown).",
    "Include DASHBOARD CSS verbatim after WAIS component CSS, DASHBOARD JS verbatim before </body>:",
    dashboardCss(),
    dashboardJs(),
  ].join("\n");
}
