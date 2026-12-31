// WAIS Studio — voice: dictation, voice commands, speech, voice notes.
import { $, state } from "./state.js";
import { act, api, toast } from "./api.js";
import { saveDraft } from "./composer.js";
import { load } from "./load.js";
import { boardCounts } from "./missions.js";
import { goFactory } from "./nav.js";

// ---- Voice A-to-Z ----------------------------------------------------------
// Recognition + synthesis are browser-native (zero quota). Where the
// browser lacks an API we say so honestly; typing always works.
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const canListen = Boolean(SR), canSpeak = "speechSynthesis" in window, canRecord = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
function voiceSettings() { return state?.settings?.voice || { lang: "ur-PK", voiceURI: "", rate: 1, pitch: 1, autoRead: false }; }
function voiceLangValue() { return $("#voiceLang")?.value || voiceSettings().lang || "ur-PK"; }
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
    // e.results is CUMULATIVE: every event re-lists earlier finals.
    // Rebuild finalText from scratch each event or finals duplicate.
    let interim = ""; finalText = "";
    for (const r of e.results) { if (r.isFinal) finalText += r[0].transcript; else interim += r[0].transcript; }
    onText((finalText + interim).trim(), Boolean(finalText));
  };
  let settled = false;
  const finish = (msg) => { if (settled) return; settled = true; onState(msg); };
  rec.onerror = (e) => finish(e.error === "not-allowed" || e.error === "service-not-allowed"
    ? "Microphone permission denied — allow mic access in the browser, or type instead."
    : `Voice input error: ${e.error}. Typing still works.`);
  rec.onend = () => finish(finalText ? `Heard: “${finalText.trim()}”` : "Listening stopped — nothing heard.");
  try { rec.start(); onState("Listening… speak now"); } catch { finish("Could not start microphone."); }
  return rec;
}
let dictateRec = null;
$("#dictateBtn").onclick = () => {
  if (typeof clearVoiceConfirm === "function") clearVoiceConfirm();
  if (dictateRec) { dictateRec.stop(); dictateRec = null; $("#dictateBtn").classList.remove("listening"); return; }
  $("#dictateBtn").classList.add("listening");
  const baseObjective = $("#missionObjective").value.trim();
  dictateRec = listenOnce({
    lang: voiceLangValue(),
    onText: (text) => { if (!$("#missionTitle").value) $("#missionTitle").value = text.slice(0, 80); $("#missionObjective").value = baseObjective ? baseObjective + " " + text : text; saveDraft(); },
    onState: (msg) => { $("#dictateState").textContent = msg + " Edit before adding — nothing is submitted automatically."; $("#dictateBtn").classList.remove("listening"); dictateRec = null; },
  });
  if (!dictateRec) $("#dictateBtn").classList.remove("listening");
};
let commandRec = null, pendingVoiceCommand = null, voiceConfirmTimer = null;
function clearVoiceConfirm(msg) {
  pendingVoiceCommand = null; clearTimeout(voiceConfirmTimer);
  const row = $("#voiceConfirmRow"); if (row) row.hidden = true;
  if (msg) $("#voiceState").textContent = msg;
}
$("#commandBtn").onclick = () => {
  clearVoiceConfirm(); // a stale Confirm from an earlier command never lingers
  if (commandRec) { commandRec.stop(); commandRec = null; $("#commandBtn").classList.remove("listening"); return; }
  $("#commandBtn").classList.add("listening");
  let heard = "", fired = false;
  commandRec = listenOnce({
    lang: voiceLangValue(),
    onText: (text, isFinal) => { heard = text; $("#voiceState").textContent = `“${text}”${isFinal ? " — tap Confirm; voice never runs anything by itself" : ""}`;
      if (isFinal && text.trim() && !fired) { fired = true; pendingVoiceCommand = text.trim(); $("#voiceConfirmRow").hidden = false;
        clearTimeout(voiceConfirmTimer);
        voiceConfirmTimer = setTimeout(() => clearVoiceConfirm("Voice command expired — tap Voice command and say it again."), 30000); } },
    onState: (msg) => { if (!heard) { clearVoiceConfirm(); $("#voiceState").textContent = msg; } $("#commandBtn").classList.remove("listening"); commandRec = null; },
  });
  if (!commandRec) $("#commandBtn").classList.remove("listening");
};
$("#voiceConfirmBtn").onclick = () => { const t = pendingVoiceCommand; clearVoiceConfirm(); if (t) runVoiceCommand(t); };
$("#voiceCancelBtn").onclick = () => clearVoiceConfirm("Voice command cancelled — nothing was run.");
clearVoiceConfirm(); // Confirm/Cancel exist only while a command is pending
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
    await api("/api/missions", { method: "POST", body: JSON.stringify({ factory: "main-office", title: command.title.slice(0, 80), objective: command.title }) });
    await load(); speak(`Task created: ${command.title}`);
  } else if (command.action === "run-task") {
    const r = await api("/api/run-next", { method: "POST", body: JSON.stringify({ factory: "main-office" }) });
    await load(); speak(r.evidence?.summary || `Run finished: ${r.reason || "done"}`);
  } else if (command.action === "read-status") { readStatus(); }
  else if (command.action === "stop-reading") window.speechSynthesis?.cancel();
}
function speak(text, overrides = null) {
  if (!canSpeak) { const vs = $("#voiceState"); if (vs) vs.textContent = "Voice output not available in this browser."; toast("Voice output is not available in this browser.", true); return; }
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
    ? "This browser has no Urdu voice — Urdu text will sound odd in an English voice. An English summary works better." : "";
  // Chunk long text by sentence (browser TTS truncates long utterances).
  const chunks = String(text).slice(0, 4000).match(/[^.!?۔]+[.!?۔]*/g) || [String(text)];
  for (const c of chunks.map((x) => x.trim()).filter(Boolean)) {
    const part = new SpeechSynthesisUtterance(c.slice(0, 220));
    part.lang = v.lang; part.rate = v.rate; part.pitch = v.pitch; if (voice) part.voice = voice;
    speechSynthesis.speak(part);
  }
}
function readStatus() {
  const c = boardCounts();
  speak(`WAIS Studio. ${c.running} working, ${c.verify} waiting for verify, ${c.queued} queued, ${c.done} done.`);
}
// Voice settings UI: language select only (dictation + commands).
function renderVoiceSettings() {
  const support = $("#voiceSupport"); if (support) support.textContent = voiceSupportText();
  const dBtn = $("#dictateBtn"), cBtn = $("#commandBtn");
  const noListen = "Voice input is not available in this browser — typing works; try Chrome/Edge for dictation.";
  if (dBtn) { dBtn.disabled = !canListen; dBtn.title = canListen ? "" : noListen; }
  if (cBtn) { cBtn.disabled = !canListen; cBtn.title = canListen ? "" : noListen; }
  const ds = $("#dictateState");
  if (ds && !canListen && !ds.textContent) ds.textContent = noListen;
  const langEl = $("#voiceLang");
  if (langEl && document.activeElement !== langEl && !langEl.dataset.touched)
    langEl.value = voiceSettings().lang || "ur-PK";
}
const voiceLangEl = $("#voiceLang");
if (voiceLangEl) voiceLangEl.onchange = () => {
  voiceLangEl.dataset.touched = "1";
  act(async () => {
    await api("/api/settings/voice", { method: "POST", body: JSON.stringify({ scope: "global",
      voice: { ...voiceSettings(), lang: voiceLangEl.value } }) });
    await load();
  }, "Voice language saved.");
};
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
  if (canListen) listenOnce({ lang: voiceLangValue(), onText: (t) => transcript = t, onState: () => {} });
}


export { canRecord, clearVoiceConfirm, listenOnce, noteRec, renderVoiceSettings, speak, toggleVoiceNote,
  voiceSettings };
