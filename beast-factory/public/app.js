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
  const eff = state.effectiveModels?.[current];
  $("#modelChip").innerHTML = eff ? `⚙ ${esc(eff.name)} <small>· ${eff.rpd.toLocaleString()}/day · via ${esc(eff.source)}${eff.idVerified ? "" : " · API ID unverified, calls " + esc(eff.apiModel)}</small>` : "";
  renderModelSelectors();
  $("#quotaBox").innerHTML = state.quota.map((q) => `<div class="meter"><small><span>${q.label} · ${esc(q.models.join(", "))}</span><span>${q.used}/${q.budget} today</span></small><div class="bar"><div class="fill" style="width:${Math.min(100, q.budget ? q.used / q.budget * 100 : 0)}%"></div></div></div>`).join("");
  const cols = [["queued", "Queued"], ["running", "Running"], ["verify", "Verify"], ["done", "Done"]];
  $("#board").innerHTML = cols.map(([s, label]) => {
    const ms = state.missions.filter((m) => m.factory === current && (m.status === s || (s === "queued" && ["blocked", "failed"].includes(m.status))));
    return `<div class="col"><h3>${label} (${ms.length})</h3>${ms.map((m) => `<div class="mission"><strong>${esc(m.title)}</strong><small>${esc(m.objective)}</small>${m.blockedReason ? `<div class="err">${esc(m.blockedReason)}</div>` : ""}${m.evidence ? `<div class="ev">${esc(m.evidence.summary)}</div>` : ""}${m.effectiveModel ? `<div class="model-line">Model: ${esc(m.effectiveModel.name)} · ${m.effectiveModel.rpd.toLocaleString()}/day · via ${esc(m.effectiveModel.source)}</div>` : ""}<small>Requests: ${m.requestCount || 0}${(m.requests || []).some((r) => r.reason !== "mission") ? " (incl. repair)" : ""} · one request = one complete task</small>${m.skillsApplied?.length ? `<div class="ev">Skills applied: ${m.skillsApplied.map((x) => esc(x.skill)).join(", ")}</div>` : m.injectedSkills?.length ? `<small>Skills injected: ${m.injectedSkills.map(esc).join(", ")}</small>` : ""}<div class="acts">${m.evidence ? `<button data-read="${m.id}">🔊 Read result</button>` : ""}<button data-note="${m.id}">🎙 Voice note</button>${m.status === "verify" ? `<button data-verify="${m.id}">✓ Verify & close</button>` : ""}</div>${(m.voiceNotes || []).map((n) => `<div class="voice-note">🎙 ${esc(n.at.slice(0, 16).replace("T", " "))}${n.transcript ? ` — “${esc(n.transcript)}”` : ""}${n.hasAudio ? ` <button data-play="${m.id}:${n.id}">▶ Play</button><span id="audio-${n.id}"></span>` : ""}</div>`).join("")}</div>`).join("") || '<p class="muted">Empty</p>'}</div>`;
  }).join("");
  document.querySelectorAll("[data-read]").forEach((b) => b.onclick = () => { const m = state.missions.find((x) => x.id === b.dataset.read); speak(`${m.title}. ${m.evidence?.summary || ""} ${(m.evidence?.evidence || []).join(". ")}`); });
  document.querySelectorAll("[data-note]").forEach((b) => b.onclick = () => toggleVoiceNote(b.dataset.note, b));
  document.querySelectorAll("[data-play]").forEach((b) => b.onclick = async () => { const [mid, nid] = b.dataset.play.split(":"); const r = await api(`/api/missions/${mid}/voice-notes/${nid}`); document.querySelector(`#audio-${CSS.escape(nid)}`).innerHTML = r.note.dataUrl ? `<audio controls autoplay src="${r.note.dataUrl}"></audio>` : " (audio no longer stored)"; });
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
  await api("/api/missions", { method: "POST", body: JSON.stringify({ factory: current, title: fd.get("title"), objective: fd.get("objective"), modelId: fd.get("modelId") || null }) });
  e.target.reset(); load();
};
$("#runNext").onclick = async () => { const r = await api("/api/run-next", { method: "POST", body: JSON.stringify({ factory: current }) }); await load();
  if (voiceSettings().autoRead && r.evidence?.summary) speak(r.evidence.summary);
  else if (voiceSettings().autoRead && r.reason) speak(`Mission did not run: ${r.reason}`); };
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

// ---- Model switching -------------------------------------------------------
function modelOptions(selected, autoLabel) {
  const lanes = [...new Set(state.models.map((m) => m.lane))];
  return `<option value="">${autoLabel}</option>` + lanes.map((lane) =>
    `<optgroup label="${esc(state.models.find((m) => m.lane === lane).laneLabel)} lane">` +
    state.models.filter((m) => m.lane === lane).map((m) =>
      `<option value="${m.id}" ${m.id === selected ? "selected" : ""} ${m.callable ? "" : "disabled"}>${esc(m.name)} — ${m.rpd.toLocaleString()}/day${m.callable ? "" : " (not a mission model)"}${m.idVerified ? "" : " · ID unverified"}</option>`).join("") +
    `</optgroup>`).join("");
}
function renderModelSelectors() {
  if (!state.models) return;
  const keep = (el, html) => { if (document.activeElement !== el) el.innerHTML = html; };
  keep($("#missionModel"), modelOptions($("#missionModel").value, `Auto — factory/global/lane default (${state.effectiveModels[current].name})`));
  keep($("#globalModel"), modelOptions(state.settings.globalModelId, "Auto — lane default per factory"));
  keep($("#factoryModel"), modelOptions(state.settings.factoryModels?.[current], "Auto — global/lane default"));
  const eff = state.effectiveModels[current];
  $("#modelNote").textContent = `Effective now: ${eff.name} (${eff.rpd.toLocaleString()}/day, via ${eff.source}). ${eff.note}`;
  renderVoiceSettings();
}
$("#globalModel").onchange = async (e) => { await api("/api/settings/model", { method: "POST", body: JSON.stringify({ scope: "global", modelId: e.target.value || null }) }); load(); };
$("#factoryModel").onchange = async (e) => { await api("/api/settings/model", { method: "POST", body: JSON.stringify({ scope: "factory", factory: current, modelId: e.target.value || null }) }); load(); };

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
  rec.onerror = (e) => onState(e.error === "not-allowed" || e.error === "service-not-allowed"
    ? "Microphone permission denied — allow mic access in the browser, or type instead."
    : `Voice input error: ${e.error}. Typing still works.`);
  rec.onend = () => onState(finalText ? `Heard: “${finalText.trim()}”` : "Listening stopped — nothing heard.");
  try { rec.start(); onState("🎙 Listening… bolo"); } catch { onState("Could not start microphone."); }
  return rec;
}
let dictateRec = null;
$("#dictateBtn").onclick = () => {
  if (dictateRec) { dictateRec.stop(); dictateRec = null; $("#dictateBtn").classList.remove("listening"); return; }
  $("#dictateBtn").classList.add("listening");
  dictateRec = listenOnce({
    lang: $("#voiceLang").value,
    onText: (text) => { if (!$("#missionTitle").value) $("#missionTitle").value = text.slice(0, 80); $("#missionObjective").value = text; },
    onState: (msg) => { $("#dictateState").textContent = msg + " Edit before adding — nothing is submitted automatically."; $("#dictateBtn").classList.remove("listening"); dictateRec = null; },
  });
  if (!dictateRec) $("#dictateBtn").classList.remove("listening");
};
let commandRec = null;
$("#commandBtn").onclick = () => {
  if (commandRec) { commandRec.stop(); commandRec = null; $("#commandBtn").classList.remove("listening"); return; }
  $("#commandBtn").classList.add("listening");
  let heard = "";
  commandRec = listenOnce({
    lang: $("#voiceLang").value,
    onText: (text, isFinal) => { heard = text; $("#voiceState").textContent = `🎙 “${text}”`; if (isFinal) runVoiceCommand(text); },
    onState: (msg) => { if (!heard) $("#voiceState").textContent = msg; $("#commandBtn").classList.remove("listening"); commandRec = null; },
  });
  if (!commandRec) $("#commandBtn").classList.remove("listening");
};
async function runVoiceCommand(text) {
  const { command } = await api("/api/voice/command", { method: "POST", body: JSON.stringify({ text }) });
  $("#voiceState").textContent = `“${text}” → ${command.message}`;
  if (!command.recognized) { speak(command.message); return; }
  if (command.action === "switch-factory") { current = command.factory; render(); speak(command.message); }
  else if (command.action === "create-task") {
    if (command.factory) current = command.factory;
    await api("/api/missions", { method: "POST", body: JSON.stringify({ factory: current, title: command.title.slice(0, 80), objective: command.title }) });
    await load(); speak(`Task created in ${current.replace(/-/g, " ")}: ${command.title}`);
  } else if (command.action === "run-task") {
    if (command.factory) current = command.factory;
    const r = await api("/api/run-next", { method: "POST", body: JSON.stringify({ factory: current }) });
    await load(); speak(r.evidence?.summary || `Run finished: ${r.reason || "done"}`);
  } else if (command.action === "read-status") readStatus();
  else if (command.action === "stop-reading") speechSynthesis?.cancel();
}
function speak(text) {
  if (!canSpeak) { $("#voiceState").textContent = "Voice output not available in this browser."; return; }
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(String(text).slice(0, 1200));
  const v = voiceSettings();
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
  speak(`${f.name}. Model ${eff.name}, ${eff.rpd} requests per day. Missions: ${counts}.`);
}
$("#readStatusBtn").onclick = readStatus;
$("#stopReadBtn").onclick = () => speechSynthesis?.cancel();
// Voice settings UI
function renderVoiceSettings() {
  $("#voiceSupport").textContent = voiceSupportText();
  $("#dictateBtn").disabled = !canListen; $("#commandBtn").disabled = !canListen;
  if (!canListen) { $("#dictateBtn").title = "Speech recognition not supported in this browser"; $("#commandBtn").title = $("#dictateBtn").title; }
  const scope = $("#voiceScope").value;
  const v = scope === "factory" ? voiceSettings() : (state.settings.voice || voiceSettings());
  if (document.activeElement !== $("#voiceLang")) $("#voiceLang").value = v.lang;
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
$("#saveVoice").onclick = async () => {
  const scope = $("#voiceScope").value;
  await api("/api/settings/voice", { method: "POST", body: JSON.stringify({ scope, factory: current, voice: {
    lang: $("#voiceLang").value, voiceURI: $("#ttsVoice").value,
    rate: Number($("#ttsRate").value), pitch: Number($("#ttsPitch").value), autoRead: $("#autoRead").checked } }) });
  $("#voiceSettingsState").textContent = `Saved for ${scope === "factory" ? current.replace(/-/g, " ") : "all factories"}.`;
  load();
};
$("#testVoice").onclick = () => speak($("#voiceLang").value === "ur-PK" ? "Beast Factory tayyar hai. Main Office se report." : "Beast Factory is ready. Reporting from Main Office.");
// Voice notes: MediaRecorder audio + browser-recognition transcript.
// Transcription is browser-only by design — no model quota is ever spent.
let noteRec = null;
async function toggleVoiceNote(missionId, btn) {
  if (noteRec) { noteRec.stop(); return; }
  if (!canRecord) { alert("Voice note recording is not available in this browser."); return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch { alert("Microphone permission denied — allow mic access to record a voice note."); return; }
  const chunks = []; const started = Date.now(); let transcript = "";
  const mr = new MediaRecorder(stream);
  mr.ondataavailable = (e) => chunks.push(e.data);
  mr.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop()); noteRec = null; btn.textContent = "🎙 Voice note"; btn.classList.remove("listening");
    const blob = new Blob(chunks, { type: mr.mimeType || "audio/webm" });
    const dataUrl = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
    const r = await api(`/api/missions/${missionId}/voice-notes`, { method: "POST", body: JSON.stringify({
      mime: blob.type, durationSec: Math.round((Date.now() - started) / 1000), transcript, dataUrl }) });
    if (r.storage?.includes("ephemeral")) $("#voiceState").textContent = "Voice note saved. Note: on Vercel audio storage is ephemeral until Postgres/object storage is wired.";
    load();
  };
  noteRec = mr; mr.start(); btn.textContent = "⏹ Stop & save note"; btn.classList.add("listening");
  if (canListen) listenOnce({ lang: $("#voiceLang").value, onText: (t) => transcript = t, onState: () => {} });
}
