// Awais Codex — shared state, routing primitives, DOM/text helpers.

// Awais Codex clean front (2026-12-28): greeting + one composer + result
// stream, minimal nav (Studio / Projects / Settings). Every task is
// submitted to Main Office; the backend plans and routes it. Legacy
// #/factory/<slug> links land on Studio — there is no specialist picker.
const $ = (s) => document.querySelector(s);
let state = null, current = "main-office";
const DRAFT_KEY = "beastDraft"; // one composer draft, follows the user
function setState(v) { state = v; } // state is reassigned only via this setter (ES module live binding)
// Auth session guard (logout/expiry teardown): every logout or session
// expiry bumps the generation and latches loggedOut, so a load that was
// in flight before logout — or one started after it by a poll/composer
// loop — can never resurrect the authenticated app. Only a successful
// login clears the latch. Local drafts/submissions/intake are cleared
// here too, so the next user on this browser never sees them (the
// non-sensitive waisTheme preference is kept).
let authGeneration = 0, loggedOut = false;
const LOCAL_AUTH_KEYS = ["beastAccessKey", "beastDraft", "waisSubmissions", "waisIntakeChecked"];
function clearLocalAuthData() {
  for (const store of [globalThis.localStorage, globalThis.sessionStorage]) {
    if (!store) continue;
    try {
      const keys = [];
      for (let i = 0; i < store.length; i++) { const k = store.key(i); if (k) keys.push(k); }
      for (const k of keys)
        if (LOCAL_AUTH_KEYS.includes(k) || k.startsWith("beastDraft:")) store.removeItem(k);
    } catch {}
  }
}
function beginLogout() { authGeneration++; loggedOut = true; clearLocalAuthData(); return authGeneration; }
function markLoggedIn() { loggedOut = false; }
function isLoggedOut() { return loggedOut; }
function currentAuthGeneration() { return authGeneration; }
function isCurrentAuthGeneration(gen) { return gen === authGeneration && !loggedOut; }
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
// URL validation for hrefs: https anywhere, http only on loopback (local
// liveUrl), and same-origin root-relative paths (server previewPath is
// "/preview/<id>"). Everything else — javascript:, data:, protocol-relative
// "//host", backslash/whitespace/control-char tricks, plain http — is "#".
const safeUrl = (u) => {
  const s = String(u || "");
  if (!s || /[\s\\\u0000-\u001f\u007f]/.test(s)) return "#";
  if (/^https:\/\//i.test(s)) return esc(s);
  if (/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(s)) return esc(s);
  if (/^\/(?!\/)/.test(s)) return esc(s);
  return "#";
};
// Long card text is clamped with an explicit Show more/less — never
// silently truncated.
function expandable(text, cls = "") {
  const t = String(text ?? "");
  if (t.length <= 180) return `<div${cls ? ` class="${cls}"` : ""}>${esc(t)}</div>`;
  return `<div class="${cls ? `${cls} ` : ""}clamp">${esc(t)}</div><button type="button" class="expand-btn" data-expand aria-expanded="false" aria-label="Show full text">Show full text</button>`;
}
function wireExpanders(root = document) {
  root.querySelectorAll("[data-expand]").forEach((b) => b.onclick = () => {
    const box = b.previousElementSibling; const open = box.classList.toggle("expanded");
    b.textContent = open ? "Show less" : "Show full text"; b.setAttribute("aria-expanded", String(open));
    b.setAttribute("aria-label", open ? "Show less" : "Show full text");
  });
}

export { $, state, setState, current, DRAFT_KEY, factoryFromHash, canonicalizeHash, clearSkillSearch,
  setCurrentFactory, esc, safeUrl, expandable, wireExpanders,
  beginLogout, markLoggedIn, isLoggedOut, currentAuthGeneration, isCurrentAuthGeneration, clearLocalAuthData };
