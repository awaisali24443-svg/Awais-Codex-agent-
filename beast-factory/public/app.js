// WAIS Studio control room — mobile-first UI controller (2026-12-26 redesign).
// Preserves every API contract, hash-routing rule and behaviour guard from
// the previous controller; only presentation/rendering changed.
// Hash routing: #/factory/<slug> — back/forward/deep-link/refresh keep the
// factory. Bare "/" (empty hash), "#/" and any invalid hash mean Main
// Office, and the URL is canonicalized to #/factory/main-office with
// replaceState (no extra history entry, deep links untouched). A
// syntactically valid but unknown slug is validated against state in
// load() and falls back to Main Office there.
const $ = (s) => document.querySelector(s);
let state = null, current = "main-office";
function parseFactoryHash(hash) {
  const m = typeof hash === "string" && hash.match(/^#\/factory\/([a-z-]+)$/);
  return m ? m[1] : "main-office";
}
function factoryFromHash() { return parseFactoryHash(location.hash); }
function canonicalizeHash(slug) {
  const want = `#/factory/${slug}`;
  if (location.hash !== want) history.replaceState(null, "", want);
}
// Skills search is per-view text: carrying it across factories made the
// next factory misleadingly show 0 skills, so every switch clears it.
function clearSkillSearch() { const el = $("#skillSearch"); if (el) el.value = ""; }
function setCurrentFactory(slug) {
  if (slug !== current) clearSkillSearch();
  current = slug;
}
function goFactory(slug) {
  if (factoryFromHash() === slug) { setCurrentFactory(slug); canonicalizeHash(slug); if (state) render(); }
  else location.hash = `#/factory/${slug}`; // hashchange renders
}
window.addEventListener("hashchange", () => {
  const slug = factoryFromHash(); // empty/invalid hash -> Main Office
  setCurrentFactory(slug);
  canonicalizeHash(slug);
  closeDrawer();
  if (state) render(); // re-render even if slug unchanged: title/content must match the URL
});
current = factoryFromHash();
canonicalizeHash(current); // initial load: bare "/" -> #/factory/main-office
// Access key: a key typed at login is held in memory only (pendingAccessKey)
// and persisted to localStorage ONLY after a successful /api/state — a wrong
// key is never saved on the device.
let pendingAccessKey = "";
const key = () => pendingAccessKey || localStorage.getItem("beastAccessKey") || "";
// 401 = wrong access key; 429 = auth-locked (too many failed attempts — NOT
// a connection problem); anything else (offline, 5xx, bad JSON) is a
// connection problem and must never dump the user back at login.
function classifyApiError(status) { return status === 401 ? "login" : status === 429 ? "locked" : "net"; }
const AUTH_LOCKED_MSG = "Too many failed access-key attempts — locked for 5 minutes. Thora wait karke phir try karo; ye connection ka masla nahi hai.";
const API_TIMEOUT_MS = 65000;
async function api(path, opts = {}) {
  let r;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  try {
    r = await fetch(path, { ...opts, signal: ctrl.signal, headers: { "content-type": "application/json", "x-access-key": key(), ...(opts.headers || {}) } });
  } catch (err) {
    if (err && err.name === "AbortError") {
      // Honest timeout: the server may still be running the task. The busy
      // lock is released by withBusy; the card/poll shows the real status.
      const e = new Error("Still running — server ne 65s mein jawab nahi diya. Card check karo, status wahin update hoga; dobara tap mat karo.");
      e.status = 0; e.code = "timeout"; throw e;
    }
    const e = new Error("Network error — server tak pohanch nahi ho rahi."); e.status = 0; throw e;
  } finally { clearTimeout(timer); }
  const j = await r.json().catch(() => ({}));
  const requestId = j.requestId || r.headers.get("x-request-id") || null;
  if (r.status === 401) {
    pendingAccessKey = ""; localStorage.removeItem("beastAccessKey"); // wrong key never stays saved
    showLogin(); const e = new Error("unauthorized"); e.status = 401; e.requestId = requestId; throw e;
  }
  if (!r.ok) {
    const e = new Error(r.status === 429 && /access-key|locked/i.test(j.error || "") ? AUTH_LOCKED_MSG : (j.error || `Server error (${r.status})`));
    e.status = r.status; e.requestId = requestId; e.code = j.code || null; e.missing = j.missing || null; e.nextRetryAt = j.nextRetryAt || null;
    throw e;
  }
  return j;
}
// Provider-retry countdown text for a blocked card (pure; now injectable).
function retryCountdown(nextRetryAt, now = Date.now()) {
  const t = Date.parse(nextRetryAt || "");
  if (!Number.isFinite(t)) return "";
  const at = new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const ms = t - now;
  if (ms <= 0) return `retry time ${at} guzar gaya — ab retry kar sakte ho`;
  const mins = Math.ceil(ms / 60000);
  return mins < 60 ? `next retry ${at} (in ~${mins} min)` : `next retry ${at} (in ~${Math.floor(mins / 60)}h ${mins % 60}m)`;
}
function retryWaitMs(nextRetryAt, now = Date.now()) {
  const t = Date.parse(nextRetryAt || "");
  return Number.isFinite(t) ? Math.max(0, t - now) : 0;
}
// State polling cadence: fast only while something is running/verify.
function pollDelayMs(st) {
  return st?.missions?.some((m) => ["running", "verify"].includes(m.status)) ? 20000 : 60000;
}
// Quota honesty: a lane meter shows its DEFAULT model's real daily limit
// and that model's use today — never the summed lane budget (Bulk 28,800
// is two Gemma models; the Bulk default Flash Lite is 500/day shared with
// Workhorse). Router/Memory have no callable task model: no usable quota.
const LANE_DEFAULT_MODEL_ID = { builder: "antigravity", brain: "helium", workhorse: "flash-lite-3-5", bulk: "flash-lite-3-5", router: "decision-2", memory: "embedding-2" };
function laneQuotaDisplay(q, models) {
  const m = (models || []).find((x) => x.id === LANE_DEFAULT_MODEL_ID[q.lane]);
  if (!m || !m.callable) return { lane: q.lane, label: q.label, usable: false, note: "not a task model — no usable quota for chats" };
  const used = m.usedToday || 0;
  return { lane: q.lane, label: q.label, usable: true, modelName: m.name, used, rpd: m.rpd,
    remaining: m.rpd == null ? null : Math.max(0, m.rpd - used) };
}
function showLogin(msg) { $("#skeleton")?.classList.add("hidden"); $("#netError")?.classList.add("hidden"); $("#login").classList.remove("hidden"); $("#app").classList.add("hidden"); $("#mobileNav")?.classList.add("hidden"); $("#logoutBtn").classList.add("hidden"); document.title = "WAIS Studio — Sign in"; if (msg) $("#loginErr").textContent = msg; }
function showNetError(msg) {
  $("#skeleton")?.classList.add("hidden"); $("#login").classList.add("hidden");
  if (!state) { $("#app").classList.add("hidden"); $("#mobileNav")?.classList.add("hidden"); }
  const box = $("#netError"); if (box) { box.classList.remove("hidden"); if (msg) $("#netErrorMsg").textContent = msg; }
}
let toastTimer = null;
function toast(msg, isErr = false) {
  const t = $("#toast"); t.textContent = msg; t.className = "toast" + (isErr ? " err-toast" : "");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add("hidden"), 6000);
}
// Every user action goes through act(): errors are shown, never silent,
// and the clicked control is locked while in flight (double-submit guard).
// withBusy: double-tap guard — second tap while in flight is ignored,
// control disabled until done.
async function withBusy(el, fn) {
  if (el && el.dataset.busy) return null;
  const buttons = el ? (el.tagName === "FORM" ? [...el.querySelectorAll("button")] : [el]) : [];
  if (el) el.dataset.busy = "1";
  buttons.forEach((b) => b.disabled = true);
  try { return await fn(); }
  finally { if (el) delete el.dataset.busy; buttons.forEach((b) => b.disabled = false); }
}
async function act(fn, okMsg, el) {
  const target = el || window.event?.currentTarget || window.event?.target?.closest?.("button,form");
  const lockable = target && (target.tagName === "BUTTON" || target.tagName === "FORM") ? target : null;
  return withBusy(lockable, async () => {
    try { const r = await fn(); if (okMsg) toast(typeof okMsg === "function" ? okMsg(r) : okMsg); return r; }
    catch (e) {
      if (e.message === "unauthorized") return null;
      const kind = classifyApiError(e.status);
      if (kind === "net" && !state) showNetError(e.message);
      if (kind === "locked" && !state) showLogin(e.message);
      toast(e.message + (e.requestId ? ` (request ${e.requestId})` : ""), true); return null;
    }
  });
}
// Preserve open <details>/expanded cards across the poll re-render.
function captureOpen(root) {
  if (!root) return [];
  return [...root.querySelectorAll("details")].map((d, i) => d.open ? i : -1).filter((i) => i >= 0);
}
function restoreOpen(root, openIdx) {
  if (!root) return;
  const ds = root.querySelectorAll("details");
  for (const i of openIdx) if (ds[i]) ds[i].open = true;
}
// Catalogue (skills/mines/factories/lanes/models) is static per deploy:
// fetch ONCE, then poll /api/state?light=1 (no skills payload) and merge.
// If the catalogue fetch fails, fall back to the full /api/state — the
// skills tab must never break because the split endpoint hiccuped.
let catalogue = null;
async function load() {
  if (!catalogue) { try { catalogue = await api("/api/catalogue"); } catch { catalogue = null; } }
  state = await api(catalogue ? "/api/state?light=1" : "/api/state");
  if (pendingAccessKey) { localStorage.setItem("beastAccessKey", pendingAccessKey); pendingAccessKey = ""; }
  if (catalogue && !state.skills) {
    state.skills = catalogue.skills; state.mines = catalogue.mines;
    state.factories = state.factories || catalogue.factories;
    state.lanes = state.lanes || catalogue.lanes;
  }
  const fromHash = factoryFromHash();
  if (state.factories.some((x) => x.slug === fromHash)) setCurrentFactory(fromHash);
  else setCurrentFactory("main-office"); // unknown slug -> Main Office
  canonicalizeHash(current);
  $("#skeleton")?.classList.add("hidden");
  $("#login").classList.add("hidden"); $("#netError")?.classList.add("hidden"); $("#app").classList.remove("hidden"); $("#mobileNav")?.classList.remove("hidden"); $("#logoutBtn").classList.remove("hidden");
  renderIfChanged();
}
const fmtRpd = (rpd) => rpd == null ? "RPD not in study" : `${rpd.toLocaleString()}/day`;
const tierTag = (m) => m.modelId === "antigravity" || m.id === "antigravity" ? " · sandbox agent: code+files+web · verified live on free key 2026-12-26" : m.liveVerifiedFree ? " · verified live on free key 2026-12-24" : m.pickerTier === "paid" ? " · picker: Paid tier — free quota unconfirmed" : m.pickerTier === "free" ? " · picker: Free" : m.freeQuotaUnconfirmed ? " · free quota unconfirmed" : "";
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
const safeUrl = (u) => /^https:\/\//i.test(String(u || "")) ? esc(u) : "#"; // URL scheme validation: https only
const factoryPanelCache = {};
async function loadFactoryPanel(slug) {
  const el = document.querySelector("#factoryPanel");
  if (!el) return;
  try {
    if (!factoryPanelCache[slug]) factoryPanelCache[slug] = await import(`/modules/factories/${slug}/ui.js`);
    if (current === slug) el.innerHTML = factoryPanelCache[slug].renderPanel();
  } catch { if (current === slug) el.innerHTML = '<p class="muted">Panel load nahi hua.</p>'; }
}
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
// Tab panels (work|team|projects|skills|setup) replace the long scroll
// wall; the tab bar is the fixed bottom nav on phones, sticky tabs on desktop.
let activeTab = "work";
function setActiveTab(tab) {
  activeTab = ["work", "team", "projects", "skills", "setup"].includes(tab) ? tab : "work";
  document.querySelectorAll("[data-panel]").forEach((el) => el.classList.toggle("hidden", el.dataset.panel !== activeTab));
  document.querySelectorAll("#mobileNav [data-tab]").forEach((b) => {
    b.setAttribute("aria-selected", String(b.dataset.tab === activeTab));
    b.classList.toggle("active", b.dataset.tab === activeTab);
  });
}
document.querySelectorAll("#mobileNav [data-tab]").forEach((b) => b.onclick = () => { setActiveTab(b.dataset.tab); closeDrawer(); });
// Desktop sidebar layout (round 3): Sections menu lives INSIDE the
// sidebar flow at >=860px so nothing fixed overlays the specialist
// list; on mobile it moves back outside (fixed bottom nav must escape
// the transformed drawer). Specialist list scrolls in its own region.
const desktopMq = window.matchMedia("(min-width: 860px)");
function placeSectionsMenu() {
  const nav = $("#mobileNav"), side = $("#sidebar"), foot = side?.querySelector(".side-foot");
  if (!nav || !side) return;
  if (desktopMq.matches) { if (nav.parentElement !== side) side.insertBefore(nav, foot); nav.dataset.placed = "sidebar"; }
  else if (nav.parentElement === side) { side.after(nav); nav.dataset.placed = "mobile"; }
}
placeSectionsMenu();
desktopMq.addEventListener?.("change", placeSectionsMenu);
setActiveTab("work");
const statusBadgeClass = (s) => s === "done" ? "ok" : ["blocked", "failed"].includes(s) ? "bad" : s === "verify" ? "warn" : "";
// Run THAT queued mission by id (never just "next in factory"), toast
// names the actual mission that ran.
async function runMissionById(id) {
  const before = state?.missions.find((x) => x.id === id);
  const r = await api("/api/run-next", { method: "POST", body: JSON.stringify({ missionId: id }) });
  await load();
  const title = r.mission?.title || before?.title || "Task";
  if (r.ok) toast(`Done — “${title}” ka result neeche hai, verify karke close karo.`);
  else if (r.reason === "antigravity_running") toast(`“${title}” sandbox mein chal raha hai — card auto-poll karega, extra request nahi lagegi.`);
  else if (r.reason === "queue_empty") toast(`“${title}” queue mein nahi raha — card ka status dekho.`, true);
  else toast(`“${title}” complete nahi hua: ${r.detail || r.reason}. Card par exact wajah hai.`, true);
  if (voiceSettings().autoRead && r.evidence?.summary) speak(r.evidence.summary);
  return r;
}
// Recovery requeue flow: if backoff still running, show the retry time and
// do not requeue; once nextRetryAt has passed, requeue AND run it — the
// user is never left hunting for a Run button that does not exist.
async function requeueAndRun(id, body = {}) {
  const before = state?.missions.find((x) => x.id === id);
  if (before && retryWaitMs(before.nextRetryAt)) {
    toast(`“${before.title}” — ${retryCountdown(before.nextRetryAt)}; us waqt ke baad hi retry hoga.`, true);
    return null;
  }
  const r = await api(`/api/missions/${id}/requeue`, { method: "POST", body: JSON.stringify(body) });
  await load();
  const m = state.missions.find((x) => x.id === id) || r.mission;
  if (m?.nextRetryAt && retryWaitMs(m.nextRetryAt)) {
    toast(`Queued — “${m.title}” ${retryCountdown(m.nextRetryAt)}.`);
    return r;
  }
  toast(`Requeued — “${m?.title || before?.title || "Task"}” ab chala raha hoon…`);
  return runMissionById(id);
}
function missionRetryLine(m) {
  if (!["blocked", "failed"].includes(m.status)) return "";
  const count = m.providerRetryCount || 0, cap = m.providerRetryCap || 6;
  if (!count && !m.nextRetryAt && !m.recoveryEligible) return "";
  const wait = retryWaitMs(m.nextRetryAt);
  return `<div class="retry-line">↻ Provider retry ${count}/${cap}${m.nextRetryAt ? ` · ${esc(retryCountdown(m.nextRetryAt))}` : ""}${wait ? ` · waiting: provider retry at ${esc(m.nextRetryAt)}` : ""}</div>`;
}
function missionActs(m) {
  const wait = retryWaitMs(m.nextRetryAt);
  const waitLabel = wait ? `Retry at ${new Date(m.nextRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : null;
  const dis = wait ? ` disabled title="Provider backoff — ${esc(retryCountdown(m.nextRetryAt))}"` : "";
  const rc = m.requestCount || 0;
  const providerish = m.recoveryEligible || wait > 0 || /Gemini API (403|404|429|503)|\b503\b|UNAVAILABLE|overloaded|quota|tier|permission|timed out|timeout|high demand|Antigravity/i.test(m.blockedReason || "");
  return [
    m.status === "queued" ? `<button data-run="${m.id}" class="primary small"${dis}>${wait ? esc(waitLabel) : "▶ Run"}</button>` : "",
    m.antigravity && m.status === "running" ? `<button data-poll="${m.id}">↻ Poll Antigravity</button>` : "",
    m.antigravity?.environmentId ? `<button data-files="${m.id}">⬇ Sandbox files</button>` : "",
    m.evidence ? `<button data-read="${m.id}">Read result</button>` : "",
    `<button data-note="${m.id}">Voice note</button>`,
    m.status === "verify" ? `<button data-verify="${m.id}">✓ Verify &amp; close</button><button data-reject="${m.id}">✗ Send back (repair)</button>` : "",
    ["blocked", "failed"].includes(m.status) && (rc < 2 || m.recoveryEligible || wait > 0)
      ? `<button data-requeue="${m.id}"${dis}>${wait ? esc(waitLabel) : "↻ Requeue &amp; run"}</button>` : "",
    ["blocked", "failed"].includes(m.status) && providerish && (rc < 3 || m.recoveryEligible || wait > 0)
      ? `<button data-recover="${m.id}" class="primary small"${dis}>${wait ? esc(waitLabel) : "Switch model, requeue &amp; run"}</button>` : "",
    m.workerRepairEligible && m.workerBlocker?.kind === "repair"
      ? `<button data-worker-repair="${m.id}" class="primary small">Repair &amp; requeue (${m.workerRepairCount || 0}/${m.workerRepairCap || 2})</button>` : "",
    m.workerBlocker?.kind === "human-decision"
      ? `<span class="decision-needed">Decision needed: ${esc(m.workerBlocker.decision)} — use the ${esc(m.workerBlocker.control)}</span>` : "",
  ].join("");
}
let lastRenderedFactory = null;
// Composer draft preserved per chat (localStorage), restored on switch;
// poll re-renders of the SAME chat never touch the textarea.
let draftFactory = null;
function draftKey(slug) { return `beastDraft:${slug}`; }
function updateDraftCount() {
  const el = $("#missionObjective"), c = $("#draftCount");
  if (el && c) c.textContent = `${el.value.length} / ${el.maxLength || 4000}`;
}
function saveDraft() {
  const el = $("#missionObjective"); if (!el || !draftFactory) return;
  try { el.value ? localStorage.setItem(draftKey(draftFactory), el.value) : localStorage.removeItem(draftKey(draftFactory)); } catch {}
  updateDraftCount();
}
function restoreDraft(slug) {
  const el = $("#missionObjective"); if (!el) return;
  if (draftFactory && draftFactory !== slug) saveDraft(); // outgoing chat's draft
  draftFactory = slug;
  try { el.value = localStorage.getItem(draftKey(slug)) || ""; } catch { el.value = ""; }
  updateDraftCount();
}
function clearDraft() {
  try { if (draftFactory) localStorage.removeItem(draftKey(draftFactory)); } catch {}
  updateDraftCount();
}
function render() {
  const f = state.factories.find((x) => x.slug === current) || state.factories[0];
  if (lastRenderedFactory && lastRenderedFactory !== f.slug) clearSkillSearch();
  if (draftFactory !== f.slug) restoreDraft(f.slug);
  lastRenderedFactory = f.slug;
  current = f.slug;
  canonicalizeHash(current); // URL + title + content always agree (unknown slug -> Main Office)
  document.title = `${f.name.replace(" Factory","")} · WAIS Studio`;
  $("#crumb").textContent = f.name;
  const fIcon = $("#factoryIcon"); if (fIcon) fIcon.textContent = f.icon;
  $("#factoryList").innerHTML = state.factories.map((x) => {
    const n = state.missions.filter((m) => m.factory === x.slug && ["queued", "running", "verify"].includes(m.status)).length;
    return `<button class="factory-btn ${x.slug === current ? "active" : ""}" data-f="${esc(x.slug)}" aria-current="${x.slug === current}"><span class="ic" aria-hidden="true">${esc(x.icon)}</span><span>${esc(x.name.replace(" Factory",""))}<small>${esc(x.lane)} lane${n ? ` · ${n} active` : ""}</small></span></button>`;
  }).join("");
  document.querySelectorAll(".factory-btn").forEach((b) => b.onclick = () => { closeDrawer(); goFactory(b.dataset.f); });
  $("#factoryName").textContent = "What should WAIS Studio do?";
  $("#factoryTitle").textContent = f.title;
  $("#factoryMission").textContent = f.mission;
  loadFactoryPanel(f.slug);
  const kb = $("#keyBadge");
  kb.textContent = state.settings.mock ? "MOCK MODE" : state.settings.keyConfigured ? `Key ${state.settings.globalKeyHint || "configured"}` : "No API key";
  kb.className = "badge " + (state.settings.keyConfigured || state.settings.mock ? "ok" : "warn");
  $("#ephemeralBanner").classList.toggle("hidden", !state.server?.storeEphemeral);
  const eff = state.effectiveModels?.[current];
  const effUse = state.models?.find((m) => m.id === eff?.modelId)?.usedToday || 0;
  $("#modelChip").innerHTML = eff ? `⚙ ${esc(eff.name)} <small>· ${effUse}${eff.rpd == null ? "" : "/" + eff.rpd.toLocaleString()} used today · ${fmtRpd(eff.rpd)} · via ${esc(eff.source)} · ${esc(eff.apiModel || "no verified ID")}${tierTag(eff)}</small>` : "";
  renderModelSelectors();
  // Usage (Settings only, not main clutter): effective model first, then
  // per-lane default-model meters — never summed lane budgets as usable.
  const effRemaining = eff && eff.rpd != null ? Math.max(0, eff.rpd - effUse) : null;
  $("#quotaBox").innerHTML =
    (eff ? `<p class="muted">This chat runs on <strong>${esc(eff.name)}</strong> — ${effUse}${eff.rpd == null ? "" : "/" + eff.rpd.toLocaleString()} used today${effRemaining == null ? " · daily limit not in study" : ` · ${effRemaining.toLocaleString()} left`}. One key, per-model daily limits.</p>` : "")
    + state.quota.map((q) => {
      const d = laneQuotaDisplay(q, state.models);
      if (!d.usable) return `<div class="meter"><small><span><strong>${esc(d.label)}</strong></span><span class="quota-num">${esc(d.note)}</span></small></div>`;
      const pct = d.rpd ? Math.min(100, d.used / d.rpd * 100) : 0;
      return `<div class="meter ${pct >= 95 ? "danger" : pct >= 80 ? "warn" : ""}"><small><span><strong>${esc(d.label)}</strong> · default ${esc(d.modelName)}</span><span class="quota-num">${d.used}${d.rpd == null ? "" : "/" + d.rpd.toLocaleString()} today${d.remaining == null ? " · limit not in study" : ` · ${d.remaining.toLocaleString()} left`} (${pct.toFixed(pct && pct < 1 ? 1 : 0)}%)</span></small><div class="bar" role="progressbar" aria-label="${esc(d.label)} usage" aria-valuenow="${d.used}" ${d.rpd == null ? "" : `aria-valuemax="${d.rpd}"`}><div class="fill" style="width:${pct}%"></div></div></div>`;
    }).join("");
  const cols = [["queued", "Queued"], ["running", "Running"], ["verify", "Verify"], ["done", "Done"]];
  const boardOpen = captureOpen($("#board"));
  $("#board").innerHTML = cols.map(([s, label]) => {
    const bf = ($("#boardFilter")?.value || "").toLowerCase();
    const all = state.missions.filter((m) => m.factory === current && (m.status === s || (s === "queued" && ["blocked", "failed"].includes(m.status)))
      && (!bf || (m.title + " " + m.objective + " " + m.status).toLowerCase().includes(bf)));
    const ms = [...all].reverse().slice(0, 20); // newest first, board stays usable
    return `<div class="col"><h3>${label} (${all.length})</h3>${ms.map((m) => `<div class="mission tilt-card" data-status="${esc(m.status)}"><div class="m-title"><strong>${esc(m.title)}</strong> <span class="badge ${statusBadgeClass(m.status)}">${esc(m.status)}</span></div>${expandable(m.objective, "objective")}${m.blockedReason ? expandable(m.blockedReason, "err") : ""}${missionRetryLine(m)}${m.evidence ? expandable(m.evidence.summary, "ev") + `<details><summary>Full result</summary>${(m.evidence.artifacts || []).length ? `<p><strong>Artifacts:</strong><br>${m.evidence.artifacts.map(esc).join("<br>")}</p>` : ""}${(m.evidence.evidence || []).length ? `<p><strong>Evidence:</strong><br>${m.evidence.evidence.map(esc).join("<br>")}</p>` : ""}${(m.evidence.risks || []).length ? `<p><strong>Risks:</strong><br>${m.evidence.risks.map(esc).join("<br>")}</p>` : ""}${m.evidence.next ? `<p><strong>Next:</strong> ${esc(m.evidence.next)}</p>` : ""}${m.skillsApplied?.length ? `<p><strong>Skills applied:</strong><br>${m.skillsApplied.map((x) => `${esc(x.skill)} — ${esc(x.how)}`).join("<br>")}</p>` : ""}</details>` : ""}${m.antigravity ? `<div class="model-line">◆ Antigravity sandbox agent · ${esc(m.antigravity.status || "running")}${m.status === "running" ? " · polling automatically (no extra request)" : ""}<br><small>interaction ${esc(String(m.antigravity.interactionId || "").slice(0, 18))}… · environment ${esc(String(m.antigravity.environmentId || "—").slice(0, 18))}… · steps ${m.antigravity.stepsCount || 0}${m.antigravity.stepTypes && Object.keys(m.antigravity.stepTypes).length ? " (" + esc(Object.entries(m.antigravity.stepTypes).map(([k, v]) => `${k}×${v}`).join(", ")) + ")" : ""} · polls ${m.antigravity.polls || 0}${m.antigravity.lastPollError ? " · last poll error: " + esc(m.antigravity.lastPollError) : ""}</small></div>` : ""}${m.autoRecovery ? `<div class="model-line">↻ Auto-recovery: ${esc(m.autoRecovery.fromModelId)} ${esc(m.autoRecovery.cause)} → completed on ${esc(m.autoRecovery.toModelId)} (repair request, both requests in ledger)</div>` : ""}${m.effectiveModel ? `<div class="model-line">Model: ${esc(m.effectiveModel.name)} · ${fmtRpd(m.effectiveModel.rpd)} · via ${esc(m.effectiveModel.source)}${tierTag(m.effectiveModel)}</div>` : ""}<small>Requests: ${m.requestCount || 0}${(m.requests || []).some((r) => r.reason !== "mission") ? " (incl. repair)" : ""} · one request = one complete task</small>${m.skillsApplied?.length ? `<div class="ev">Skills applied: ${m.skillsApplied.map((x) => esc(x.skill)).join(", ")}</div>` : m.injectedSkills?.length ? `<small>Skills injected: ${m.injectedSkills.map(esc).join(", ")}</small>` : ""}<div class="acts">${missionActs(m)}</div>${(m.voiceNotes || []).map((n) => `<div class="voice-note">Voice note · ${esc(n.at.slice(0, 16).replace("T", " "))}${n.transcript ? ` — “${esc(n.transcript)}”` : ""}${n.hasAudio ? ` <button data-play="${m.id}:${n.id}">Play</button><span id="audio-${n.id}"></span>` : ""}</div>`).join("")}</div>`).join("") || '<p class="muted">Empty</p>'}${all.length > 20 ? `<p class="muted">Showing newest 20 of ${all.length}.</p>` : ""}</div>`;
  }).join("");
  const mn = $("#missionsNote");
  if (mn) {
    const total = state.missionsTotal ?? state.missions.length;
    mn.classList.toggle("hidden", total <= state.missions.length);
    if (total > state.missions.length) mn.textContent = `Showing latest ${state.missions.length} of ${total} tasks.`;
  }
  document.querySelectorAll("[data-run]").forEach((b) => b.onclick = () => act(() => runMissionById(b.dataset.run), null, b));
  document.querySelectorAll("[data-read]").forEach((b) => b.onclick = () => { const m = state.missions.find((x) => x.id === b.dataset.read); speak(`${m.title}. ${m.evidence?.summary || ""} ${(m.evidence?.evidence || []).join(". ")}`); });
  document.querySelectorAll("[data-note]").forEach((b) => b.onclick = () => toggleVoiceNote(b.dataset.note, b));
  document.querySelectorAll("[data-play]").forEach((b) => b.onclick = () => act(async () => { const [mid, nid] = b.dataset.play.split(":"); const r = await api(`/api/missions/${mid}/voice-notes/${nid}`); const slot = document.querySelector(`#audio-${CSS.escape(nid)}`); if (!slot) return; slot.innerHTML = ""; if (r.note.dataUrl && /^data:audio\//.test(r.note.dataUrl)) { const a = document.createElement("audio"); a.controls = true; a.autoplay = true; a.src = r.note.dataUrl; slot.appendChild(a); } else slot.textContent = " (audio no longer stored)"; }));
  document.querySelectorAll("[data-verify]").forEach((b) => b.onclick = () => act(async () => { await api(`/api/missions/${b.dataset.verify}/verify`, { method: "POST", body: JSON.stringify({ pass: true, notes: "verified" }) }); await load(); }, "Done — verified and closed."));
  document.querySelectorAll("[data-reject]").forEach((b) => b.onclick = () => {
    // Inline repair-note input (no window.prompt).
    const acts = b.parentElement;
    if (acts.querySelector(".repair-note")) { acts.querySelector(".repair-note").focus(); return; }
    const input = document.createElement("input");
    input.className = "repair-note"; input.placeholder = "What is wrong? Goes into the one repair request";
    input.setAttribute("aria-label", "Repair note");
    const go = document.createElement("button"); go.textContent = "Send back"; go.className = "primary small";
    go.onclick = () => act(async () => {
      await api(`/api/missions/${b.dataset.reject}/verify`, { method: "POST", body: JSON.stringify({ pass: false, notes: input.value.trim() || "Sent back" }) });
      await load();
    }, "Sent back for the repair round.");
    acts.append(input, go); input.focus();
  });
  document.querySelectorAll("[data-requeue]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.requeue), null, b));
  document.querySelectorAll("[data-recover]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.recover, { modelId: "flash-lite-3-5" }), null, b));
  document.querySelectorAll("[data-worker-repair]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.workerRepair, { workerRepair: true }), null, b));
  document.querySelectorAll("[data-poll]").forEach((b) => b.onclick = () => act(async () => {
    const r = await api(`/api/missions/${b.dataset.poll}/poll`, { method: "POST", body: "{}" }); await load();
    toast(r.ok ? "Antigravity finished — in Verify column." : r.reason === "antigravity_running" ? "Antigravity sandbox still working — auto-polling continues, no extra request spent." : `Poll: ${r.detail || r.reason}`, !r.ok && r.reason !== "antigravity_running");
  }));
  document.querySelectorAll("[data-files]").forEach((b) => b.onclick = () => act(async () => {
    const r = await fetch(`/api/missions/${b.dataset.files}/files`, { headers: { "x-access-key": key() } });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `files download failed (${r.status})`); }
    const blob = await r.blob(); const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = `beast-${b.dataset.files.slice(0, 8)}-sandbox-files.tar`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000); toast(`Sandbox files downloaded (${r.headers.get("x-beast-files-variant") || "variant unknown"}).`);
  }));
  restoreOpen($("#board"), boardOpen);
  wireExpanders($("#board"));
  renderSkills();
  $("#globalKeyState").textContent = state.settings.keyConfigured
    ? `Configured (${state.settings.keySource}) ${state.settings.globalKeyHint || ""}. One global key serves all 10 factories.`
    : "Not configured yet. Paste the Gemini key here (needs BEAST_VAULT_SECRET on server) or set GEMINI_API_KEY in server env.";
  const ghEl = $("#githubState");
  if (ghEl) ghEl.innerHTML = state.settings.githubConfigured
    ? 'GitHub: <strong>configured ✓</strong> — Push to GitHub will auto-create a private repo (deploy approval first).'
    : 'GitHub: <strong>not configured</strong> — Push to GitHub shows a dry-run preview only. Add PAT to Vercel env <code>GITHUB_TOKEN</code> and redeploy.';
  renderLog();
  renderProjects(); renderMines();
  renderWhatsApp();
  renderTeam();
  updateStatusLine();
}
// WhatsApp front door panel: configured or exactly which env names are
// missing (names only, never values), webhook URL for Meta, allowlist
// count, recent inbound/outbox log, setup checklist.
let teamNodeFilter = "";
function renderTeam() {
  const el = $("#teamStatus"); if (!el) return;
  const status = state.teamStatus || [];
  el.innerHTML = status.length ? status.map((f) =>
    `<button type="button" class="voice-note team-node ${teamNodeFilter === f.slug ? "active" : ""}" data-team-node="${esc(f.slug)}" aria-pressed="${teamNodeFilter === f.slug}" title="Tap: sirf is specialist ki requests dekho">${esc(f.icon)} <strong>${esc(f.name)}</strong> <span class="badge ${f.state === "working" ? "ok" : f.state === "blocked" ? "bad" : f.state === "waiting" ? "warn" : ""}">${esc(f.state)}</span> <small>working ${f.counts.working} · queued ${f.counts.queued} · helping ${f.counts.helping} · waiting on team ${f.counts.waitingOnTeam} · blocked ${f.counts.blocked} · services: ${esc(f.services.join(", "))}</small></button>`).join("")
    + (teamNodeFilter ? `<button type="button" id="teamNodeClear" class="small-btn">✕ Clear team filter (${esc(teamNodeFilter)})</button>` : "")
    : '<p class="muted">Team status unavailable in this deployment.</p>';
  el.querySelectorAll("[data-team-node]").forEach((b) => b.onclick = () => { teamNodeFilter = teamNodeFilter === b.dataset.teamNode ? "" : b.dataset.teamNode; renderTeam(); });
  const tc = $("#teamNodeClear"); if (tc) tc.onclick = () => { teamNodeFilter = ""; renderTeam(); };
  const sel = $("#teamService");
  if (sel && document.activeElement !== sel) {
    const keep = sel.value;
    sel.innerHTML = (state.teamServices || []).filter((x) => x.factory !== current)
      .map((x) => `<option value="${esc(x.qualifiedId)}">${esc(x.factoryName)} — ${esc(x.name)} (${esc(x.qualifiedId)})</option>`).join("");
    if (keep) sel.value = keep;
  }
  const reqs = [...(state.serviceRequests || [])].filter((r) => !teamNodeFilter || r.fromFactory === teamNodeFilter || r.toFactory === teamNodeFilter).reverse().slice(0, 20);
  $("#teamRequests").innerHTML = reqs.length ? "<h3>Service requests — who helped whom</h3>" + reqs.map((r) =>
    `<div class="voice-note">${esc(r.fromFactory)} → ${esc(r.toFactory)}/${esc(r.serviceId)} <span class="badge ${r.status === "done" ? "ok" : r.status === "blocked" ? "bad" : "warn"}">${esc(r.status)}</span> <small>depth ${r.depth} · quota ${r.quota?.requests ?? 0} request(s) on ${esc(r.quota?.lane || "")} lane${r.quota?.zeroModel ? " · zero-model" : ""}${r.quota?.repairException ? " · repair exception recorded" : ""}</small>${r.response?.summary ? `<br>${esc(r.response.summary)}` : ""}${r.blockedReason ? `<br><small class="err">${esc(r.blockedReason)}</small>` : ""}${(r.rootMissionId || r.childMissionId || r.parentMissionId) ? ` <button type="button" class="small-btn" data-team-timeline="${esc(r.rootMissionId || r.childMissionId || r.parentMissionId)}">Timeline</button>` : ""}</div>`).join("")
    : '<p class="muted">Abhi koi service request nahi — pehli request upar se bhejo.</p>';
  document.querySelectorAll("[data-team-timeline]").forEach((b) => b.onclick = () => act(async () => {
    const t = await api(`/api/missions/${b.dataset.teamTimeline}/timeline`);
    const wrap = $("#teamTimeline"); wrap.classList.remove("hidden");
    $("#teamTimelineTitle").textContent = `Timeline — ${t.mission?.title || b.dataset.teamTimeline}`;
    $("#teamTimelineBody").innerHTML =
      (t.missions || []).map((m) => `<div class="voice-note">◆ <strong>${esc(m.factory)}</strong> ${esc(m.title)} <span class="badge">${esc(m.status)}</span></div>`).join("") +
      (t.events || []).map((e) => `<div class="voice-note"><small>${esc(String(e.at || "").slice(11, 19))}</small> ${esc(e.type)}${e.fromFactory ? ` · ${esc(e.fromFactory)} → ${esc(e.toFactory || "")}` : ""}${e.serviceId ? `/${esc(e.serviceId)}` : ""}${(e.detail || e.note) ? ` — ${esc(e.detail || e.note)}` : ""}</div>`).join("")
      || '<p class="muted">Timeline khaali hai.</p>';
    wrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, null, b));
}
const teamTimelineCloseBtn = $("#teamTimelineClose");
if (teamTimelineCloseBtn) teamTimelineCloseBtn.onclick = () => $("#teamTimeline")?.classList.add("hidden");

function renderWhatsApp() {
  const el = $("#whatsappPanel"); if (!el) return;
  const w = state.whatsapp;
  if (!w) { el.innerHTML = '<p class="muted">WhatsApp status unavailable in this deployment.</p>'; return; }
  const webhookUrl = location.origin + w.webhookPath;
  const statusBadge = w.configured
    ? '<span class="badge ok">configured — commands + replies live</span>'
    : `<span class="badge warn">not configured — missing: ${esc(w.missing.join(", "))}</span>`;
  const inbound = (w.recentInbound || []).map((m) =>
    `<div class="voice-note">⬅ ${esc(String(m.at || "").slice(0, 16).replace("T", " "))} · ${esc(m.from)}${m.allowed ? "" : ' <span class="badge bad">not allowlisted</span>'} — “${esc(m.text)}”</div>`).join("");
  const outbox = (w.recentOutbox || []).map((o) =>
    `<div class="voice-note">➡ ${esc(String(o.at || "").slice(0, 16).replace("T", " "))} · ${esc(o.to)} · <span class="badge ${o.status === "sent" ? "ok" : o.status === "failed" ? "bad" : "warn"}">${esc(o.status)}</span> ${esc(o.kind)} — “${esc(String(o.text).slice(0, 140))}”${o.error ? `<br><small class="err">${esc(o.error)}</small>` : ""}</div>`).join("");
  const a = w.agent || {};
  const agentBadge = a.blocked
    ? `<span class="badge bad">agent key rejected — regenerate karke dobara paste karo</span>`
    : a.configured ? `<span class="badge ok">personal agent configured (${esc(a.keySource)} ${esc(a.keyHint || "")})</span>`
    : '<span class="badge warn">personal agent not configured — key paste karo</span>';
  el.innerHTML = `
    <p>${agentBadge}</p>
    <p class="muted">Last poll: ${a.lastPollAt ? esc(String(a.lastPollAt).slice(0, 19).replace("T", " ")) + " UTC" : "kabhi nahi"}${a.lastPollResult ? ` — ${esc(a.lastPollResult)}` : ""}${a.blocked ? `<br><small class="err">${esc(a.blocked.error)}</small>` : ""}</p>
    <p class="muted">Background polling ke liye parent Muse cron har minute poll endpoint call karega; page khula ho to auto-poll toggle on kar do. Commands: <code>status</code> · <code>quota</code> · <code>task code: …</code> · <code>run code</code> · <code>madad</code>.</p>
    ${a.configured && !a.blocked ? "" : `<details open><summary>Personal Agent setup — WhatsApp Settings → Agents</summary><ol>${(a.setupSteps || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ol></details>`}
    <h4>Cloud API (dusra route)</h4>
    <p>${statusBadge}</p>
    <p class="muted">Official WhatsApp Business Cloud API only — koi QR/linked-device bridge nahi (number ban ka risk). Commands quota-free hain: <code>status</code> · <code>quota</code> · <code>task code: …</code> · <code>run code</code> · <code>madad</code>. Mission done/blocked par notification jayegi.</p>
    <p class="muted">Webhook URL (Meta mein paste karo):<br><code>${esc(webhookUrl)}</code> <button type="button" class="small-btn" data-copy-webhook="${esc(webhookUrl)}">Copy webhook URL</button></p>
    <p class="muted">Allowlist: ${w.allowlistCount} number(s)${w.allowlistCount ? "" : " — khaali hai, koi command nahi chalegi (honest default)"}. Env: ${Object.entries(w.present).map(([k, v]) => `${v ? "✓" : "✗"} ${esc(k)}`).join(" · ")}</p>
    ${w.configured ? "" : `<details><summary>Setup checklist — Awais ko kya dena hai (tafseel WHATSAPP-SETUP.md)</summary><ol>${w.setupSteps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></details>`}
    ${inbound ? `<h4>Recent inbound</h4>${inbound}` : '<p class="muted">Abhi koi WhatsApp message nahi aaya.</p>'}
    ${outbox ? `<h4>Outbox (replies + notifications)</h4>${outbox}` : ""}`;
  el.querySelectorAll("[data-copy-webhook]").forEach((b) => b.onclick = () => withBusy(b, async () => {
    try { await navigator.clipboard.writeText(b.dataset.copyWebhook); toast("Webhook URL copy ho gaya."); }
    catch { toast("Copy nahi ho saka — URL long-press karke copy karo.", true); }
  }));
}
let logShowAll = false;
function renderLog() {
  const entries = logShowAll ? state.runLog : state.runLog.slice(-40);
  const logOpen = captureOpen($("#log"));
  $("#log").innerHTML = entries.map((e) => {
    const line = `${e.at.slice(11, 19)} ${e.type}${e.factory ? " · " + e.factory : ""}${e.modelId ? " · " + e.modelId : ""}${e.reason ? " · " + e.reason : ""}`;
    return `<details class="log-entry"><summary>${esc(line)}</summary><pre>${esc(JSON.stringify(e, null, 1))}</pre></details>`;
  }).join("") || '<p class="muted">No log entries yet.</p>';
  restoreOpen($("#log"), logOpen);
  const btn = $("#logToggle");
  if (btn) btn.textContent = logShowAll ? `Show latest 40 (of ${state.runLog.length})` : `Show all ${state.runLog.length} log entries`;
}
function renderSkills() {
  const q = ($("#skillSearch").value || "").toLowerCase();
  const stateFilter = $("#skillStateFilter")?.value || "all";
  const skills = state.skills.filter((s) => s.factory === current && (!q || (s.name + " " + s.what + " " + s.why).toLowerCase().includes(q))
    && (stateFilter === "all" || (stateFilter === "starter" ? s.starter : (state.skillStates[`${current}:${s.name}`] || "shelf") === stateFilter)));
  $("#skillCount").textContent = `${skills.length} skills`;
  $("#skills").innerHTML = skills.map((s) => {
    const st = state.skillStates[`${current}:${s.name}`] || "shelf";
    return `<div class="skill"><a href="${safeUrl(s.url)}" target="_blank" rel="noopener">${esc(s.name)}</a>${s.starter ? ' <span class="badge ok">starter · auto-applied</span>' : ""}${st === "adopted" ? ' <span class="badge ok">adopted · applied</span>' : ""}<p>${esc(s.what)}</p><p>${esc(s.why)}</p>
    <div class="acts skill-states" role="group" aria-label="Skill state for ${esc(s.name)}">${["shelf", "vetting", "adopted", "rejected"].map((x) => `<button data-skill="${esc(s.name)}" data-state="${x}" class="${st === x ? "on" : ""}" aria-pressed="${st === x}">${st === x ? "✓ " : ""}${x}</button>`).join("")}</div></div>`;
  }).join("") || '<p class="muted">No skills match.</p>';
  document.querySelectorAll("[data-skill]").forEach((b) => b.onclick = () => act(async () => {
    await api("/api/skills/state", { method: "POST", body: JSON.stringify({ factory: current, skillName: b.dataset.skill, state: b.dataset.state }) }); await load();
  }, `${b.dataset.skill} → ${b.dataset.state}`));
}
const closeDrawer = () => { $("#sidebar").classList.remove("open"); $("#scrim").classList.remove("show"); $("#drawerBtn").setAttribute("aria-expanded", "false"); };
$("#drawerBtn").onclick = () => { $("#sidebar").classList.add("open"); $("#scrim").classList.add("show"); $("#drawerBtn").setAttribute("aria-expanded", "true"); };
$("#scrim").onclick = closeDrawer;
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawer(); });
$("#logoutBtn").onclick = () => { localStorage.removeItem("beastAccessKey"); state = null; showLogin(); toast("Logged out. Access key forgotten on this device."); };
$("#skillSearch").oninput = renderSkills;
const skillClearBtn = $("#skillSearchClear"); if (skillClearBtn) skillClearBtn.onclick = () => { $("#skillSearch").value = ""; if ($("#skillStateFilter")) $("#skillStateFilter").value = "all"; renderSkills(); $("#skillSearch").focus(); };
const skillFilterSel = $("#skillStateFilter"); if (skillFilterSel) skillFilterSel.onchange = renderSkills;
const boardFilterEl = $("#boardFilter");
if (boardFilterEl) boardFilterEl.oninput = () => { const v = boardFilterEl.value, pos = boardFilterEl.selectionStart; if (state) render(); boardFilterEl.focus(); boardFilterEl.setSelectionRange(pos, pos); };
const boardClearBtn = $("#boardFilterClear"); if (boardClearBtn) boardClearBtn.onclick = () => { boardFilterEl.value = ""; if (state) render(); boardFilterEl.focus(); };
// Show/hide password toggles (access key, global key, agent key)
document.querySelectorAll("[data-toggle-password]").forEach((b) => b.onclick = () => {
  const input = document.getElementById(b.dataset.togglePassword); if (!input) return;
  const show = input.type === "password"; input.type = show ? "text" : "password";
  b.textContent = show ? "Hide" : "Show"; b.setAttribute("aria-pressed", String(show));
});
const netRetryBtn = $("#netRetryBtn");
if (netRetryBtn) netRetryBtn.onclick = () => withBusy(netRetryBtn, async () => {
  try { await load(); toast("Connection wapas aa gayi."); }
  catch (e) { const k = classifyApiError(e.status); if (k === "login") showLogin(); else if (k === "locked") showLogin(e.message); else showNetError(e.message); }
});
const logToggleBtn = $("#logToggle"); if (logToggleBtn) logToggleBtn.onclick = () => { logShowAll = !logShowAll; renderLog(); };
$("#loginForm").onsubmit = async (e) => {
  e.preventDefault();
  // Memory only until /api/state succeeds (load persists it then) — a
  // wrong key is never written to localStorage.
  pendingAccessKey = $("#accessKey").value.trim();
  $("#loginErr").textContent = "";
  try { await load(); toast("Welcome to Main Office."); }
  catch (e) {
    pendingAccessKey = "";
    const k = classifyApiError(e.status);
    $("#loginErr").textContent = k === "login" ? "Wrong access key — check and try again."
      : k === "locked" ? e.message : `Connection problem: ${e.message}`;
  }
};
$("#missionObjective").addEventListener("input", saveDraft);
$("#missionForm").onsubmit = (e) => {
  e.preventDefault(); const fd = new FormData(e.target);
  setStatusLine("Working…", true); // optimistic feedback <=100ms
  act(async () => {
    const r = await api("/api/missions", { method: "POST", body: JSON.stringify({ factory: current, title: String(fd.get("objective")||"Task").slice(0,80), objective: fd.get("objective"), modelId: fd.get("modelId") || null }) });
    const keepLang = $("#voiceLang").value, keepModel = $("#missionModel").value;
    e.target.reset(); $("#voiceLang").value = keepLang; $("#missionModel").value = keepModel; clearDraft(); await load();
    if (!r.deduplicated && r.mission?.id) await runMissionById(r.mission.id); // run the mission just created, by id
    else toast(`Same task already exists — “${r.mission?.title || "Task"}” (${r.mission?.status || "queued"}). Card par Run dabao agar queued hai.`);
  });
};
$("#teamRequestForm").onsubmit = (e) => {
  e.preventDefault();
  const serviceId = $("#teamService").value, need = $("#teamNeed").value.trim();
  if (!serviceId || !need) { toast("Service aur need dono chahiye.", true); return; }
  act(async () => {
    const r = await api(`/api/factories/${current}/request-service`, { method: "POST", body: JSON.stringify({ serviceId, need }) });
    e.target.reset(); $("#teamService").value = serviceId; await load();
    toast(r.request?.status === "done" ? `Teammate helped: ${r.request.response?.summary || "done"}` : `Service request ${r.request?.status || "filed"} — team card par dekho.`, r.request?.status === "blocked");
  });
};

$("#globalKeyForm").onsubmit = (e) => {
  e.preventDefault(); const fd = new FormData(e.target);
  act(async () => { const r = await api("/api/settings/global-key", { method: "POST", body: JSON.stringify({ apiKey: fd.get("apiKey") }) }); e.target.reset(); await load(); toast(r.note || "Global key saved."); });
};
$("#waAgentKeyForm").onsubmit = (e) => {
  e.preventDefault(); const fd = new FormData(e.target);
  act(async () => { const r = await api("/api/settings/whatsapp-agent-key", { method: "POST", body: JSON.stringify({ apiKey: fd.get("apiKey") }) }); e.target.reset(); await load(); toast(r.note || "Agent key saved."); });
};
$("#clearWaAgentKeyBtn").onclick = () => act(async () => { const r = await api("/api/settings/whatsapp-agent-key/clear", { method: "POST", body: "{}" }); await load(); toast(r.note); });
let waAgentPolling = false;
async function waAgentPollOnce() {
  if (waAgentPolling) return null;
  waAgentPolling = true;
  try { return await api("/api/whatsapp/agent/poll", { method: "POST", body: JSON.stringify({ timeoutSec: 20 }) }); }
  finally { waAgentPolling = false; }
}
$("#waAgentPollBtn").onclick = () => act(async () => {
  const r = await waAgentPollOnce(); await load();
  toast(r.ok ? `Agent poll ok — ${r.updates} update(s).` : r.reason === "already-polling" ? "Ek poll pehle se chal raha hai." : `Agent poll: ${r.detail || r.reason}`, !r.ok && r.reason !== "already-polling");
});
let waAutoPollLoop = false;
$("#waAgentAutoPoll").onchange = async (e) => {
  if (waAutoPollLoop) return; // one loop only
  waAutoPollLoop = true;
  try { while (e.target.checked && state) {
    const r = await waAgentPollOnce().catch(() => null);
    if (r && (r.updates > 0 || !r.ok)) await load().catch(() => {});
    if (r && r.reason === "agent_key_not_configured") { e.target.checked = false; toast(r.detail, true); break; }
    await new Promise((res) => setTimeout(res, r && r.ok ? 1000 : 15000));
  } } finally { waAutoPollLoop = false; }
};
const githubTestBtn = $("#githubTestBtn");
if (githubTestBtn) githubTestBtn.onclick = () => act(async () => {
  const r = await api("/api/github/test");
  const el = $("#githubTestResult");
  if (r.ok) { el.textContent = `GitHub connected ✓ — logged in as ${r.login}.`; toast(`GitHub connected as ${r.login}.`); }
  else { el.textContent = `GitHub test failed: ${r.error || "not configured"}`; toast(`GitHub test failed: ${r.error || "not configured"}`, true); }
}, null, githubTestBtn);
$("#clearKeyBtn").onclick = () => act(async () => { const r = await api("/api/settings/global-key/clear", { method: "POST", body: "{}" }); await load(); toast(r.note); });
load().catch((e) => { const k = classifyApiError(e.status); if (k === "login") showLogin(); else if (k === "locked") showLogin(e.message); else showNetError(e.message); });
// Live updates: SSE is short-lived replay on serverless (Vercel), so poll
// /api/state as the fallback — 20s only while a mission is running/verify,
// else 60s. Skips hidden tabs, login screen, and typing.
function schedulePoll() {
  setTimeout(pollTick, state ? pollDelayMs(state) : 20000); // first tick soon after boot
}
function pollTick() {
  schedulePoll(); // always reschedule, even when this tick is skipped
  if (!state || document.hidden) return;
  if ([...document.querySelectorAll("audio")].some((a) => !a.paused)) return; // don't wipe playing voice note
  if (typeof noteRec !== "undefined" && noteRec) return;
  if (document.querySelector(".listening")) return;
  const tag = document.activeElement?.tagName;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;
  const agRunning = state.missions.filter((m) => m.status === "running" && m.antigravity?.interactionId);
  if (agRunning.length && !window.__agPolling) {
    window.__agPolling = true;
    (async () => { for (const m of agRunning) { try { await api(`/api/missions/${m.id}/poll`, { method: "POST", body: "{}" }); } catch {} } })()
      .finally(() => { window.__agPolling = false; load().catch(() => {}); });
    return;
  }
  load().catch(() => {});
}
schedulePoll();

// ---- Model switching -------------------------------------------------------
function modelOptions(selected, autoLabel) {
  const lanes = [...new Set(state.models.map((m) => m.lane))];
  return `<option value="">${autoLabel}</option>` + lanes.map((lane) =>
    `<optgroup label="${esc(state.models.find((m) => m.lane === lane).laneLabel)} lane">` +
    state.models.filter((m) => m.lane === lane).map((m) =>
      `<option value="${esc(m.id)}" ${m.id === selected ? "selected" : ""} ${m.callable ? "" : "disabled"}>${esc(m.name)} — ${m.usedToday || 0}${m.rpd == null ? "" : "/" + m.rpd.toLocaleString()} today · ${fmtRpd(m.rpd)}${m.callable ? "" : " (not a chat model)"}${m.idVerified ? "" : " · ID unverified"}${tierTag(m)}</option>`).join("") +
    `</optgroup>`).join("");
}
function renderModelSelectors() {
  if (!state.models) return;
  const keep = (el, html) => { if (document.activeElement !== el) el.innerHTML = html; };
  keep($("#missionModel"), modelOptions($("#missionModel").value, `Auto — factory/global/lane default (${state.effectiveModels[current].name})`));
  keep($("#globalModel"), modelOptions(state.settings.globalModelId, "Auto — lane default per factory"));
  keep($("#factoryModel"), modelOptions(state.settings.factoryModels?.[current], "Auto — global/lane default"));
  const eff = state.effectiveModels[current];
  $("#modelNote").textContent = `Effective now: ${eff.name} (${fmtRpd(eff.rpd)}, via ${eff.source}, calls ${eff.apiModel || "no verified ID"}). ${eff.note}`;
  renderVoiceSettings();
}
function applyModelFeedback(eff, scopeLabel) {
  if (!eff) return;
  state.effectiveModels[current] = eff; // immediate, before reload returns
  $("#modelNote").textContent = `Effective now: ${eff.name} (${fmtRpd(eff.rpd)}, via ${eff.source}, calls ${eff.apiModel || "no verified ID"}). ${eff.note}`;
  const effUse = state.models?.find((m) => m.id === eff.modelId)?.usedToday || 0;
  $("#modelChip").innerHTML = `⚙ ${esc(eff.name)} <small>· ${effUse}${eff.rpd == null ? "" : "/" + eff.rpd.toLocaleString()} used today · ${fmtRpd(eff.rpd)} · via ${esc(eff.source)} · ${esc(eff.apiModel || "no verified ID")}${tierTag(eff)}</small>`;
  toast(`${scopeLabel} model: ${eff.name} — effective now (${fmtRpd(eff.rpd)}, via ${eff.source}).`);
}
$("#globalModel").onchange = (e) => act(async () => {
  const r = await api("/api/settings/model", { method: "POST", body: JSON.stringify({ scope: "global", modelId: e.target.value || null }) });
  e.target.blur(); applyModelFeedback(r.effectiveModels?.[current], "Global"); await load();
});
$("#factoryModel").onchange = (e) => act(async () => {
  const r = await api("/api/settings/model", { method: "POST", body: JSON.stringify({ scope: "factory", factory: current, modelId: e.target.value || null }) });
  e.target.blur(); applyModelFeedback(r.effective, state.factories.find((x) => x.slug === current)?.name || "Factory"); await load();
});
$("#missionModel").onchange = (e) => {
  const m = state.models.find((x) => x.id === e.target.value);
  toast(m ? `This task will run on ${m.name} (${fmtRpd(m.rpd)})${tierTag(m)}.` : `This task uses the auto default: ${state.effectiveModels[current].name}.`);
};

// ---- Voice A-to-Z ----------------------------------------------------------
// Recognition + synthesis are browser-native (zero quota). Where the
// browser lacks an API we say so honestly; typing always works.
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const canListen = Boolean(SR), canSpeak = "speechSynthesis" in window, canRecord = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
function voiceSettings() { return state?.settings?.factoryVoice?.[current] || state?.settings?.voice || { lang: "ur-PK", voiceURI: "", rate: 1, pitch: 1, autoRead: false }; }
function voiceSupportText() {
  const bits = [];
  bits.push(canListen ? "Voice input: available in this browser." : "Voice input: NOT available in this browser (recognition unsupported) — typing works, try Chrome/Edge for dictation.");
  bits.push(canSpeak ? "Voice output: available." : "Voice output: NOT available in this browser.");
  bits.push(canRecord ? "Voice notes: recording available." : "Voice notes: recording NOT available in this browser.");
  bits.push("Transcription is browser-only — no model quota is spent on voice.");
  return bits.join(" ");
}
function listenOnce({ lang, onText, onState }) {
  if (!canListen) { onState(voiceSupportText()); return null; }
  const rec = new SR();
  rec.lang = lang; rec.interimResults = true; rec.continuous = false;
  let finalText = "";
  rec.onresult = (e) => {
    let interim = "";
    for (const r of e.results) { if (r.isFinal) finalText += r[0].transcript; else interim += r[0].transcript; }
    onText((finalText + interim).trim(), Boolean(finalText));
  };
  let settled = false;
  const finish = (msg) => { if (settled) return; settled = true; onState(msg); };
  rec.onerror = (e) => finish(e.error === "not-allowed" || e.error === "service-not-allowed"
    ? "Microphone permission denied — allow mic access in the browser, or type instead."
    : `Voice input error: ${e.error}. Typing still works.`);
  rec.onend = () => finish(finalText ? `Heard: “${finalText.trim()}”` : "Listening stopped — nothing heard.");
  try { rec.start(); onState("Listening… bolo"); } catch { finish("Could not start microphone."); }
  return rec;
}
let dictateRec = null;
$("#dictateBtn").onclick = () => {
  if (dictateRec) { dictateRec.stop(); dictateRec = null; $("#dictateBtn").classList.remove("listening"); return; }
  $("#dictateBtn").classList.add("listening");
  const baseObjective = $("#missionObjective").value.trim();
  dictateRec = listenOnce({
    lang: $("#voiceLang").value,
    onText: (text) => { if (!$("#missionTitle").value) $("#missionTitle").value = text.slice(0, 80); $("#missionObjective").value = baseObjective ? baseObjective + " " + text : text; saveDraft(); },
    onState: (msg) => { $("#dictateState").textContent = msg + " Edit before adding — nothing is submitted automatically."; $("#dictateBtn").classList.remove("listening"); dictateRec = null; },
  });
  if (!dictateRec) $("#dictateBtn").classList.remove("listening");
};
let commandRec = null;
$("#commandBtn").onclick = () => {
  if (commandRec) { commandRec.stop(); commandRec = null; $("#commandBtn").classList.remove("listening"); return; }
  $("#commandBtn").classList.add("listening");
  let heard = "", fired = false;
  commandRec = listenOnce({
    lang: $("#voiceLang").value,
    onText: (text, isFinal) => { heard = text; $("#voiceState").textContent = `“${text}”${isFinal ? " — confirm karo, voice khud side-effect nahi chalata" : ""}`;
      if (isFinal && !fired) { fired = true; pendingVoiceCommand = text; $("#voiceConfirmRow").hidden = false; } },
    onState: (msg) => { if (!heard) $("#voiceState").textContent = msg; $("#commandBtn").classList.remove("listening"); commandRec = null; },
  });
  if (!commandRec) $("#commandBtn").classList.remove("listening");
};
let pendingVoiceCommand = null;
$("#voiceConfirmBtn").onclick = () => { const t = pendingVoiceCommand; pendingVoiceCommand = null; $("#voiceConfirmRow").hidden = true; if (t) runVoiceCommand(t); };
$("#voiceCancelBtn").onclick = () => { pendingVoiceCommand = null; $("#voiceConfirmRow").hidden = true; $("#voiceState").textContent = "Voice command cancelled — kuch nahi chalaya."; };
let voiceCommandBusy = false;
async function runVoiceCommand(text) {
  if (voiceCommandBusy) return;
  voiceCommandBusy = true;
  try { await runVoiceCommandInner(text); }
  catch (e) { $("#voiceState").textContent = `Voice command failed: ${e.message}`; toast(e.message, true); }
  finally { voiceCommandBusy = false; }
}
async function runVoiceCommandInner(text) {
  const { command } = await api("/api/voice/command", { method: "POST", body: JSON.stringify({ text }) });
  $("#voiceState").textContent = `“${text}” → ${command.message}`;
  if (!command.recognized) { speak(command.message); return; }
  if (command.action === "switch-factory") { goFactory(command.factory); speak(command.message); }
  else if (command.action === "create-task") {
    if (command.factory) { setCurrentFactory(command.factory); canonicalizeHash(current); }
    await api("/api/missions", { method: "POST", body: JSON.stringify({ factory: current, title: command.title.slice(0, 80), objective: command.title }) });
    await load(); speak(`Task created in ${current.replace(/-/g, " ")}: ${command.title}`);
  } else if (command.action === "run-task") {
    if (command.factory) { setCurrentFactory(command.factory); canonicalizeHash(current); }
    const r = await api("/api/run-next", { method: "POST", body: JSON.stringify({ factory: current }) });
    await load(); speak(r.evidence?.summary || `Run finished: ${r.reason || "done"}`);
  } else if (command.action === "read-status") { if (command.factory) goFactory(command.factory); readStatus(); }
  else if (command.action === "stop-reading") window.speechSynthesis?.cancel();
}
function speak(text, overrides = null) {
  if (!canSpeak) { $("#voiceState").textContent = "Voice output not available in this browser."; return; }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(String(text).slice(0, 1200));
  const v = { ...voiceSettings(), ...(overrides || {}) };
  u.lang = v.lang; u.rate = v.rate; u.pitch = v.pitch;
  const voices = speechSynthesis.getVoices();
  const voice = voices.find((x) => x.voiceURI === v.voiceURI)
    || voices.find((x) => x.lang?.toLowerCase().startsWith(v.lang.slice(0, 2)));
  if (voice) u.voice = voice;
  const warn = $("#voiceUrduWarn");
  if (warn) warn.textContent = v.lang === "ur-PK" && !voices.some((x) => x.lang?.toLowerCase().startsWith("ur"))
    ? "Is browser mein Urdu voice nahi hai — Urdu text English voice mein ajeeb lagega. English summary ya Roman Urdu behtar hai." : "";
  // Chunk long text by sentence (browser TTS truncates long utterances).
  const chunks = String(text).slice(0, 4000).match(/[^.!?۔]+[.!?۔]*/g) || [String(text)];
  for (const c of chunks.map((x) => x.trim()).filter(Boolean)) {
    const part = new SpeechSynthesisUtterance(c.slice(0, 220));
    part.lang = v.lang; part.rate = v.rate; part.pitch = v.pitch; if (voice) part.voice = voice;
    speechSynthesis.speak(part);
  }
}
function readStatus() {
  const f = state.factories.find((x) => x.slug === current);
  const ms = state.missions.filter((m) => m.factory === current);
  const counts = ["queued", "running", "verify", "done", "blocked"].map((s) => `${ms.filter((m) => m.status === s).length} ${s}`).join(", ");
  const eff = state.effectiveModels[current];
  speak(`${f.name}. Model ${eff.name}, ${eff.rpd == null ? "daily limit not in study" : eff.rpd + " requests per day"}. Missions: ${counts}.`);
}
$("#readStatusBtn").onclick = readStatus;
$("#stopReadBtn").onclick = () => window.speechSynthesis?.cancel();
// Voice settings UI
function renderVoiceSettings() {
  $("#voiceSupport").textContent = voiceSupportText();
  $("#dictateBtn").disabled = !canListen; $("#commandBtn").disabled = !canListen;
  if (!canListen) { $("#dictateBtn").title = "Speech recognition not supported in this browser"; $("#commandBtn").title = $("#dictateBtn").title; }
  const scope = $("#voiceScope").value;
  const v = scope === "factory" ? voiceSettings() : (state.settings.voice || voiceSettings());
  const langCtx = scope + ":" + current;
  if (document.activeElement !== $("#voiceLang") && renderVoiceSettings._langCtx !== langCtx) {
    $("#voiceLang").value = v.lang; renderVoiceSettings._langCtx = langCtx;
  }
  const voices = canSpeak ? speechSynthesis.getVoices() : [];
  const sel = $("#ttsVoice");
  if (document.activeElement !== sel) {
    sel.innerHTML = `<option value="">Browser default voice</option>` + voices.map((x) =>
      `<option value="${esc(x.voiceURI)}" ${x.voiceURI === v.voiceURI ? "selected" : ""}>${esc(x.name)} (${esc(x.lang)})</option>`).join("");
  }
  $("#ttsRate").value = v.rate; $("#ttsPitch").value = v.pitch;
  $("#rateVal").textContent = `${Number(v.rate).toFixed(1)}×`; $("#pitchVal").textContent = Number(v.pitch).toFixed(1);
  $("#autoRead").checked = Boolean(v.autoRead);
}
if (canSpeak) speechSynthesis.onvoiceschanged = () => state && renderVoiceSettings();
$("#voiceScope").onchange = renderVoiceSettings;
$("#ttsRate").oninput = (e) => $("#rateVal").textContent = `${Number(e.target.value).toFixed(1)}×`;
$("#ttsPitch").oninput = (e) => $("#pitchVal").textContent = Number(e.target.value).toFixed(1);
$("#saveVoice").onclick = () => act(async () => {
  const scope = $("#voiceScope").value;
  await api("/api/settings/voice", { method: "POST", body: JSON.stringify({ scope, factory: current, voice: {
    lang: $("#voiceLang").value, voiceURI: $("#ttsVoice").value,
    rate: Number($("#ttsRate").value), pitch: Number($("#ttsPitch").value), autoRead: $("#autoRead").checked } }) });
  $("#voiceSettingsState").textContent = `Saved for ${scope === "factory" ? current.replace(/-/g, " ") : "all factories"}.`;
  await load();
});
$("#testVoice").onclick = () => speak($("#voiceLang").value === "ur-PK" ? "WAIS Studio tayyar hai. Main Office se report." : "WAIS Studio is ready. Reporting from Main Office.",
  { lang: $("#voiceLang").value, voiceURI: $("#ttsVoice").value, rate: Number($("#ttsRate").value), pitch: Number($("#ttsPitch").value) });
// Voice notes: MediaRecorder audio + browser-recognition transcript.
// Transcription is browser-only by design — no model quota is ever spent.
let noteRec = null;
async function toggleVoiceNote(missionId, btn) {
  if (noteRec) { noteRec.stop(); return; }
  if (!canRecord) { toast("Voice note recording is not available in this browser.", true); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { toast("Microphone permission denied — allow mic access to record a voice note.", true); return; }
  const chunks = []; const started = Date.now(); let transcript = "";
  const mr = new MediaRecorder(stream);
  mr.ondataavailable = (e) => chunks.push(e.data);
  mr.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop()); noteRec = null; btn.textContent = "Voice note"; btn.classList.remove("listening");
    const blob = new Blob(chunks, { type: mr.mimeType || "audio/webm" });
    const dataUrl = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
    try {
      const r = await api(`/api/missions/${missionId}/voice-notes`, { method: "POST", body: JSON.stringify({
        mime: blob.type, durationSec: Math.round((Date.now() - started) / 1000), transcript, dataUrl }) });
      if (r.storage?.includes("ephemeral")) $("#voiceState").textContent = "Voice note saved. Note: audio storage is ephemeral until DATABASE_URL (Postgres) is set.";
      await load();
    } catch (e) { toast(`Voice note save failed: ${e.message}`, true); }
  };
  noteRec = mr; mr.start(); btn.textContent = "Stop & save note"; btn.classList.add("listening");
  if (canListen) listenOnce({ lang: $("#voiceLang").value, onText: (t) => transcript = t, onState: () => {} });
}

// ---- Client projects --------------------------------------------------------
function renderMines() {
  const el = $("#mines"); if (!el || !state.mines) return;
  el.innerHTML = state.mines.map((m) => `<div class="skill"><a href="${safeUrl(m.url)}" target="_blank" rel="noopener">${esc(m.name)}</a><p>${esc(m.what)}</p><p>${esc(m.why)}</p></div>`).join("");
}
const crDrafts = {}; // change-request drafts survive the poll re-render
const PROJECT_STAGES = ["intake", "spec", "spec-approval", "build", "qa", "deploy-approval", "handover", "maintenance"];
// Mirror of the server push gate (qa+security+video+deploy verified +
// deploy approval) so the button can say exactly what is missing.
function pushMissingFor(ms, deployApproved) {
  const missing = [];
  for (const factory of ["qa", "security", "video", "deploy"]) {
    const fms = ms.filter((m) => m.factory === factory);
    if (!fms.some((m) => m.status === "done"))
      missing.push(`${factory} not verified${fms.length ? ` (${fms.map((m) => m.status).join(", ")})` : " (no mission)"}`);
  }
  if (!deployApproved) missing.push("deploy approval");
  return missing;
}
function handoverDraftLabel(p, done, total) {
  const draft = PROJECT_STAGES.indexOf(p.stage) < PROJECT_STAGES.indexOf("handover");
  return draft ? `DRAFT · ${done}/${total} done` : null;
}
function renderProjects() {
  const el = $("#projects"); if (!el) return;
  el.querySelectorAll("[id^='cr-']").forEach((input) => { if (input.value) crDrafts[input.id.slice(3)] = { detail: input.value, kind: document.querySelector(`#crk-${CSS.escape(input.id.slice(3))}`)?.value || "bug" }; });
  if (!state.projects?.length) { el.innerHTML = '<p class="muted">No client projects yet — create the first one above.</p>'; return; }
  el.innerHTML = state.projects.map((p) => {
    const client = state.clients.find((c) => c.id === p.clientId);
    const allMs = state.missions.filter((m) => m.projectId === p.id);
    const ms = allMs.filter((m) => m.status !== "superseded");
    const supersededCount = allMs.length - ms.length;
    const done = ms.filter((m) => m.status === "done").length;
    const approved = (gate) => state.approvals?.some((a) => a.projectId === p.id && a.gate === gate);
    const deployApproved = approved("deploy");
    const ghConfigured = Boolean(state.settings?.githubConfigured);
    const blockedMs = ms.filter((m) => ["blocked", "failed"].includes(m.status) && (m.recoveryEligible || m.workerRepairEligible || m.workerBlocker || (m.requestCount || 0) < 2 || retryWaitMs(m.nextRetryAt)));
    const pushMissing = pushMissingFor(ms, deployApproved);
    const pushReady = pushMissing.length === 0;
    const draftLabel = handoverDraftLabel(p, done, ms.length);
    const stageIdx = Math.max(0, PROJECT_STAGES.indexOf(p.stage));
    const stepper = `<div class="pipeline-stepper" aria-label="Pipeline stage ${esc(p.stage)}">${PROJECT_STAGES.map((st, i) =>
      `<div class="pipe-step ${i < stageIdx ? "done" : i === stageIdx ? "current" : ""}"><div class="pipe-node" aria-hidden="true">${i < stageIdx ? "✓" : i + 1}</div>${esc(st.replace("-approval", " ✓"))}</div>`).join("")}</div>`;
    return `<div class="mission tilt-card"><strong>${esc(p.name)}</strong> <span class="badge">${esc(p.stage)}</span>${stepper}
      <small>${esc(client?.name || "")}${client?.business ? " · " + esc(client.business) : ""} · features: ${esc((p.intake?.features || []).join(", ") || "—")} · tasks ${done}/${ms.length} done${supersededCount ? ` · ${supersededCount} superseded duplicate(s) (recorded, not counted)` : ""} · spec ${approved("spec") ? "approved ✓" : "not approved"} · deploy ${approved("deploy") ? "approved ✓" : "not approved"}</small>
      <div class="acts">
        <button data-pipe="${p.id}" class="primary small">▶ Run pipeline</button>
        ${approved("spec") ? "" : `<button data-gate="${p.id}:spec">✓ Approve spec</button>`}
        ${approved("deploy") ? "" : `<button data-gate="${p.id}:deploy">✓ Approve deploy</button>`}
        <button data-github-push="${p.id}" class="primary small" ${pushReady ? "" : `disabled title="Push locked — missing: ${esc(pushMissing.join("; "))}"`}>⬆ Push to GitHub${pushReady && !ghConfigured ? " (dry-run preview)" : ""}</button>
        <button data-report="${p.id}">Progress report</button>
        <button data-handover="${p.id}" ${draftLabel ? `title="Not final — project stage is ${esc(p.stage)}"` : ""}>Handover bundle${draftLabel ? ` (${draftLabel})` : ""}</button>
      </div>
      ${pushReady ? (ghConfigured ? '<small>GitHub configured ✓ — push auto-creates a private repo.</small>' : '<small>GitHub not configured — push is a dry-run preview, nothing is pushed.</small>') : `<small class="push-missing">Push locked — missing: ${esc(pushMissing.join("; "))}.</small>`}
      ${p.github?.url ? `<div class="ev">GitHub: <a href="${safeUrl(p.github.url)}" target="_blank" rel="noopener">${esc(p.github.owner || "")}/${esc(p.github.repo || "")}</a> · branch ${esc(p.github.branch || "")} · commit ${esc(String(p.github.commitSha || "").slice(0, 12))}${p.github.pr ? ` · <a href="${safeUrl(p.github.pr.url)}" target="_blank" rel="noopener">PR #${esc(p.github.pr.number)} (${esc(p.github.pr.state || "open")})</a>` : ""}</div>` : ""}
      ${p.github?.prError ? `<div class="err">PR nahi ban saka: ${esc(p.github.prError)} — repo/branch push ho chuka hai, PR GitHub par manually banao.</div>` : ""}
      ${blockedMs.map((m) => { const wait = retryWaitMs(m.nextRetryAt);
        const ctl = m.workerBlocker?.kind === "human-decision"
          ? `<br><span class="decision-needed">Decision needed: ${esc(m.workerBlocker.decision)} — use the ${esc(m.workerBlocker.control)}</span>`
          : m.workerRepairEligible && m.workerBlocker?.kind === "repair"
            ? ` <button data-worker-repair-project="${m.id}" class="primary small">Repair &amp; requeue (${m.workerRepairCount || 0}/${m.workerRepairCap || 2})</button>`
            : ` <button data-recover-project="${m.id}" class="primary small" ${wait ? `disabled title="Provider backoff — ${esc(retryCountdown(m.nextRetryAt))}"` : ""}>${wait ? `Retry at ${new Date(m.nextRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Switch model, requeue &amp; run"}</button>`;
        return `<div class="ev">⚠ ${esc(m.factory)} blocked: ${esc(String(m.blockedReason || "").slice(0, 160))}${wait ? `<br><span class="retry-line">waiting: provider retry at ${esc(m.nextRetryAt)} · retry ${m.providerRetryCount || 0}/${m.providerRetryCap || 6} · ${esc(retryCountdown(m.nextRetryAt))}</span>` : ""}${ctl}</div>`; }).join("")}
      <div class="voice-row"><input id="cr-${p.id}" placeholder="Change request — bug or new feature detail" aria-label="Change request detail" value="${esc(crDrafts[p.id]?.detail || "")}">
      <select id="crk-${p.id}" aria-label="Change request kind">${["bug", "feature", "improvement"].map((k) => `<option value="${k}" ${crDrafts[p.id]?.kind === k ? "selected" : ""}>${k}</option>`).join("")}</select>
      <button data-cr="${p.id}">+ Change request</button></div>
    </div>`;
  }).join("");
  el.querySelectorAll("[id^='cr-']").forEach((input) => input.oninput = () => { crDrafts[input.id.slice(3)] = { detail: input.value, kind: document.querySelector(`#crk-${CSS.escape(input.id.slice(3))}`)?.value || "bug" }; });
  const out = (obj, title = "Project output") => {
    const wrap = $("#projectOutWrap"); wrap.classList.remove("hidden");
    $("#projectOutTitle").textContent = title;
    $("#projectOutSummary").textContent = obj?.label || obj?.nextAction || obj?.summary || obj?.stage
      ? [obj.label, obj.stage && `Stage: ${obj.stage}`, obj.summary, obj.nextAction && `Next: ${obj.nextAction}`].filter(Boolean).join(" · ")
      : "Tafseel neeche Raw JSON mein hai — band karne ke liye ✕ Close.";
    $("#projectOut").textContent = JSON.stringify(obj, null, 1);
    wrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  el.querySelectorAll("[data-pipe]").forEach((b) => b.onclick = () => act(async () => {
    toast("Pipeline step — one mission, phir verify tumhara…");
    const r = await api(`/api/projects/${b.dataset.pipe}/run-pipeline`, { method: "POST", body: JSON.stringify({ step: true }) });
    await load(); out(r, "Pipeline step"); toast(r.nextAction || r.steps?.[r.steps.length - 1] || "Pipeline step done.");
  }));
  el.querySelectorAll("[data-gate]").forEach((b) => b.onclick = () => act(async () => {
    const [pid, gate] = b.dataset.gate.split(":");
    await api(`/api/projects/${pid}/approve`, { method: "POST", body: JSON.stringify({ gate }) }); await load();
  }, "Gate approved. Run pipeline to continue."));
  el.querySelectorAll("[data-github-push]").forEach((b) => b.onclick = () => act(async () => {
    const r = await api(`/api/projects/${b.dataset.githubPush}/github-push`, { method: "POST", body: "{}" });
    await load(); out(r, r.dryRun ? "GitHub push — dry-run preview" : "GitHub push — done");
    toast(r.dryRun ? (r.note || "Dry-run preview — nothing pushed.") : `Pushed to ${r.owner}/${r.repo} · commit ${String(r.commitSha || "").slice(0, 12)}${r.pr ? ` · PR #${r.pr.number} (${r.pr.state || "open"})` : r.prError ? ` · PR failed: ${r.prError}` : ""}`, Boolean(r.prError));
  }, null, b));
  el.querySelectorAll("[data-recover-project]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.recoverProject, { modelId: "flash-lite-3-5" }), null, b));
  el.querySelectorAll("[data-worker-repair-project]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.workerRepairProject, { workerRepair: true }), null, b));
  el.querySelectorAll("[data-report]").forEach((b) => b.onclick = () => act(async () => out(await api(`/api/projects/${b.dataset.report}/report`), "Progress report"), null, b));
  el.querySelectorAll("[data-handover]").forEach((b) => b.onclick = () => act(async () => { const r = await api(`/api/projects/${b.dataset.handover}/handover`); out(r, r.draft ? `Handover bundle — ${r.label || "DRAFT"}` : "Handover bundle"); }, null, b));
  el.querySelectorAll("[data-cr]").forEach((b) => b.onclick = () => act(async () => {
    const detail = document.querySelector(`#cr-${CSS.escape(b.dataset.cr)}`).value.trim();
    if (!detail) { toast("Change request detail likho pehle.", true); return; }
    const kind = document.querySelector(`#crk-${CSS.escape(b.dataset.cr)}`).value;
    await api(`/api/projects/${b.dataset.cr}/change-requests`, { method: "POST", body: JSON.stringify({ kind, detail }) });
    delete crDrafts[b.dataset.cr]; document.querySelector(`#cr-${CSS.escape(b.dataset.cr)}`).value = ""; await load(); toast("Change request added — work + regression QA missions queued.");
  }));
}
$("#projectForm").onsubmit = (e) => {
  e.preventDefault();
  act(async () => {
    await api("/api/projects", { method: "POST", body: JSON.stringify({
      clientName: $("#clientName").value, business: $("#clientBusiness").value,
      projectName: $("#projectName").value, intake: { features: $("#projectFeatures").value } }) });
    e.target.reset(); await load(); toast("Client project created — Run pipeline to start the spec mission.");
  });
};

const projectOutCloseBtn = $("#projectOutClose");
if (projectOutCloseBtn) projectOutCloseBtn.onclick = () => $("#projectOutWrap")?.classList.add("hidden");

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
  const running = state.missions.filter((m) => m.status === "running");
  const verify = state.missions.filter((m) => m.status === "verify");
  const blocked = state.missions.filter((m) => ["blocked", "failed"].includes(m.status));
  if (running.length) setStatusLine(`Working… ${running.length} task${running.length > 1 ? "s" : ""} running`, true);
  else if (verify.length) setStatusLine(`Done — ${verify.length} result${verify.length > 1 ? "s" : ""} waiting for your verify`);
  else if (blocked.length) setStatusLine(`${blocked.length} task${blocked.length > 1 ? "s" : ""} blocked — card par wajah aur recovery hai`);
  else setStatusLine("Ready");
}
// Diff-before-DOM-write: unchanged poll = zero DOM writes (no scroll jump,
// no selection loss). Signature excludes static catalogue payload.
let lastRenderSig = "";
function renderIfChanged() {
  const { skills, mines, ...rest } = state || {};
  const sig = JSON.stringify(rest) + "|" + current + "|" + activeTab + "|" + ($("#boardFilter")?.value || "");
  if (sig === lastRenderSig && !$("#app").classList.contains("hidden")) { updateStatusLine(); return; }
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
  const items = [
    { label: "Studio — give a task", hint: "section", run: () => { setActiveTab("work"); $("#missionObjective")?.focus(); } },
    { label: "Projects", hint: "section", run: () => setActiveTab("projects") },
    { label: "Skills", hint: "section", run: () => setActiveTab("skills") },
    { label: "Settings", hint: "section", run: () => setActiveTab("setup") },
    { label: "Ask for help", hint: "section", run: () => setActiveTab("team") },
    { label: "Toggle theme", hint: "action", run: () => themeBtn?.click() },
  ];
  for (const f of state?.factories || []) items.push({ label: f.name.replace(" Factory", ""), hint: "specialist", run: () => { setActiveTab("work"); goFactory(f.slug); } });
  for (const pr of state?.projects || []) items.push({ label: pr.name || pr.projectName || "Project", hint: "project", run: () => setActiveTab("projects") });
  return items;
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
    const card = e.target.closest?.(".tilt-card,.skill,.team-node");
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
