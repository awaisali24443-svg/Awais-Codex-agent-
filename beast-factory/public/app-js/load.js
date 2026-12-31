// Awais Codex — /api/state loading: sequencing, coalescing, stale-data note.
import { $, canonicalizeHash, current, currentAuthGeneration, isCurrentAuthGeneration, isLoggedOut, setCurrentFactory, setState, state } from "./state.js";
import { api, hideLogin, showLogin } from "./api.js";
import { renderIfChanged } from "./chrome.js";
import { maybeAutoResume } from "./poll.js";

let loadSeq = 0, lastLoadOkAt = 0, renderDeferredForFocus = false;
function setRenderDeferredForFocus(v) { renderDeferredForFocus = v; }
function setStaleNote(msg) {
  const el = $("#staleNote"); if (!el) return;
  el.textContent = msg || ""; el.classList.add("stale-line"); el.classList.toggle("hidden", !msg);
  el.setAttribute("aria-live", "polite"); el.setAttribute("aria-hidden", msg ? "false" : "true");
}
async function loadOnce() {
  // Logout latch: after logout/expiry only a successful login may load
  // state again — poll/composer loops calling load() must not resurrect
  // the authenticated app (even if the server cookie somehow survived).
  if (isLoggedOut()) return;
  const seq = ++loadSeq; // sequencing: only the latest load may apply
  const gen = currentAuthGeneration(); // auth generation: logout mid-flight drops this reply
  let fresh;
  try { fresh = await api("/api/state?light=1", state && globalThis.__stateEtag ? { headers: { "if-none-match": globalThis.__stateEtag } } : {}); }
  catch (e) {
    if (!isCurrentAuthGeneration(gen)) return; // logged out mid-flight: drop silently
    if (e?.status === 401) showLogin("Session khatam — dobara login karo."); // expiry = full teardown
    else if (seq === loadSeq && lastLoadOkAt)
      setStaleNote(`Showing saved data — last updated ${new Date(lastLoadOkAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Reconnecting automatically.`);
    throw e;
  }
  if (seq !== loadSeq || !isCurrentAuthGeneration(gen)) return; // newer load won, or logged out mid-flight
  if (fresh?.__notModified) { lastLoadOkAt = Date.now();
    // Healthy: clear footer warning unless a render is really deferred.
    setStaleNote(renderDeferredForFocus ? "New updates are ready — finish typing, then tap outside the card to refresh. Your text is safe." : "");
    maybeAutoResume(); return; }
  setState(fresh); lastLoadOkAt = Date.now();
  setCurrentFactory("main-office");
  canonicalizeHash(current);
  const skeleton = $("#skeleton"); skeleton?.classList.add("hidden"); skeleton?.setAttribute("aria-busy", "false"); skeleton?.setAttribute("aria-hidden", "true");
  hideLogin();
  $("#netError")?.classList.add("hidden"); $("#app").classList.remove("hidden"); $("#mobileNav")?.classList.remove("hidden");
  if (renderDeferredForFocus) setStaleNote("New updates are ready — finish typing, then tap outside the card to refresh. Your text is safe.");
  else setStaleNote("");
  renderIfChanged();
  maybeAutoResume(); // on open, not only after the first 20s poll tick
}
// Load coalescing: poll + wake + action + auto-resume loads used to run
// in parallel (seq dropped the losers, but the fetches/server work and
// mobile data were already spent). One in flight + at most one queued
// rerun; a caller awaiting load() after a mutation still gets a fetch
// that started after the in-flight one, never the pre-mutation reply.
let loadInFlight = null, loadQueued = null;
function load() {
  if (loadInFlight) {
    if (!loadQueued) loadQueued = loadInFlight.catch(() => {}).then(() => { loadQueued = null; return load(); });
    return loadQueued;
  }
  loadInFlight = loadOnce().finally(() => { loadInFlight = null; });
  return loadInFlight;
}

export { load, renderDeferredForFocus, setRenderDeferredForFocus, setStaleNote };
