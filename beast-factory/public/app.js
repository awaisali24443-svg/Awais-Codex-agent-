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
const key = () => localStorage.getItem("beastAccessKey") || "";
// 401 means access key; anything else (offline, 5xx, bad JSON) is a
// connection problem and must never dump the user back at login.
function classifyApiError(status) { return status === 401 ? "login" : "net"; }
async function api(path, opts = {}) {
  let r;
  try { r = await fetch(path, { ...opts, headers: { "content-type": "application/json", "x-access-key": key(), ...(opts.headers || {}) } }); }
  catch { const e = new Error("Network error — server tak pohanch nahi ho rahi."); e.status = 0; throw e; }
  if (r.status === 401) { showLogin(); const e = new Error("unauthorized"); e.status = 401; throw e; }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || `Server error (${r.status})`); e.status = r.status; throw e; }
  return j;
}
function showLogin() { $("#skeleton")?.classList.add("hidden"); $("#netError")?.classList.add("hidden"); $("#login").classList.remove("hidden"); $("#app").classList.add("hidden"); $("#mobileNav")?.classList.add("hidden"); $("#logoutBtn").classList.add("hidden"); document.title = "WAIS Studio — Sign in"; }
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
      if (classifyApiError(e.status) === "net" && !state) showNetError(e.message);
      toast(e.message, true); return null;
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
async function load() {
  state = await api("/api/state");
  const fromHash = factoryFromHash();
  if (state.factories.some((x) => x.slug === fromHash)) setCurrentFactory(fromHash);
  else setCurrentFactory("main-office"); // unknown slug -> Main Office
  canonicalizeHash(current);
  $("#skeleton")?.classList.add("hidden");
  $("#login").classList.add("hidden"); $("#netError")?.classList.add("hidden"); $("#app").classList.remove("hidden"); $("#mobileNav")?.classList.remove("hidden"); $("#logoutBtn").classList.remove("hidden");
  render();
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
document.querySelectorAll("#mobileNav [data-tab]").forEach((b) => b.onclick = () => setActiveTab(b.dataset.tab));
setActiveTab("work");
const statusBadgeClass = (s) => s === "done" ? "ok" : ["blocked", "failed"].includes(s) ? "bad" : s === "verify" ? "warn" : "";
let lastRenderedFactory = null;
function render() {
  const f = state.factories.find((x) => x.slug === current) || state.factories[0];
  if (lastRenderedFactory && lastRenderedFactory !== f.slug) clearSkillSearch();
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
  const strip = $("#factoryStrip");
  if (strip) {
    strip.innerHTML = state.factories.map((x) => `<button type="button" class="strip-chip ${x.slug === current ? "active" : ""}" data-strip="${esc(x.slug)}" aria-label="Open ${esc(x.name)}">${esc(x.icon)} ${esc(x.name.replace(" Factory", ""))}</button>`).join("");
    strip.querySelectorAll("[data-strip]").forEach((b) => b.onclick = () => goFactory(b.dataset.strip));
  }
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
  $("#quotaBox").innerHTML = state.quota.map((q) => { const pct = q.budget ? Math.min(100, q.used / q.budget * 100) : 0; return `<div class="meter ${pct >= 95 ? "danger" : pct >= 80 ? "warn" : ""}"><small><span><strong>${esc(q.label)}</strong> · ${esc(q.models.join(", "))}</span><span class="quota-num">${q.used}/${q.budget.toLocaleString()} today · ${q.remaining.toLocaleString()} left (${pct.toFixed(pct && pct < 1 ? 1 : 0)}%)</span></small><div class="bar" role="progressbar" aria-label="${esc(q.label)} quota" aria-valuenow="${q.used}" aria-valuemax="${q.budget}"><div class="fill" style="width:${pct}%"></div></div></div>`; }).join("");
  const cols = [["queued", "Queued"], ["running", "Running"], ["verify", "Verify"], ["done", "Done"]];
  const boardOpen = captureOpen($("#board"));
  $("#board").innerHTML = cols.map(([s, label]) => {
    const bf = ($("#boardFilter")?.value || "").toLowerCase();
    const all = state.missions.filter((m) => m.factory === current && (m.status === s || (s === "queued" && ["blocked", "failed"].includes(m.status)))
      && (!bf || (m.title + " " + m.objective + " " + m.status).toLowerCase().includes(bf)));
    const ms = [...all].reverse().slice(0, 20); // newest first, board stays usable
    return `<div class="col"><h3>${label} (${all.length})</h3>${ms.map((m) => `<div class="mission" data-status="${esc(m.status)}"><div class="m-title"><strong>${esc(m.title)}</strong> <span class="badge ${statusBadgeClass(m.status)}">${esc(m.status)}</span></div>${expandable(m.objective, "objective")}${m.blockedReason ? expandable(m.blockedReason, "err") : ""}${m.evidence ? expandable(m.evidence.summary, "ev") + `<details><summary>Full result</summary>${(m.evidence.artifacts || []).length ? `<p><strong>Artifacts:</strong><br>${m.evidence.artifacts.map(esc).join("<br>")}</p>` : ""}${(m.evidence.evidence || []).length ? `<p><strong>Evidence:</strong><br>${m.evidence.evidence.map(esc).join("<br>")}</p>` : ""}${(m.evidence.risks || []).length ? `<p><strong>Risks:</strong><br>${m.evidence.risks.map(esc).join("<br>")}</p>` : ""}${m.evidence.next ? `<p><strong>Next:</strong> ${esc(m.evidence.next)}</p>` : ""}${m.skillsApplied?.length ? `<p><strong>Skills applied:</strong><br>${m.skillsApplied.map((x) => `${esc(x.skill)} — ${esc(x.how)}`).join("<br>")}</p>` : ""}</details>` : ""}${m.antigravity ? `<div class="model-line">◆ Antigravity sandbox agent · ${esc(m.antigravity.status || "running")}${m.status === "running" ? " · polling automatically (no extra request)" : ""}<br><small>interaction ${esc(String(m.antigravity.interactionId || "").slice(0, 18))}… · environment ${esc(String(m.antigravity.environmentId || "—").slice(0, 18))}… · steps ${m.antigravity.stepsCount || 0}${m.antigravity.stepTypes && Object.keys(m.antigravity.stepTypes).length ? " (" + esc(Object.entries(m.antigravity.stepTypes).map(([k, v]) => `${k}×${v}`).join(", ")) + ")" : ""} · polls ${m.antigravity.polls || 0}${m.antigravity.lastPollError ? " · last poll error: " + esc(m.antigravity.lastPollError) : ""}</small></div>` : ""}${m.autoRecovery ? `<div class="model-line">↻ Auto-recovery: ${esc(m.autoRecovery.fromModelId)} ${esc(m.autoRecovery.cause)} → completed on ${esc(m.autoRecovery.toModelId)} (repair request, both requests in ledger)</div>` : ""}${m.effectiveModel ? `<div class="model-line">Model: ${esc(m.effectiveModel.name)} · ${fmtRpd(m.effectiveModel.rpd)} · via ${esc(m.effectiveModel.source)}${tierTag(m.effectiveModel)}</div>` : ""}<small>Requests: ${m.requestCount || 0}${(m.requests || []).some((r) => r.reason !== "mission") ? " (incl. repair)" : ""} · one request = one complete task</small>${m.skillsApplied?.length ? `<div class="ev">Skills applied: ${m.skillsApplied.map((x) => esc(x.skill)).join(", ")}</div>` : m.injectedSkills?.length ? `<small>Skills injected: ${m.injectedSkills.map(esc).join(", ")}</small>` : ""}<div class="acts">${m.antigravity && m.status === "running" ? `<button data-poll="${m.id}">↻ Poll Antigravity</button>` : ""}${m.antigravity?.environmentId ? `<button data-files="${m.id}">⬇ Sandbox files</button>` : ""}${m.evidence ? `<button data-read="${m.id}">Read result</button>` : ""}<button data-note="${m.id}">Voice note</button>${m.status === "verify" ? `<button data-verify="${m.id}">✓ Verify &amp; close</button><button data-reject="${m.id}">✗ Send back (repair)</button>` : ""}${["blocked", "failed"].includes(m.status) && ((m.requestCount || 0) < 2 || m.recoveryEligible) ? `<button data-requeue="${m.id}">↻ Requeue</button>${(m.recoveryEligible || /Gemini API (403|404|429|503)|\b503\b|UNAVAILABLE|overloaded|quota|tier|permission|timed out|timeout|high demand|Antigravity/i.test(m.blockedReason || "")) && (m.requestCount || 0) < 3 ? `<button data-recover="${m.id}" class="primary small">Switch to 3.5 Flash Lite &amp; requeue</button>` : ""}` : ""}</div>${(m.voiceNotes || []).map((n) => `<div class="voice-note">Voice note · ${esc(n.at.slice(0, 16).replace("T", " "))}${n.transcript ? ` — “${esc(n.transcript)}”` : ""}${n.hasAudio ? ` <button data-play="${m.id}:${n.id}">Play</button><span id="audio-${n.id}"></span>` : ""}</div>`).join("")}</div>`).join("") || '<p class="muted">Empty</p>'}${all.length > 20 ? `<p class="muted">Showing newest 20 of ${all.length}.</p>` : ""}</div>`;
  }).join("");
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
  document.querySelectorAll("[data-requeue]").forEach((b) => b.onclick = () => act(async () => { await api(`/api/missions/${b.dataset.requeue}/requeue`, { method: "POST", body: "{}" }); await load(); }, "Queued again — press Run when ready."));
  document.querySelectorAll("[data-recover]").forEach((b) => b.onclick = () => act(async () => {
    await api(`/api/missions/${b.dataset.recover}/requeue`, { method: "POST", body: JSON.stringify({ modelId: "flash-lite-3-5" }) }); await load();
  }, "Switched to Gemini 3.5 Flash Lite and requeued — switching spent no quota. Run next when ready."));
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
  catch (e) { if (classifyApiError(e.status) === "login") showLogin(); else showNetError(e.message); }
});
const logToggleBtn = $("#logToggle"); if (logToggleBtn) logToggleBtn.onclick = () => { logShowAll = !logShowAll; renderLog(); };
$("#loginForm").onsubmit = async (e) => {
  e.preventDefault();
  localStorage.setItem("beastAccessKey", $("#accessKey").value.trim());
  $("#loginErr").textContent = "";
  try { await load(); toast("Welcome to Main Office."); }
  catch (e) { $("#loginErr").textContent = classifyApiError(e.status) === "login" ? "Wrong access key — check and try again." : `Connection problem: ${e.message}`; }
};
$("#missionForm").onsubmit = (e) => {
  e.preventDefault(); const fd = new FormData(e.target);
  act(async () => {
    const r = await api("/api/missions", { method: "POST", body: JSON.stringify({ factory: current, title: String(fd.get("objective")||"Task").slice(0,80), objective: fd.get("objective"), modelId: fd.get("modelId") || null }) });
    const keepLang = $("#voiceLang").value, keepModel = $("#missionModel").value;
    e.target.reset(); $("#voiceLang").value = keepLang; $("#missionModel").value = keepModel; await load();
    if (!r.deduplicated) { const rr = await api("/api/run-next", { method: "POST", body: JSON.stringify({ factory: current }) }); await load(); toast(rr.ok ? "Done — result below." : "Task saved — see result below."); } else toast("Same task already exists.");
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
$("#runNext").onclick = () => act(async () => {
  const r = await api("/api/run-next", { method: "POST", body: JSON.stringify({ factory: current }) }); await load();
  if (r.ok) toast("Mission done — in Verify column. Check evidence, then Verify & close.");
  else if (r.reason === "queue_empty") toast("Queue empty in this factory — add a mission first, or requeue a blocked one.");
  else if (r.reason === "antigravity_running") toast("Antigravity sandbox is building — card auto-polls until done. No extra request spent.");
  else toast(`Mission did not complete: ${r.detail || r.reason}. See the blocked card for the exact reason.`, true);
  if (voiceSettings().autoRead && r.evidence?.summary) speak(r.evidence.summary);
  else if (voiceSettings().autoRead && r.reason) speak(`Mission did not run: ${r.reason}`);
});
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
$("#clearKeyBtn").onclick = () => act(async () => { const r = await api("/api/settings/global-key/clear", { method: "POST", body: "{}" }); await load(); toast(r.note); });
load().catch((e) => { if (classifyApiError(e.status) === "login") showLogin(); else showNetError(e.message); });
// Live updates: SSE is short-lived replay on serverless (Vercel), so poll
// /api/state as the fallback. Skips hidden tabs, login screen, and typing.
setInterval(() => {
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
}, 20000);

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
    onText: (text) => { if (!$("#missionTitle").value) $("#missionTitle").value = text.slice(0, 80); $("#missionObjective").value = baseObjective ? baseObjective + " " + text : text; },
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
    onText: (text, isFinal) => { heard = text; $("#voiceState").textContent = `“${text}”`; if (isFinal && !fired) { fired = true; runVoiceCommand(text); } },
    onState: (msg) => { if (!heard) $("#voiceState").textContent = msg; $("#commandBtn").classList.remove("listening"); commandRec = null; },
  });
  if (!commandRec) $("#commandBtn").classList.remove("listening");
};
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
  const voice = speechSynthesis.getVoices().find((x) => x.voiceURI === v.voiceURI);
  if (voice) u.voice = voice;
  speechSynthesis.speak(u);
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
function renderProjects() {
  const el = $("#projects"); if (!el) return;
  el.querySelectorAll("[id^='cr-']").forEach((input) => { if (input.value) crDrafts[input.id.slice(3)] = { detail: input.value, kind: document.querySelector(`#crk-${CSS.escape(input.id.slice(3))}`)?.value || "bug" }; });
  if (!state.projects?.length) { el.innerHTML = '<p class="muted">No client projects yet — create the first one above.</p>'; return; }
  el.innerHTML = state.projects.map((p) => {
    const client = state.clients.find((c) => c.id === p.clientId);
    const ms = state.missions.filter((m) => m.projectId === p.id);
    const done = ms.filter((m) => m.status === "done").length;
    const approved = (gate) => state.approvals?.some((a) => a.projectId === p.id && a.gate === gate);
    const deployApproved = approved("deploy");
    const ghConfigured = Boolean(state.settings?.githubConfigured);
    const blockedMs = ms.filter((m) => ["blocked", "failed"].includes(m.status) && (m.recoveryEligible || (m.requestCount || 0) < 2));
    return `<div class="mission"><strong>${esc(p.name)}</strong> <span class="badge">${esc(p.stage)}</span>
      <small>${esc(client?.name || "")}${client?.business ? " · " + esc(client.business) : ""} · features: ${esc((p.intake?.features || []).join(", ") || "—")} · tasks ${done}/${ms.length} done · spec ${approved("spec") ? "approved ✓" : "not approved"} · deploy ${approved("deploy") ? "approved ✓" : "not approved"}</small>
      <div class="acts">
        <button data-pipe="${p.id}" class="primary small">▶ Run pipeline</button>
        ${approved("spec") ? "" : `<button data-gate="${p.id}:spec">✓ Approve spec</button>`}
        ${approved("deploy") ? "" : `<button data-gate="${p.id}:deploy">✓ Approve deploy</button>`}
        <button data-github-push="${p.id}" class="primary small" ${deployApproved ? "" : 'disabled title="Approve deploy gate first"'}>⬆ Push to GitHub${deployApproved && !ghConfigured ? " (dry-run preview)" : ""}</button>
        <button data-report="${p.id}">Progress report</button>
        <button data-handover="${p.id}">Handover bundle</button>
      </div>
      ${deployApproved ? (ghConfigured ? '<small>GitHub configured ✓ — push auto-creates a private repo.</small>' : '<small>GitHub not configured — push is a dry-run preview, nothing is pushed.</small>') : '<small>Push to GitHub unlocks after deploy approval.</small>'}
      ${p.github?.url ? `<div class="ev">GitHub: <a href="${safeUrl(p.github.url)}" target="_blank" rel="noopener">${esc(p.github.owner || "")}/${esc(p.github.repo || "")}</a> · branch ${esc(p.github.branch || "")} · commit ${esc(String(p.github.commitSha || "").slice(0, 12))}</div>` : ""}
      ${blockedMs.map((m) => `<div class="ev">⚠ ${esc(m.factory)} blocked: ${esc(String(m.blockedReason || "").slice(0, 160))} <button data-recover-project="${m.id}" class="primary small">Switch to 3.5 Flash Lite &amp; requeue</button></div>`).join("")}
      <div class="voice-row"><input id="cr-${p.id}" placeholder="Change request — bug or new feature detail" aria-label="Change request detail" value="${esc(crDrafts[p.id]?.detail || "")}">
      <select id="crk-${p.id}" aria-label="Change request kind">${["bug", "feature", "improvement"].map((k) => `<option value="${k}" ${crDrafts[p.id]?.kind === k ? "selected" : ""}>${k}</option>`).join("")}</select>
      <button data-cr="${p.id}">+ Change request</button></div>
    </div>`;
  }).join("");
  el.querySelectorAll("[id^='cr-']").forEach((input) => input.oninput = () => { crDrafts[input.id.slice(3)] = { detail: input.value, kind: document.querySelector(`#crk-${CSS.escape(input.id.slice(3))}`)?.value || "bug" }; });
  const out = (obj, title = "Project output") => {
    const wrap = $("#projectOutWrap"); wrap.classList.remove("hidden");
    $("#projectOutTitle").textContent = title;
    $("#projectOutSummary").textContent = obj?.nextAction || obj?.summary || obj?.stage
      ? [obj.stage && `Stage: ${obj.stage}`, obj.summary, obj.nextAction && `Next: ${obj.nextAction}`].filter(Boolean).join(" · ")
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
    toast(r.dryRun ? (r.note || "Dry-run preview — nothing pushed.") : `Pushed to ${r.owner}/${r.repo} · commit ${String(r.commitSha || "").slice(0, 12)}`);
  }, null, b));
  el.querySelectorAll("[data-recover-project]").forEach((b) => b.onclick = () => act(async () => {
    await api(`/api/missions/${b.dataset.recoverProject}/requeue`, { method: "POST", body: JSON.stringify({ modelId: "flash-lite-3-5" }) }); await load();
  }, "Switched to Gemini 3.5 Flash Lite and requeued — Run pipeline to continue."));
  el.querySelectorAll("[data-report]").forEach((b) => b.onclick = () => act(async () => out(await api(`/api/projects/${b.dataset.report}/report`), "Progress report"), null, b));
  el.querySelectorAll("[data-handover]").forEach((b) => b.onclick = () => act(async () => out(await api(`/api/projects/${b.dataset.handover}/handover`), "Handover bundle"), null, b));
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
