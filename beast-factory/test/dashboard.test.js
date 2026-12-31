// Premium dashboard recipe: detection, SVG charts, wiring, gates.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DASHBOARD, wantsDashboard, sparklineSvg, areaChartSvg, barChartSvg,
  donutSvg, dashboardCss, dashboardJs, formatDashboardGuidance,
  selectDesign, formatDesignGuidance } from "../modules/templates/backend.js";
import { uiQualityGate } from "../modules/orchestration/ui-gate.js";
import { antiSlopGate } from "../modules/orchestration/anti-slop-gate.js";

test("dashboard: triggers on dashboard/crm/orders, not plain local", () => {
  for (const s of ["orders dashboard for bakery", "admin panel CRM",
    "analytics dashboard revenue report", "inventory crud app"])
    assert.equal(wantsDashboard(s), true, s);
  assert.equal(wantsDashboard("Noor Coffee menu landing page"), false);
  assert.equal(DASHBOARD.sections.split(",")[0], "sidebar");
});

test("charts: pure SVG, escaped labels, degenerate input safe", () => {
  assert.match(sparklineSvg([3, 5, 4, 8]), /polyline/);
  assert.equal(sparklineSvg([5]), ""); assert.equal(areaChartSvg([]), "");
  assert.equal(donutSvg([0, 0]), "");
  const area = areaChartSvg([10, 30, 20], ["Mon", "<b>Tue</b>", "Wed"]);
  assert.match(area, /w-chart-area/); assert.doesNotMatch(area, /<b>Tue/);
  assert.match(area, /&lt;b&gt;/);
  assert.match(barChartSvg([4, 9], ["A", "B"]), /w-chart-bar/);
  const donut = donutSvg([50, 30, 20]);
  assert.equal((donut.match(/w-donut-seg/g) || []).length, 3);
  assert.doesNotMatch(area + donut, /canvas|https?:\/\//i);
});

test("css/js: dark mode, pills, table, search/sort/cmdk, reduced motion", () => {
  const css = dashboardCss(), js = dashboardJs();
  for (const re of [/prefers-color-scheme:dark/, /tabular-nums/, /w-pill\[data-status="done"\]/,
    /w-table/, /w-skel/, /prefers-reduced-motion/, /max-width:860px/])
    assert.match(css, re);
  assert.doesNotMatch(css, /purple|violet|indigo/i);
  assert.match(js, /data-dash-search/); assert.match(js, /data-dash-sort/);
  assert.match(js, /ctrlKey/);
  assert.match(formatDashboardGuidance(), /Sample data/);
});

test("wiring: dashboard stands alone, no effects/hero/showcase", () => {
  const sel = selectDesign("premium orders dashboard with charts and table");
  assert.equal(sel.dashboard, true); assert.deepEqual(sel.effects, []);
  assert.equal(sel.showcase, false); assert.equal(sel.heroObject, false);
  const guide = formatDesignGuidance(sel);
  assert.match(guide, /PREMIUM DASHBOARD RECIPE/);
  assert.doesNotMatch(guide, /PREMIUM EFFECTS|SHOWCASE STAGE|HERO-OBJECT/);
  const plain = formatDesignGuidance(selectDesign("Noor Coffee landing page menu"));
  assert.doesNotMatch(plain, /PREMIUM DASHBOARD/);
});

test("sample dashboard page passes UI + anti-slop gates", () => {
  const rows = [["#1042", "Ali Raza", "new", "New", "Rs 2,450"],
    ["#1041", "Sara Khan", "done", "Done", "Rs 1,890"],
    ["#1040", "Usman Tariq", "seen", "Seen", "Rs 3,120"]]
    .map(([id, n, st, label, total]) =>
      `<tr data-dash-row><td>${id}</td><td>${n}</td><td><span class="w-pill" data-status="${st}">${label}</span></td><td class="w-num">${total}</td></tr>`).join("");
  const page = `<!DOCTYPE html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Orders Dashboard</title><style>body{font-family:system-ui;margin:0}
section{transition:opacity .3s ease}@media(max-width:760px){.w-main{padding:16px}}
${dashboardCss()}</style></head><body><div class="w-dash">
<nav class="w-side" aria-label="Dashboard"><a href="#overview" aria-current="page">Overview</a>
<a href="#orders">Orders</a><a href="#customers">Customers</a><a href="#settings">Settings</a></nav>
<main class="w-main" id="overview">
<div class="w-topbar"><h1>Overview</h1>
<label>Search orders <input type="search" data-dash-search placeholder="Name or order no"></label>
<button class="w-cmdk" type="button">Search <kbd>Ctrl K</kbd></button></div>
<p>Sample data — connect real records to replace these numbers.</p>
<section class="w-kpis" aria-label="Key numbers">
<article class="w-kpi"><p class="w-kpi-label">Revenue</p><p class="w-kpi-value">Rs 7,460</p>
<p><span class="w-delta" data-dir="up">▲ 12.4%</span> vs last week</p>${sparklineSvg([4, 6, 5, 8, 7, 9])}</article>
<article class="w-kpi"><p class="w-kpi-label">Orders</p><p class="w-kpi-value">3</p>
<p><span class="w-delta" data-dir="up">▲ 1</span> today</p>${sparklineSvg([1, 2, 2, 3])}</article>
<article class="w-kpi"><p class="w-kpi-label">Pending</p><p class="w-kpi-value">2</p>
<p><span class="w-delta" data-dir="down">▼ 1</span> cleared</p>${sparklineSvg([3, 3, 2, 2])}</article></section>
<div class="w-grid"><section class="w-card"><h2>Revenue</h2><p class="w-card-sub">Last 7 days, rupees</p>
${areaChartSvg([1200, 1800, 1500, 2400, 2100, 2900, 7460], ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"])}</section>
<section class="w-card"><h2>By status</h2><p class="w-card-sub">Share of orders</p>
${donutSvg([1, 1, 1])}<ul><li>New — 1</li><li>Seen — 1</li><li>Done — 1</li></ul></section></div>
<section id="orders"><div class="w-table-wrap"><table class="w-table"><caption>Recent orders</caption>
<thead><tr><th scope="col" data-dash-sort>Order</th><th scope="col">Customer</th>
<th scope="col">Status</th><th scope="col" class="w-num">Total</th></tr></thead>
<tbody>${rows}</tbody></table></div>
<div class="w-empty"><p>No archived orders yet.</p><a href="#orders">View recent orders</a></div></section>
<section id="customers"><h2>Customers</h2><p>Three customers this week, repeat rate tracked from real records.</p></section>
<section id="settings"><h2>Settings</h2><p>Shop hours Mon–Sat 9am–9pm. Call 0300-1234567 for support.</p></section>
</main></div><footer><p>WAIS Dashboard — sample data</p></footer>${dashboardJs()}</body></html>`;
  const artifacts = [{ name: "index.html", owner: "code", content: page }];
  const ui = uiQualityGate(artifacts, "orders dashboard");
  assert.equal(ui.ok, true, JSON.stringify(ui.findings));
  const slop = antiSlopGate(artifacts, "orders dashboard");
  assert.equal(slop.ok, true, JSON.stringify(slop.findings));
});
