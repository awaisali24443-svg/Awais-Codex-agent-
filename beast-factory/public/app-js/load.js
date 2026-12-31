// WAIS Studio — /api/state loading: sequencing, coalescing, stale-data note.
import { $, canonicalizeHash, current, setCurrentFactory, setState, state } from "./state.js";
import { api, hideLogin } from "./api.js";
import { renderIfChanged } from "./chrome.js";
import { maybeAutoResume } from "./poll.js";

let loadSeq = 0, lastLoadOkAt = 0, renderDeferredForFocus = false;
function setRenderDeferredForFocus(v) { renderDeferredForFocus = v; }
function setStaleNote(msg) {
  const el = $("#staleNote"); if (!el) return;
  el.textContent = msg || ""; el.classList.toggle("hidden", !msg);
}
async function loadOnce() {
  const seq = ++loadSeq; // sequencing: only the latest load may apply
  let fresh;
  try { fresh = await api("/api/state?light=1", state && globalThis.__stateEtag ? { headers: { "if-none-match": globalThis.__stateEtag } } : {}); }
  catch (e) {
    if (seq === loadSeq && lastLoadOkAt)
      setStaleNote(`⚠ Data may be stale — last updated ${new Date(lastLoadOkAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. Retrying automatically.`);
    throw e;
  }
  if (seq !== loadSeq) return; // a newer load already won; drop stale reply
  if (fresh?.__notModified) { lastLoadOkAt = Date.now();
    // Healthy: clear footer warning unless a render is really deferred.
    setStaleNote(renderDeferredForFocus ? "⚠ New data waiting — finish typing / tap outside the card and it will refresh (nothing you typed is wiped)." : "");
    maybeAutoResume(); return; }
  setState(fresh); lastLoadOkAt = Date.now();
  setCurrentFactory("main-office");
  canonicalizeHash(current);
  $("#skeleton")?.classList.add("hidden");
  hideLogin();
  $("#netError")?.classList.add("hidden"); $("#app").classList.remove("hidden"); $("#mobileNav")?.classList.remove("hidden");
  if (renderDeferredForFocus) setStaleNote("⚠ New data waiting — finish typing / tap outside the card and it will refresh (nothing you typed is wiped).");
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
