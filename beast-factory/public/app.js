const $ = (s) => document.querySelector(s);
let state = null, current = "main-office";
const key = () => localStorage.getItem("beastAccessKey") || "";
async function api(path, opts = {}) {
  const r = await fetch(path, { ...opts, headers: { "content-type": "application/json", "x-access-key": key(), ...(opts.headers || {}) } });
  if (r.status === 401) { showLogin(); throw new Error("unauthorized"); }
  const j = await r.json(); if (!r.ok) throw new Error(j.error || r.status); return j;
}
function showLogin() { $("#login").classList.remove("hidden"); $("#app").classList.add("hidden"); }
async function load() {
  state = await api("/api/state");
  $("#login").classList.add("hidden"); $("#app").classList.remove("hidden");
  render();
}
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function render() {
  const f = state.factories.find((x) => x.slug === current);
  $("#crumb").textContent = f.name;
  $("#factoryList").innerHTML = state.factories.map((x) => {
    const n = state.missions.filter((m) => m.factory === x.slug && ["queued", "running", "verify"].includes(m.status)).length;
    return `<button class="factory-btn ${x.slug === current ? "active" : ""}" data-f="${x.slug}"><span class="ic">${x.icon}</span><span>${esc(x.name)}<small>${esc(x.lane)} lane${n ? ` · ${n} active` : ""}</small></span></button>`;
  }).join("");
  document.querySelectorAll(".factory-btn").forEach((b) => b.onclick = () => { current = b.dataset.f; $("#sidebar").classList.remove("open"); $("#scrim").classList.remove("show"); render(); });
  $("#factoryName").textContent = f.name;
  $("#factoryTitle").textContent = f.title;
  $("#factoryMission").textContent = f.mission;
  const kb = $("#keyBadge");
  kb.textContent = state.settings.mock ? "MOCK MODE" : state.settings.keyConfigured ? `Key ${state.settings.globalKeyHint || "configured"}` : "No API key";
  kb.className = "badge " + (state.settings.keyConfigured || state.settings.mock ? "ok" : "warn");
  $("#quotaBox").innerHTML = state.quota.map((q) => `<div class="meter"><small><span>${q.label} · ${esc(q.models.join(", "))}</span><span>${q.used}/${q.budget} today</span></small><div class="bar"><div class="fill" style="width:${Math.min(100, q.budget ? q.used / q.budget * 100 : 0)}%"></div></div></div>`).join("");
  const cols = [["queued", "Queued"], ["running", "Running"], ["verify", "Verify"], ["done", "Done"]];
  $("#board").innerHTML = cols.map(([s, label]) => {
    const ms = state.missions.filter((m) => m.factory === current && (m.status === s || (s === "queued" && ["blocked", "failed"].includes(m.status))));
    return `<div class="col"><h3>${label} (${ms.length})</h3>${ms.map((m) => `<div class="mission"><strong>${esc(m.title)}</strong><small>${esc(m.objective)}</small>${m.blockedReason ? `<div class="err">${esc(m.blockedReason)}</div>` : ""}${m.evidence ? `<div class="ev">${esc(m.evidence.summary)}</div>` : ""}<small>Requests: ${m.requestCount || 0}${(m.requests || []).some((r) => r.reason !== "mission") ? " (incl. repair)" : ""} · one request = one complete task</small>${m.skillsApplied?.length ? `<div class="ev">Skills applied: ${m.skillsApplied.map((x) => esc(x.skill)).join(", ")}</div>` : m.injectedSkills?.length ? `<small>Skills injected: ${m.injectedSkills.map(esc).join(", ")}</small>` : ""}${m.status === "verify" ? `<button data-verify="${m.id}">✓ Verify & close</button>` : ""}</div>`).join("") || '<p class="muted">Empty</p>'}</div>`;
  }).join("");
  document.querySelectorAll("[data-verify]").forEach((b) => b.onclick = async () => { await api(`/api/missions/${b.dataset.verify}/verify`, { method: "POST", body: JSON.stringify({ pass: true, notes: "verified in control room" }) }); load(); });
  renderSkills();
  $("#globalKeyState").textContent = state.settings.keyConfigured
    ? `Configured (${state.settings.keySource}) ${state.settings.globalKeyHint || ""}. One global key serves all 10 factories.`
    : "Not configured yet. Paste the Gemini key here (needs BEAST_VAULT_SECRET on server) or set GEMINI_API_KEY in server env.";
  $("#log").textContent = state.runLog.slice(-40).map((e) => `${e.at.slice(11, 19)} ${e.type}`).join("\n");
}
function renderSkills() {
  const q = ($("#skillSearch").value || "").toLowerCase();
  const skills = state.skills.filter((s) => s.factory === current && (!q || (s.name + s.what).toLowerCase().includes(q)));
  $("#skillCount").textContent = `${skills.length} skills`;
  $("#skills").innerHTML = skills.map((s) => {
    const st = state.skillStates[`${current}:${s.name}`] || "shelf";
    return `<div class="skill"><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.name)}</a>${s.starter ? ' <span class="badge ok">starter · auto-applied</span>' : ""}${st === "adopted" ? ' <span class="badge ok">adopted · applied</span>' : ""}<p>${esc(s.what)}</p><p>${esc(s.why)}</p>
    <div class="acts">${["shelf", "vetting", "adopted", "rejected"].map((x) => `<button data-skill="${esc(s.name)}" data-state="${x}" class="${st === x ? "on" : ""}">${x}</button>`).join("")}</div></div>`;
  }).join("") || '<p class="muted">No skills match.</p>';
  document.querySelectorAll("[data-skill]").forEach((b) => b.onclick = async () => {
    await api("/api/skills/state", { method: "POST", body: JSON.stringify({ factory: current, skillName: b.dataset.skill, state: b.dataset.state }) }); load();
  });
}
$("#drawerBtn").onclick = () => { $("#sidebar").classList.add("open"); $("#scrim").classList.add("show"); };
$("#scrim").onclick = () => { $("#sidebar").classList.remove("open"); $("#scrim").classList.remove("show"); };
$("#skillSearch").oninput = renderSkills;
$("#loginBtn").onclick = async () => {
  localStorage.setItem("beastAccessKey", $("#accessKey").value.trim());
  try { await load(); } catch { $("#loginErr").textContent = "Wrong access key."; }
};
$("#missionForm").onsubmit = async (e) => {
  e.preventDefault(); const fd = new FormData(e.target);
  await api("/api/missions", { method: "POST", body: JSON.stringify({ factory: current, title: fd.get("title"), objective: fd.get("objective") }) });
  e.target.reset(); load();
};
$("#runNext").onclick = async () => { await api("/api/run-next", { method: "POST", body: JSON.stringify({ factory: current }) }); load(); };
$("#globalKeyForm").onsubmit = async (e) => {
  e.preventDefault(); const fd = new FormData(e.target);
  try { await api("/api/settings/global-key", { method: "POST", body: JSON.stringify({ apiKey: fd.get("apiKey") }) }); e.target.reset(); load(); }
  catch (err) { alert(err.message); }
};
load().catch(showLogin);
// Live updates: SSE is short-lived replay on serverless (Vercel), so poll
// /api/state as the fallback. Skips hidden tabs, login screen, and typing.
setInterval(() => {
  if (!state || document.hidden) return;
  const tag = document.activeElement?.tagName;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(tag)) return;
  load().catch(() => {});
}, 20000);
