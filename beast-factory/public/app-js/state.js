// WAIS Studio — shared state, routing primitives, DOM/text helpers.

// WAIS Studio clean front (2026-12-28): greeting + one composer + result
// stream, minimal nav (Studio / Projects / Settings). Every task is
// submitted to Main Office; the backend plans and routes it. Legacy
// #/factory/<slug> links land on Studio — there is no specialist picker.
const $ = (s) => document.querySelector(s);
let state = null, current = "main-office";
const DRAFT_KEY = "beastDraft"; // one composer draft, follows the user
function setState(v) { state = v; } // state is reassigned only via this setter (ES module live binding)
function parseFactoryHash(hash) {
  const m = typeof hash === "string" && hash.match(/^#\/factory\/([a-z-]+)$/);
  return m ? m[1] : "main-office";
}
function factoryFromHash() { return parseFactoryHash(location.hash); }
function canonicalizeHash(slug) {
  const want = `#/factory/${slug}`;
  if (location.hash !== want) history.replaceState(null, "", want);
}
function clearSkillSearch() { const el = $("#skillSearch"); if (el) el.value = ""; } // legacy no-op guard
function setCurrentFactory(slug) {
  current = "main-office"; // front is WAIS only; routing is the backend's job
}
function esc(s) { return String(s && typeof s === "object" ? (s.name || s.summary || s.text || "") : s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
const safeUrl = (u) => /^https:\/\//i.test(String(u || "")) ? esc(u) : "#"; // URL scheme validation: https only
// Long card text is clamped with an explicit Show more/less — never
// silently truncated.
function expandable(text, cls = "") {
  const t = String(text ?? "");
  if (t.length <= 180) return `<div class="${cls}">${esc(t)}</div>`;
  return `<div class="${cls} clamp">${esc(t)}</div><button type="button" class="expand-btn" data-expand aria-expanded="false">Show full text</button>`;
}
function wireExpanders(root = document) {
  root.querySelectorAll("[data-expand]").forEach((b) => b.onclick = () => {
    const box = b.previousElementSibling; const open = box.classList.toggle("expanded");
    b.textContent = open ? "Show less" : "Show full text"; b.setAttribute("aria-expanded", String(open));
  });
}

export { $, state, setState, current, DRAFT_KEY, factoryFromHash, canonicalizeHash, clearSkillSearch,
  setCurrentFactory, esc, safeUrl, expandable, wireExpanders };
