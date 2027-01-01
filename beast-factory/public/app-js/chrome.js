// Awais Codex — shell chrome: status line, render diffing, theme, palette, tilt.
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
  line.setAttribute("aria-busy", String(Boolean(working)));
}
function updateStatusLine() {
  if (!state) return;
  const c = boardCounts(); // same numbers as the board columns
  if (state.server?.storageDegraded) { setStatusLine("Storage problem — new work pauses until storage is back"); return; }
  if (c.approval) setStatusLine(`${c.approval} task${c.approval > 1 ? "s" : ""} waiting for your approval${c.blocked ? ` · ${c.blocked} blocked` : ""}${c.running ? ` · ${c.running} running` : ""}`);
  else if (c.running) setStatusLine(`Working — ${c.running} task${c.running > 1 ? "s" : ""} running${c.blocked ? ` · ${c.blocked} blocked` : ""}`, true);
  else if (c.verify) setStatusLine(`${c.verify} result${c.verify > 1 ? "s" : ""} ready — waiting for your verification`);
  else if (c.blocked) setStatusLine(`${c.blocked} task${c.blocked > 1 ? "s" : ""} blocked — open the card to see why and how to recover`);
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
  const dark = document.documentElement.dataset.theme === "dark"
    || (!document.documentElement.dataset.theme
      && matchMedia("(prefers-color-scheme: dark)").matches);
  document.querySelector('meta[name="theme-color"]')
    ?.setAttribute("content", dark ? "#0A0F1A" : "#FFFFFF");
  $("#themeBtn")?.setAttribute("aria-pressed", String(dark));
}
try { applyTheme(localStorage.getItem("waisTheme") || ""); } catch {}
const themeBtn = $("#themeBtn");
applyTheme(document.documentElement.dataset.theme || ""); // sync meta/aria-pressed now the button exists
if (themeBtn) themeBtn.onclick = () => {
  const darkNow = document.documentElement.dataset.theme === "dark"
    || (!document.documentElement.dataset.theme && matchMedia("(prefers-color-scheme: dark)").matches);
  const next = darkNow ? "light" : "dark";
  applyTheme(next);
  try { localStorage.setItem("waisTheme", next); } catch {}
  themeBtn.setAttribute("aria-label", next === "dark" ? "Switch to light theme" : "Switch to dark theme");
  themeBtn.title = next === "dark" ? "Switch to light theme" : "Switch to dark theme";
  toast(next === "dark" ? "Dark theme on" : "Light theme on");
};
// Starter chips fill composer (never auto-send).
document.querySelectorAll("[data-starter]").forEach((b) => {
  b.title = "Fills the composer — nothing sends until you press Send";
  b.onclick = () => {
    const el = $("#missionObjective"); if (!el) return;
    if (el.value.trim() && el.value !== b.dataset.starter
        && !confirm("Replace your current draft with this starter task?")) return;
    el.value = b.dataset.starter; saveDraft(); el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  };
});
// Command palette: local fuzzy, no network per keystroke (Raycast).
let paletteSel = 0, paletteItems = [];
function paletteAll() {
  return [
    { label: "Studio — give a task", hint: "Section", run: () => { setActiveTab("work"); $("#missionObjective")?.focus(); } },
    { label: "New task", hint: "Action", run: () => { setActiveTab("work"); $("#missionObjective")?.focus(); } },
    { label: "Projects — client work", hint: "Section", run: () => setActiveTab("projects") },
    { label: "Settings — API keys", hint: "Section", run: () => setActiveTab("setup") },
    { label: "Toggle light / dark theme", hint: "Action", run: () => themeBtn?.click() },
  ];
}
function fuzzy(q, text) {
  q = q.toLowerCase(); text = text.toLowerCase();
  if (!q) return true;
  let i = 0; for (const c of text) if (c === q[i]) i++;
  return i >= q.length;
}
function renderPalette() {
  const input = $("#paletteInput"), list = $("#paletteList");
  if (!input || !list) return;
  const q = input.value.trim();
  paletteItems = paletteAll().filter((x) => fuzzy(q, x.label + " " + x.hint)).slice(0, 12);
  paletteSel = Math.min(paletteSel, Math.max(0, paletteItems.length - 1));
  list.innerHTML = paletteItems.length
    ? paletteItems.map((x, i) => `<button type="button" tabindex="-1" id="pal-opt-${i}" class="palette-item${i === paletteSel ? " sel" : ""}" data-pal="${i}" role="option" aria-selected="${i === paletteSel}" aria-label="${esc(x.label)}, ${esc(x.hint)}"><span>${esc(x.label)}</span><small aria-hidden="true">${esc(x.hint)}</small></button>`).join("")
    : '<p class="muted" role="status">No matches — try “Studio”, “Projects”, or “Settings”.</p>';
  if (paletteItems.length) input.setAttribute("aria-activedescendant", `pal-opt-${paletteSel}`);
  else input.removeAttribute("aria-activedescendant");
  document.querySelectorAll("[data-pal]").forEach((b) => b.onclick = () => runPalette(Number(b.dataset.pal)));
}
let paletteCloseTimer = null, paletteReturnFocus = null;
function openPalette() {
  if (!state) return; // no command palette over the login screen
  const p = $("#palette"); if (!p) return;
  clearTimeout(paletteCloseTimer); // a pending close must not hide a reopened palette
  if (p.classList.contains("hidden")) paletteReturnFocus = document.activeElement;
  p.classList.remove("hidden"); requestAnimationFrame(() => p.classList.add("open"));
  paletteBtn?.setAttribute("aria-expanded", "true");
  $("#paletteInput")?.setAttribute("aria-expanded", "true");
  paletteSel = 0;
  const input = $("#paletteInput");
  if (input) { input.value = ""; renderPalette(); input.focus(); }
}
function closePalette() {
  const p = $("#palette"); if (!p) return;
  p.classList.remove("open");
  clearTimeout(paletteCloseTimer);
  paletteCloseTimer = setTimeout(() => p.classList.add("hidden"), 160);
  paletteBtn?.setAttribute("aria-expanded", "false");
  $("#paletteInput")?.setAttribute("aria-expanded", "false");
  // Restore focus to the opener (unless a palette action already moved it).
  if (paletteReturnFocus?.isConnected && document.activeElement?.closest?.("#palette")) {
    paletteReturnFocus.focus?.();
  }
  paletteReturnFocus = null;
}
function runPalette(i) { const item = paletteItems[i]; closePalette(); if (item) item.run(); }
// Logout/expiry: palette closes at once and the render signature resets,
// so the cleared board really re-renders after the next login.
document.addEventListener("wais:logout", () => {
  lastRenderSig = ""; paletteItems = [];
  const p = $("#palette"); if (p) { p.classList.remove("open"); p.classList.add("hidden"); }
  $("#paletteBtn")?.setAttribute("aria-expanded", "false");
});
const paletteBtn = $("#paletteBtn");
if (paletteBtn) { paletteBtn.setAttribute("aria-haspopup", "dialog"); paletteBtn.setAttribute("aria-expanded", "false"); paletteBtn.onclick = openPalette; }
const paletteEl = $("#palette");
if (paletteEl) {
  paletteEl.addEventListener("click", (e) => { if (e.target === paletteEl) closePalette(); });
  paletteEl.addEventListener("keydown", (e) => { if (e.key === "Escape") closePalette(); });
  const paletteInput = $("#paletteInput");
  if (paletteInput) {
    paletteInput.setAttribute("role", "combobox");
    paletteInput.setAttribute("aria-expanded", "false");
    paletteInput.setAttribute("aria-controls", "paletteList");
    paletteInput.setAttribute("aria-autocomplete", "list");
  }
  paletteInput?.addEventListener("input", () => { paletteSel = 0; renderPalette(); });
  paletteInput?.addEventListener("keydown", (e) => {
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
if (latestBtn) { latestBtn.setAttribute("aria-label", "Jump to the latest update"); latestBtn.onclick = () => scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" }); }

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

// ---- Modal focus trap + focus restore (all aria-modal dialogs) ----
// Palette/preview/repo panels claim aria-modal but Tab used to walk
// straight out into the page behind them, and closing dropped focus
// to <body>. One generic trap covers every current/future dialog
// without each module re-implementing it. (Focus inside the preview
// iframe is the iframe's own document and cannot be trapped here.)
const modalReturnFocus = new WeakMap();
function visibleModal() {
  return [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')]
    .find((d) => !d.classList.contains("hidden")) || null;
}
function modalFocusables(d) {
  return [...d.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), select:not([disabled]),'
    + ' textarea:not([disabled]), a[href], iframe, [tabindex]:not([tabindex="-1"])')]
    .filter((el) => el.offsetParent !== null || el === document.activeElement);
}
document.addEventListener("keydown", (e) => {
  if (e.key !== "Tab") return;
  const d = visibleModal();
  if (!d) return;
  const items = modalFocusables(d);
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && (document.activeElement === first || !d.contains(document.activeElement))) {
    e.preventDefault(); last.focus();
  } else if (!e.shiftKey && (document.activeElement === last || !d.contains(document.activeElement))) {
    e.preventDefault(); first.focus();
  }
}, true);
// Remember the opener when a dialog appears; restore focus when it
// hides and focus would otherwise be lost inside the hidden dialog.
if (typeof MutationObserver === "function") {
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      const d = r.target;
      if (!d.classList.contains("hidden")) {
        if (!d.contains(document.activeElement)) {
          modalReturnFocus.set(d, document.activeElement);
        }
      } else {
        const back = modalReturnFocus.get(d);
        modalReturnFocus.delete(d);
        if (back?.isConnected && d.contains(document.activeElement)) back.focus?.();
      }
    }
  });
  document.querySelectorAll('[role="dialog"][aria-modal="true"]')
    .forEach((d) => mo.observe(d, { attributes: true, attributeFilter: ["class"] }));
}

// ---- Tab pattern completion (nav.js owns switching; this adds the
// ARIA wiring + keyboard pattern around it) ----
function syncTabPattern() {
  document.querySelectorAll("#mobileNav [data-tab]").forEach((b) => {
    const name = b.dataset.tab;
    b.id = `tab-${name}`;
    b.setAttribute("aria-controls", `panel-${name}`);
    // Roving tabindex: only the selected tab is in the Tab order.
    b.tabIndex = b.getAttribute("aria-selected") === "true" ? 0 : -1;
  });
  document.querySelectorAll("[data-panel]").forEach((panel) => {
    panel.id = `panel-${panel.dataset.panel}`;
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", `tab-${panel.dataset.panel}`);
    panel.tabIndex = 0;
  });
}
syncTabPattern();
document.querySelector("#mobileNav")?.addEventListener("click", () => {
  requestAnimationFrame(syncTabPattern); // after nav.js updates aria-selected
});
document.querySelector("#mobileNav")?.addEventListener("keydown", (e) => {
  const tabs = [...document.querySelectorAll("#mobileNav [data-tab]")];
  const i = tabs.indexOf(document.activeElement);
  if (i < 0) return;
  let next = null;
  if (e.key === "ArrowRight" || e.key === "ArrowDown") next = tabs[(i + 1) % tabs.length];
  else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = tabs[(i - 1 + tabs.length) % tabs.length];
  else if (e.key === "Home") next = tabs[0];
  else if (e.key === "End") next = tabs[tabs.length - 1];
  if (!next) return;
  e.preventDefault();
  next.click(); // nav.js switching + aria-selected
  syncTabPattern();
  next.focus();
});

export { renderIfChanged, setStatusLine, updateStatusLine };
