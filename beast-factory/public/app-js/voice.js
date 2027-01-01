// Awais Codex — voice: dictation, voice commands, speech, voice notes.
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
  bits.push(canListen ? "Voice input is available in this browser." : "Voice input is not available in this browser — typing works, or try Chrome or Edge for dictation.");
  bits.push(canSpeak ? "Voice output is available." : "Voice output is not available in this browser.");
  bits.push(canRecord ? "Voice notes can be recorded." : "Voice notes cannot be recorded in this browser.");
  bits.push("Transcription happens in your browser and uses no model quota.");
  return bits.join(" ");
}
// onState is TERMINAL only (error/end/start-failure), fired exactly once.
// Callers show their own "Listening" state; a synchronous terminal callback
// must never be mistaken for a live session, so start failure returns null.
function listenOnce({ lang, onText, onState }) {
  if (!canListen) { onState(voiceSupportText()); return null; }
  let rec;
  try { rec = new SR(); }
  catch { onState("The microphone could not start. Typing still works."); return null; }
  rec.lang = lang; rec.interimResults = true; rec.continuous = false;
  let finalText = "";
  let settled = false;
  const finish = (msg) => { if (settled) return; settled = true; onState(msg); };
  rec.onresult = (e) => {
    if (settled) return; // late results after error/end never write
    // e.results is CUMULATIVE: every event re-lists earlier finals.
    // Rebuild finalText from scratch each event or finals duplicate.
    let interim = ""; finalText = "";
    for (const r of e.results) { if (r.isFinal) finalText += r[0].transcript; else interim += r[0].transcript; }
    onText((finalText + interim).trim(), Boolean(finalText));
  };
  rec.onerror = (e) => finish(e.error === "not-allowed" || e.error === "service-not-allowed"
    ? "Microphone access is blocked — allow it in your browser, or type instead."
    : `Voice input stopped (${e.error}). Typing still works.`);
  rec.onend = () => finish(finalText ? `Heard: “${finalText.trim()}”` : "Nothing heard — tap and try again.");
  try { rec.start(); }
  catch { finish("The microphone could not start. Typing still works."); return null; }
  return rec;
}
function resetListenBtn(sel) {
  const b = $(sel);
  if (b) { b.classList.remove("listening"); b.setAttribute("aria-pressed", "false"); }
}
// Replace only the segment dictation last wrote (seg), preserving any edits
// the user made elsewhere in the field while listening. If the segment
// itself was edited, append instead of overwriting the user's words.
function spliceDictation(current, seg, text) {
  if (current.slice(seg.start, seg.start + seg.text.length) === seg.text)
    return { value: current.slice(0, seg.start) + text + current.slice(seg.start + seg.text.length),
      seg: { start: seg.start, text } };
  const sep = current && !/\s$/.test(current) && !/^\s/.test(text) ? " " : "";
  return { value: current + sep + text, seg: { start: current.length + sep.length, text } };
}
let dictateRec = null, dictateSession = 0;
// abort=true supersedes the session: its late callbacks are ignored entirely.
// A manual stop keeps the session current so its terminal message still lands.
function stopDictation(abort = false) {
  if (!dictateRec) return;
  const rec = dictateRec; dictateRec = null;
  if (abort) dictateSession++;
  resetListenBtn("#dictateBtn");
  try { if (abort && rec.abort) rec.abort(); else rec.stop(); } catch { /* already ended */ }
}
$("#dictateBtn").onclick = () => {
  if (typeof clearVoiceConfirm === "function") clearVoiceConfirm();
  if (dictateRec) { stopDictation(); $("#dictateState").textContent = "Dictation stopped. Review and edit before sending — nothing is submitted automatically."; return; }
  if (noteSession) { $("#dictateState").textContent = "A voice note is being recorded — stop it before dictating."; return; }
  stopCommand(true); // one live recognition at a time
  const session = ++dictateSession;
  const btn = $("#dictateBtn"); btn.classList.add("listening"); btn.setAttribute("aria-pressed", "true");
  $("#dictateState").textContent = "Listening — speak now. Review and edit before sending — nothing is submitted automatically.";
  const field = $("#missionObjective");
  let seg = { start: field.value.length, text: "" }, lastTitle = null;
  const rec = listenOnce({
    lang: voiceLangValue(),
    onText: (text) => {
      if (session !== dictateSession) return; // stale session never writes
      const title = $("#missionTitle");
      if (!title.value || title.value === lastTitle) { lastTitle = text.slice(0, 80); title.value = lastTitle; }
      const before = seg.start > 0 ? field.value[seg.start - 1] : "";
      const insert = (before && !/\s/.test(before) ? " " : "") + text;
      const next = spliceDictation(field.value, seg, insert);
      field.value = next.value; seg = next.seg; saveDraft();
    },
    onState: (msg) => {
      if (session !== dictateSession) return; // old session must not null/reset the new one
      dictateRec = null; resetListenBtn("#dictateBtn");
      $("#dictateState").textContent = msg + " Review and edit before sending — nothing is submitted automatically.";
    },
  });
  if (session === dictateSession) dictateRec = rec;
  if (!dictateRec) resetListenBtn("#dictateBtn");
};
let commandRec = null, commandSession = 0, pendingVoiceCommand = null, voiceConfirmTimer = null;
function stopCommand(abort = false) {
  if (!commandRec) return;
  const rec = commandRec; commandRec = null;
  if (abort) commandSession++;
  resetListenBtn("#commandBtn");
  try { if (abort && rec.abort) rec.abort(); else rec.stop(); } catch { /* already ended */ }
}
function clearVoiceConfirm(msg) {
  pendingVoiceCommand = null; clearTimeout(voiceConfirmTimer);
  const row = $("#voiceConfirmRow"); if (row) row.hidden = true;
  if (msg) $("#voiceState").textContent = msg;
}
$("#commandBtn").onclick = () => {
  clearVoiceConfirm(); // a stale Confirm from an earlier command never lingers
  if (commandRec) { stopCommand(); $("#voiceState").textContent = "Voice command listening stopped — nothing ran."; return; }
  if (noteSession) { $("#voiceState").textContent = "A voice note is being recorded — stop it before a voice command."; return; }
  stopDictation(true); // one live recognition at a time
  const session = ++commandSession;
  const btn = $("#commandBtn"); btn.classList.add("listening"); btn.setAttribute("aria-pressed", "true");
  $("#voiceState").textContent = "Listening — speak now.";
  let heard = "", fired = false;
  const rec = listenOnce({
    lang: voiceLangValue(),
    onText: (text, isFinal) => { if (session !== commandSession) return; heard = text; $("#voiceState").textContent = `“${text}”${isFinal ? " — tap Confirm to run it. Voice never runs anything on its own." : ""}`;
      if (isFinal && text.trim() && !fired) { fired = true; pendingVoiceCommand = text.trim(); $("#voiceConfirmRow").hidden = false;
        clearTimeout(voiceConfirmTimer);
        voiceConfirmTimer = setTimeout(() => clearVoiceConfirm("That voice command expired — tap Voice command and say it again."), 30000); } },
    onState: (msg) => { if (session !== commandSession) return; // old session must not null/reset the new one
      if (!heard) { clearVoiceConfirm(); $("#voiceState").textContent = msg; } commandRec = null; resetListenBtn("#commandBtn"); },
  });
  if (session === commandSession) commandRec = rec;
  if (!commandRec) resetListenBtn("#commandBtn");
};
$("#voiceConfirmBtn").onclick = () => { const t = pendingVoiceCommand; clearVoiceConfirm(); if (t) runVoiceCommand(t); };
$("#voiceCancelBtn").onclick = () => clearVoiceConfirm("Voice command cancelled — nothing ran.");
clearVoiceConfirm(); // Confirm/Cancel exist only while a command is pending
let voiceCommandBusy = false;
async function runVoiceCommand(text) {
  if (voiceCommandBusy) return;
  voiceCommandBusy = true;
  try { await runVoiceCommandInner(text); }
  catch (e) { $("#voiceState").textContent = `That voice command did not run: ${e.message}`; toast(e.message, true); }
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
// Word-boundary chunks (browser TTS truncates long utterances). Nothing is
// silently dropped: every word lands in exactly one chunk, however long the
// text or a single word is.
function chunkSpeech(text, max = 220) {
  const chunks = []; let cur = "";
  for (const w of String(text ?? "").split(/\s+/).filter(Boolean)) {
    if (cur && cur.length + 1 + w.length > max) { chunks.push(cur); cur = w; }
    else cur = cur ? cur + " " + w : w;
    while (cur.length > max) { chunks.push(cur.slice(0, max)); cur = cur.slice(max); }
  }
  if (cur) chunks.push(cur);
  return chunks;
}
function speak(text, overrides = null) {
  if (!canSpeak) { const vs = $("#voiceState"); if (vs) vs.textContent = "Voice output not available in this browser."; toast("Voice output is not available in this browser.", true); return; }
  speechSynthesis.cancel();
  const v = { ...voiceSettings(), ...(overrides || {}) };
  const lang = v.lang || "ur-PK";
  const voices = speechSynthesis.getVoices() || [];
  const voice = voices.find((x) => x.voiceURI === v.voiceURI)
    || voices.find((x) => x.lang?.toLowerCase().startsWith(lang.slice(0, 2).toLowerCase()));
  const warn = $("#voiceUrduWarn");
  if (warn) warn.textContent = lang === "ur-PK" && !voices.some((x) => x.lang?.toLowerCase().startsWith("ur"))
    ? "This browser has no Urdu voice, so Urdu text may sound unclear. An English summary will read better." : "";
  for (const c of chunkSpeech(text)) {
    const part = new SpeechSynthesisUtterance(c);
    part.lang = lang; part.rate = v.rate; part.pitch = v.pitch; if (voice) part.voice = voice;
    speechSynthesis.speak(part);
  }
}
function readStatus() {
  const c = boardCounts();
  speak(`Awais Codex. ${c.running} working, ${c.approval || 0} waiting for approval, ${c.verify} waiting for verify, ${c.queued} queued, ${c.done} done.`);
}
// Voice settings UI: language select only (dictation + commands).
function renderVoiceSettings() {
  const support = $("#voiceSupport"); if (support) support.textContent = voiceSupportText();
  const dBtn = $("#dictateBtn"), cBtn = $("#commandBtn");
  const noListen = "Voice input is not available in this browser — typing works, or try Chrome or Edge for dictation.";
  if (dBtn) { dBtn.disabled = !canListen; dBtn.title = canListen ? "" : noListen; if (!dBtn.hasAttribute("aria-pressed")) dBtn.setAttribute("aria-pressed", "false"); }
  if (cBtn) { cBtn.disabled = !canListen; cBtn.title = canListen ? "" : noListen; if (!cBtn.hasAttribute("aria-pressed")) cBtn.setAttribute("aria-pressed", "false"); }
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
//
// One session object owns the mic from tap to teardown (starting → recording
// → stopping/saving). noteSession is claimed synchronously BEFORE the
// getUserMedia await, so a double-tap can never spawn a second stream or
// recorder; every exit path (cancel, error, disconnect, unmount, save)
// stops the tracks, aborts the transcript recognition, and resets the UI.
let noteRec = null, noteSession = null;
function stopStreamTracks(stream) {
  try { (stream?.getTracks?.() || []).forEach((t) => { try { t.stop(); } catch { /* already stopped */ } }); }
  catch { /* stream without tracks */ }
}
function stopTranscript(session) {
  if (!session.transcriptRec) return;
  const rec = session.transcriptRec; session.transcriptRec = null;
  try { if (rec.abort) rec.abort(); else rec.stop(); } catch { /* already ended */ }
}
function resetNoteButtons() {
  // The button that started recording may have been re-rendered away; reset
  // every note button (only one session can be active, the rest are idle).
  document.querySelectorAll("[data-note]").forEach((b) => {
    b.textContent = "Voice note"; b.classList.remove("listening"); b.setAttribute("aria-pressed", "false");
  });
}
function markNoteButton(session, label) {
  const btn = [...document.querySelectorAll("[data-note]")].find((b) => b.dataset?.note === session.missionId) || session.btn;
  if (btn) { btn.textContent = label; btn.classList.add("listening"); btn.setAttribute("aria-pressed", "true"); session.btn = btn; }
}
// Idempotent teardown. Only the session that owns the globals may clear them.
function endNoteSession(session) {
  if (session.ended) return;
  session.ended = true;
  stopStreamTracks(session.stream); session.stream = null;
  stopTranscript(session);
  if (noteSession === session) noteSession = null;
  if (noteRec === session.mr) noteRec = null;
  resetNoteButtons();
}
// Discard path (recorder error, mic disconnect, unmount): mic off first,
// whatever the recorder does afterwards; its onstop then no-ops.
function failNote(session, msg) {
  if (session.ended) return;
  session.discard = true;
  const mr = session.mr;
  endNoteSession(session);
  if (mr && mr.state && mr.state !== "inactive") { try { mr.stop(); } catch { /* inactive */ } }
  if (msg) toast(msg, true);
}
async function finishNote(session) {
  if (session.phase === "saving") return; // duplicate onstop never re-uploads
  if (session.ended || session.discard) { endNoteSession(session); return; }
  session.phase = "saving"; // taps ignored until the upload settles
  const { transcript, chunks, started } = session;
  const mime = session.mr?.mimeType || "audio/webm";
  stopStreamTracks(session.stream); session.stream = null; // mic off before any await
  stopTranscript(session);
  if (noteRec === session.mr) noteRec = null;
  resetNoteButtons();
  try {
    const blob = new Blob(chunks, { type: mime });
    const dataUrl = await new Promise((res) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result); fr.onerror = () => res(null); fr.onabort = () => res(null);
      fr.readAsDataURL(blob);
    });
    if (!dataUrl) throw new Error("the recording could not be read");
    const r = await api(`/api/missions/${session.missionId}/voice-notes`, { method: "POST", body: JSON.stringify({
      mime: blob.type, durationSec: Math.round((Date.now() - started) / 1000), transcript, dataUrl }) });
    if (r.storage?.includes("ephemeral")) $("#voiceState").textContent = "Voice note saved. Audio may not persist until permanent storage (DATABASE_URL) is set up.";
    await load();
  } catch (e) { toast(`Your voice note could not be saved: ${e.message}`, true); }
  finally { endNoteSession(session); }
}
async function toggleVoiceNote(missionId, btn) {
  if (noteSession) {
    const s = noteSession;
    if (s.phase === "starting") { // tap again while permission prompt is open = cancel
      s.discard = true; endNoteSession(s); toast("Voice note cancelled.");
    } else if (s.phase === "recording") {
      s.phase = "stopping";
      try { s.mr.stop(); } catch { failNote(s, "The voice note recorder had already stopped."); }
    }
    // stopping/saving: ignore — single active recorder, no duplicate notes
    return;
  }
  if (!canRecord) { toast("Voice note recording is not available in this browser.", true); return; }
  stopDictation(true); stopCommand(true); // mic belongs to the note now
  const session = { missionId, btn, phase: "starting", stream: null, mr: null,
    transcriptRec: null, transcript: "", chunks: [], started: 0, discard: false, ended: false };
  noteSession = session; // synchronous guard, before any await
  markNoteButton(session, "Starting…");
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
  catch {
    if (noteSession === session) {
      endNoteSession(session);
      toast("Microphone access is blocked — allow it in your browser to record a voice note.", true);
    }
    return;
  }
  session.stream = stream;
  if (session.discard || noteSession !== session) { stopStreamTracks(stream); return; } // cancelled mid-prompt
  try {
    const mr = new MediaRecorder(stream); // construction can throw — stream must not leak
    session.mr = mr; noteRec = mr;
    mr.ondataavailable = (e) => { if (e.data && e.data.size) session.chunks.push(e.data); };
    mr.onerror = () => failNote(session, "Recording failed — the microphone was released. Try again.");
    mr.onstop = () => finishNote(session);
    stream.getTracks().forEach((t) => t.addEventListener?.("ended", () => {
      if (noteSession === session && session.phase === "recording")
        failNote(session, "The microphone disconnected — voice note discarded.");
    }));
    session.started = Date.now(); session.phase = "recording";
    mr.start();
  } catch {
    endNoteSession(session);
    toast("Voice note recording could not start — the microphone was released.", true);
    return;
  }
  markNoteButton(session, "Stop and save");
  if (canListen) session.transcriptRec = listenOnce({ lang: voiceLangValue(),
    onText: (t) => { if (noteSession === session && session.phase === "recording") session.transcript = t; },
    onState: () => {} });
}
// Unmount/logout teardown: nothing keeps the mic (or keeps talking) after
// the page goes away. A note in flight is discarded, never half-uploaded.
function stopAllVoice() {
  stopDictation(true); stopCommand(true); clearVoiceConfirm();
  if (noteSession) failNote(noteSession, null);
  if (canSpeak) { try { speechSynthesis.cancel(); } catch { /* no synth */ } }
}
window.addEventListener?.("pagehide", stopAllVoice);

export { canRecord, chunkSpeech, clearVoiceConfirm, listenOnce, noteRec, renderVoiceSettings, speak,
  spliceDictation, stopAllVoice, toggleVoiceNote, voiceSettings };
