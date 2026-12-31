// WAIS Studio — shell chrome: status line, render diffing, theme, palette, tilt.
import { $, current, esc, state } from "./state.js";
import { toast } from "./api.js";
import { localSubmissions, saveDraft } from "./composer.js";
import { renderDeferredForFocus } from "./load.js";
import { boardCounts } from "./missions.js";
import { activeTab, setActiveTab } from "./nav.js";
import { render } from "./render.js";

// ---- Butter-smooth UI (2026-12-27): theme, palette, status, diff render --
// Patterns: Claude calm, ChatGPT composer, Gemini status, Linear dim
// chrome, Raycast Cmd+K, Apple/Material labelled nav. Local only.
function setStatusLine(text, working = false) {
  const line = $("#statusLine"), t = $("#statusText");
  if (!line || !t) return;
  t.textContent = text; line.classList.toggle("working", Boolean(working));
}
function updateStatusLine() {
  if (!state) return;
  const c = boardCounts(); // same numbers as the board columns
  if (c.running) setStatusLine(`Working… ${c.running} task${c.running > 1 ? "s" : ""} running`, true);
  else if (c.verify) setStatusLine(`Done — ${c.verify} result${c.verify > 1 ? "s" : ""} waiting for your verify`);
  else if (c.blocked) setStatusLine(`${c.blocked} task${c.blocked > 1 ? "s" : ""} blocked — the card shows why, with recovery`);
  else setStatusLine("Ready");
}
// Diff-before-DOM-write: unchanged poll = zero DOM writes (no scroll jump,
// no selection loss). Signature excludes static catalogue payload.
let lastRenderSig = "";
function renderIfChanged() {
  // Signature = server ETag (content hash) + local UI inputs. Was
  // JSON.stringify(whole state) every changed poll — real CPU/battery
  // cost on a low-end phone with 200 missions. ETag changes exactly
  // when server content changes; filter/tab/submissions are local.
  const sig = (globalThis.__stateEtag || JSON.stringify(state || {})) + "|" + current + "|" + activeTab + "|" + ($("#boardFilter")?.value || "") + "|" + JSON.stringify(localSubmissions);
  if (sig === lastRenderSig && !$("#app").classList.contains("hidden")) { updateStatusLine(); return; }
  if (renderDeferredForFocus && document.activeElement?.closest?.("#board, #projects, #agentKeys, #previewModal")) return; // keep sig: next poll renders
  lastRenderSig = sig;
  if (document.hidden) render(); else requestAnimationFrame(() => render());
}
// Theme: system by default, manual toggle remembered on this device.
function applyTheme(t) {
  if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  else delete document.documentElement.dataset.theme;
}
try { applyTheme(localStorage.getItem("waisTheme") || ""); } catch {}
const themeBtn = $("#themeBtn");
if (themeBtn) themeBtn.onclick = () => {
  const darkNow = document.documentElement.dataset.theme === "dark"
    || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  const next = darkNow ? "light" : "dark";
  applyTheme(next);
  try { localStorage.setItem("waisTheme", next); } catch {}
  toast(next === "dark" ? "Dark theme" : "Light theme");
};
// Starter chips fill composer (never auto-send).
document.querySelectorAll("[data-starter]").forEach((b) => b.onclick = () => {
  const el = $("#missionObjective"); if (!el) return;
  el.value = b.dataset.starter; saveDraft(); el.focus();
  el.setSelectionRange(el.value.length, el.value.length);
});
// Command palette: local fuzzy, no network per keystroke (Raycast).
let paletteSel = 0, paletteItems = [];
function paletteAll() {
  return [
    { label: "Studio — give a task", hint: "section", run: () => { setActiveTab("work"); $("#missionObjective")?.focus(); } },
    { label: "New task", hint: "action", run: () => { setActiveTab("work"); $("#missionObjective")?.focus(); } },
    { label: "Projects", hint: "section", run: () => setActiveTab("projects") },
    { label: "Settings", hint: "section", run: () => setActiveTab("setup") },
    { label: "Toggle theme", hint: "action", run: () => themeBtn?.click() },
  ];
}
function fuzzy(q, text) {
  q = q.toLowerCase(); text = text.toLowerCase();
  if (!q) return true;
  let i = 0; for (const c of text) if (c === q[i]) i++;
  return i >= q.length;
}
function renderPalette() {
  const q = $("#paletteInput").value.trim();
  paletteItems = paletteAll().filter((x) => fuzzy(q, x.label + " " + x.hint)).slice(0, 12);
  paletteSel = Math.min(paletteSel, Math.max(0, paletteItems.length - 1));
  $("#paletteList").innerHTML = paletteItems.length
    ? paletteItems.map((x, i) => `<button type="button" class="palette-item ${i === paletteSel ? "sel" : ""}" data-pal="${i}" role="option" aria-selected="${i === paletteSel}">${esc(x.label)}<small>${esc(x.hint)}</small></button>`).join("")
    : '<p class="muted" style="padding:12px">No match</p>';
  document.querySelectorAll("[data-pal]").forEach((b) => b.onclick = () => runPalette(Number(b.dataset.pal)));
}
function openPalette() {
  const p = $("#palette"); if (!p) return;
  p.classList.remove("hidden"); requestAnimationFrame(() => p.classList.add("open"));
  paletteSel = 0; $("#paletteInput").value = ""; renderPalette(); $("#paletteInput").focus();
}
function closePalette() {
  const p = $("#palette"); if (!p) return;
  p.classList.remove("open"); setTimeout(() => p.classList.add("hidden"), 160);
}
function runPalette(i) { const item = paletteItems[i]; closePalette(); if (item) item.run(); }
const paletteBtn = $("#paletteBtn"); if (paletteBtn) paletteBtn.onclick = openPalette;
const paletteEl = $("#palette");
if (paletteEl) {
  paletteEl.addEventListener("click", (e) => { if (e.target === paletteEl) closePalette(); });
  $("#paletteInput").addEventListener("input", () => { paletteSel = 0; renderPalette(); });
  $("#paletteInput").addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); paletteSel = Math.min(paletteSel + 1, paletteItems.length - 1); renderPalette(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); paletteSel = Math.max(paletteSel - 1, 0); renderPalette(); }
    else if (e.key === "Enter") { e.preventDefault(); runPalette(paletteSel); }
    else if (e.key === "Escape") closePalette();
  });
}
document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openPalette(); }
});
// Latest pill: never yank scroll while reading; offer jump instead.
let scrollTick = false;
window.addEventListener("scroll", () => {
  if (scrollTick) return; scrollTick = true;
  requestAnimationFrame(() => {
    scrollTick = false;
    const btn = $("#latestBtn"); if (!btn) return;
    const away = document.documentElement.scrollHeight - (scrollY + innerHeight);
    btn.classList.toggle("show", away > 700 && activeTab === "work");
  });
}, { passive: true });
const latestBtn = $("#latestBtn");
if (latestBtn) latestBtn.onclick = () => scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });

// ---- 3D tilt + hero parallax (transform only, rAF-throttled) ----
// Disabled on touch and reduced-motion; hover-capable pointers only.
(function initTilt3d() {
  const fine = window.matchMedia("(hover:hover) and (pointer:fine)");
  const reduced = window.matchMedia("(prefers-reduced-motion:reduce)");
  if (!fine.matches || reduced.matches) return;
  let raf = 0, target = null, lastEvent = null;
  const apply = () => {
    raf = 0;
    if (!target || !lastEvent) return;
    const r = target.getBoundingClientRect();
    const x = (lastEvent.clientX - r.left) / r.width - .5;
    const y = (lastEvent.clientY - r.top) / r.height - .5;
    target.style.transform = `perspective(900px) rotateX(${(-y * 5).toFixed(2)}deg) rotateY(${(x * 6).toFixed(2)}deg) translateY(-2px)`;
  };
  document.addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse" && e.pointerType !== "pen") return;
    const card = e.target.closest?.(".tilt-card");
    if (target && target !== card) { target.classList.remove("tilting"); target.style.transform = ""; }
    target = card || null; lastEvent = e;
    if (target) { target.classList.add("tilting"); if (!raf) raf = requestAnimationFrame(apply); }
    const hero = document.querySelector(".simple-hero");
    if (hero && !document.hidden) {
      hero.style.setProperty("--par-x", `${((e.clientX / innerWidth) - .5) * 14}px`);
      hero.style.setProperty("--par-y", `${((e.clientY / innerHeight) - .5) * 10}px`);
    }
  }, { passive: true });
  document.addEventListener("pointerleave", () => {
    if (target) { target.classList.remove("tilting"); target.style.transform = ""; target = null; }
  }, true);
})();

export { renderIfChanged, setStatusLine, updateStatusLine };
