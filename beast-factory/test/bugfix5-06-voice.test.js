// BUGFIX 5-06: voice mic leaks / recorder races (bugs-4 H12 + M21).
// Loads the real public/app-js/voice.js with mocked media APIs and drives
// the actual handlers: double-tap during getUserMedia, constructor throw,
// recorder error, mic disconnect, cancel, unmount, dictation stop/start race.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../public/app-js/voice.js", import.meta.url), "utf8")
  .replace(/^import .*$/gm, "")
  .replace(/^export \{[\s\S]*?\};$/m, "");

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

function makeEnv(opts = {}) {
  const els = {};
  class El {
    constructor() { this.value = ""; this.textContent = ""; this.hidden = false; this.dataset = {};
      this.attrs = {}; this.classes = new Set(); this.disabled = false; this.title = "";
      this.classList = { add: (c) => this.classes.add(c), remove: (c) => this.classes.delete(c),
        contains: (c) => this.classes.has(c) }; }
    setAttribute(k, v) { this.attrs[k] = v; } getAttribute(k) { return this.attrs[k]; }
    hasAttribute(k) { return k in this.attrs; }
  }
  const $ = (sel) => (els[sel] ??= new El());
  for (const id of ["#dictateBtn", "#commandBtn", "#voiceConfirmBtn", "#voiceCancelBtn",
    "#voiceConfirmRow", "#voiceLang", "#missionObjective", "#missionTitle",
    "#dictateState", "#voiceState", "#voiceSupport", "#voiceUrduWarn"]) $(id);
  $("#voiceLang").value = "en-US"; $("#voiceConfirmRow").hidden = true;
  const noteBtn = new El(); noteBtn.dataset.note = "m1"; noteBtn.textContent = "Voice note";
  const noteBtn2 = new El(); noteBtn2.dataset.note = "m2"; noteBtn2.textContent = "Voice note";
  const document = { activeElement: null,
    querySelectorAll: (s) => (s === "[data-note]" ? [noteBtn, noteBtn2] : []) };

  const srInstances = [], mrInstances = [], streams = [], toasts = [], apiCalls = [], spoken = [];
  class FakeSR {
    constructor() { this.stops = 0; this.aborts = 0; srInstances.push(this); }
    start() { if (opts.srStartThrows) throw new Error("InvalidStateError"); }
    stop() { this.stops++; } abort() { this.aborts++; }
    result(text, isFinal = false) { this.onresult({ results: [{ isFinal, 0: { transcript: text } }] }); }
  }
  class FakeMR {
    constructor(stream) { if (opts.mrThrows) throw new Error("NotSupportedError");
      this.stream = stream; this.state = "inactive"; this.mimeType = "audio/webm"; mrInstances.push(this); }
    start() { this.state = "recording"; }
    stop() { if (this.state === "inactive") throw new Error("InvalidStateError");
      this.state = "inactive"; this.ondataavailable?.({ data: { size: 3 } }); this.onstop?.(); }
  }
  const makeStream = () => {
    const track = { stopped: 0, listeners: {},
      stop() { this.stopped++; },
      addEventListener(ev, fn) { this.listeners[ev] = fn; } };
    const stream = { track, getTracks: () => [track] };
    streams.push(stream); return stream;
  };
  let gumCalls = 0;
  const navigator = { mediaDevices: { getUserMedia: () => { gumCalls++;
    return opts.gum ? opts.gum(makeStream) : Promise.resolve(makeStream()); } } };
  const synth = { cancels: 0, cancel() { this.cancels++; },
    speak(u) { spoken.push(u); }, getVoices: () => [] };
  const listeners = {};
  const window = { SpeechRecognition: FakeSR, MediaRecorder: FakeMR, speechSynthesis: synth,
    addEventListener: (ev, fn) => { listeners[ev] = fn; } };
  class FakeUtterance { constructor(text) { this.text = text; } }
  class FakeFileReader {
    readAsDataURL() { queueMicrotask(() => { this.result = "data:audio/webm;base64,AAAA"; this.onload?.(); }); }
  }
  const api = async (path, init) => { apiCalls.push([path, init]);
    return opts.api ? opts.api(path, init) : {}; };
  const voice = new Function("window", "navigator", "document", "$", "state", "act", "api",
    "toast", "saveDraft", "load", "boardCounts", "goFactory", "speechSynthesis",
    "SpeechSynthesisUtterance", "MediaRecorder", "FileReader",
    src + `\nreturn { toggleVoiceNote, listenOnce, speak, chunkSpeech, spliceDictation, stopAllVoice,
      get noteRec() { return noteRec; }, get noteSession() { return noteSession; },
      get dictateRec() { return dictateRec; }, get commandRec() { return commandRec; } };`)(
    window, navigator, document, $, { settings: { voice: { lang: "en-US", voiceURI: "", rate: 1, pitch: 1 } } },
    async (fn) => fn(), api, (m, e) => toasts.push([m, e]), () => {}, async () => {},
    () => ({ running: 0, verify: 0, queued: 0, done: 0 }), () => {}, synth, FakeUtterance, FakeMR, FakeFileReader);
  return { voice, els, $, noteBtn, noteBtn2, srInstances, mrInstances, streams, toasts,
    apiCalls, spoken, synth, listeners, get gumCalls() { return gumCalls; } };
}

test("voice note: double-tap during getUserMedia spawns one stream, cancel stops its tracks", async () => {
  const gate = deferred();
  const env = makeEnv({ gum: () => gate.promise });
  const p = env.voice.toggleVoiceNote("m1", env.noteBtn);
  assert.equal(env.gumCalls, 1);
  assert.equal(env.noteBtn.textContent, "Starting…");
  await env.voice.toggleVoiceNote("m2", env.noteBtn2); // second tap = cancel, not a 2nd recorder
  assert.equal(env.gumCalls, 1, "no second getUserMedia");
  assert.equal(env.voice.noteSession, null);
  assert.equal(env.noteBtn.textContent, "Voice note", "button reset on cancel");
  const stream = { track: { stopped: 0, stop() { this.stopped++; } },
    getTracks() { return [this.track]; } };
  gate.resolve(stream);
  await p; await flush();
  assert.equal(stream.track.stopped, 1, "late-arriving stream tracks stopped");
  assert.equal(env.mrInstances.length, 0, "no recorder created after cancel");
  assert.equal(env.apiCalls.length, 0);
});

test("voice note: MediaRecorder constructor throw does not leak the mic stream", async () => {
  const env = makeEnv({ mrThrows: true });
  await env.voice.toggleVoiceNote("m1", env.noteBtn);
  assert.equal(env.streams[0].track.stopped, 1, "tracks stopped on constructor throw");
  assert.equal(env.voice.noteSession, null);
  assert.equal(env.voice.noteRec, null);
  assert.equal(env.noteBtn.textContent, "Voice note");
  assert.ok(!env.noteBtn.classes.has("listening"));
  assert.match(env.toasts.at(-1)[0], /could not start/);
});

test("voice note: getUserMedia rejection resets state; cancel-then-reject stays silent", async () => {
  const env = makeEnv({ gum: () => Promise.reject(new Error("denied")) });
  await env.voice.toggleVoiceNote("m1", env.noteBtn);
  assert.equal(env.voice.noteSession, null);
  assert.equal(env.noteBtn.textContent, "Voice note");
  assert.match(env.toasts.at(-1)[0], /Microphone access is blocked/);

  const gate = deferred();
  const env2 = makeEnv({ gum: () => gate.promise });
  const p = env2.voice.toggleVoiceNote("m1", env2.noteBtn);
  await env2.voice.toggleVoiceNote("m1", env2.noteBtn); // cancel
  gate.reject(new Error("denied"));
  await p; await flush();
  assert.equal(env2.toasts.length, 1, "only the cancel toast, no blocked toast after cancel");
  assert.equal(env2.voice.noteSession, null);
});

test("voice note: happy path stops tracks + transcript recognition, uploads once", async () => {
  const env = makeEnv();
  await env.voice.toggleVoiceNote("m1", env.noteBtn);
  assert.equal(env.noteBtn.textContent, "Stop and save");
  assert.ok(env.voice.noteRec, "recorder active");
  const transcriptRec = env.srInstances.at(-1);
  transcriptRec.result("hello note", true);
  await env.voice.toggleVoiceNote("m1", env.noteBtn); // stop and save
  await flush();
  assert.equal(env.streams[0].track.stopped, 1, "mic tracks stopped");
  assert.equal(transcriptRec.aborts, 1, "transcript recognition aborted");
  assert.equal(env.apiCalls.length, 1);
  assert.match(env.apiCalls[0][0], /\/api\/missions\/m1\/voice-notes/);
  assert.equal(JSON.parse(env.apiCalls[0][1].body).transcript, "hello note");
  assert.equal(env.voice.noteSession, null);
  assert.equal(env.voice.noteRec, null);
  assert.equal(env.noteBtn.textContent, "Voice note");
  env.mrInstances[0].onstop(); // duplicate onstop must not re-upload
  await flush();
  assert.equal(env.apiCalls.length, 1);
});

test("voice note: taps during saving are ignored (single active recorder)", async () => {
  const gate = deferred();
  const env = makeEnv({ api: () => gate.promise });
  await env.voice.toggleVoiceNote("m1", env.noteBtn);
  await env.voice.toggleVoiceNote("m1", env.noteBtn); // stop -> saving (api pending)
  await flush();
  assert.equal(env.voice.noteSession?.phase, "saving");
  assert.equal(env.streams[0].track.stopped, 1, "mic already off while saving");
  await env.voice.toggleVoiceNote("m2", env.noteBtn2);
  assert.equal(env.gumCalls, 1, "no new recording while saving");
  gate.resolve({});
  await flush();
  assert.equal(env.voice.noteSession, null, "state resets after save settles");
});

test("voice note: recorder error and mic disconnect discard, stop tracks, reset", async () => {
  for (const trigger of ["error", "ended"]) {
    const env = makeEnv();
    await env.voice.toggleVoiceNote("m1", env.noteBtn);
    if (trigger === "error") env.mrInstances[0].onerror(new Error("boom"));
    else env.streams[0].track.listeners.ended();
    await flush();
    assert.equal(env.streams[0].track.stopped, 1, `${trigger}: tracks stopped`);
    assert.equal(env.voice.noteSession, null, `${trigger}: session cleared`);
    assert.equal(env.voice.noteRec, null);
    assert.equal(env.noteBtn.textContent, "Voice note");
    assert.equal(env.apiCalls.length, 0, `${trigger}: nothing uploaded`);
    assert.ok(env.toasts.length >= 1, `${trigger}: user told`);
  }
});

test("voice note: pagehide/unmount discards recording and stops the mic", async () => {
  const env = makeEnv();
  await env.voice.toggleVoiceNote("m1", env.noteBtn);
  assert.ok(env.listeners.pagehide, "pagehide handler registered");
  env.listeners.pagehide();
  await flush();
  assert.equal(env.streams[0].track.stopped, 1);
  assert.equal(env.voice.noteSession, null);
  assert.equal(env.apiCalls.length, 0, "discarded, not half-uploaded");
});

test("dictation: stop/start race — stale session cannot null or overwrite the new one", async () => {
  const env = makeEnv();
  env.$("#missionObjective").value = "Task";
  env.$("#dictateBtn").onclick();
  const first = env.srInstances.at(-1);
  first.result("hello");
  assert.equal(env.$("#missionObjective").value, "Task hello");
  env.$("#missionObjective").value += " EDIT"; // user edits while listening
  first.result("hello world");
  assert.equal(env.$("#missionObjective").value, "Task hello world EDIT",
    "edits made while listening are preserved");
  env.$("#dictateBtn").onclick(); // stop
  env.$("#dictateBtn").onclick(); // start again before old onend fires
  const second = env.srInstances.at(-1);
  assert.notEqual(second, first);
  first.onend(); // stale terminal callback
  assert.equal(env.voice.dictateRec, second, "new session not nulled by old onend");
  assert.ok(env.$("#dictateBtn").classes.has("listening"), "listening UI intact");
  first.result("stale words"); // stale results never write
  assert.ok(!env.$("#missionObjective").value.includes("stale"));
  second.result("again", true);
  assert.ok(env.$("#missionObjective").value.endsWith("again"));
  second.onend();
  assert.equal(env.voice.dictateRec, null);
  assert.ok(!env.$("#dictateBtn").classes.has("listening"));
});

test("dictation/command: start failure returns no dead session; retry works", () => {
  const env = makeEnv({ srStartThrows: true });
  env.$("#dictateBtn").onclick();
  assert.equal(env.voice.dictateRec, null, "no stuck dead recorder");
  assert.ok(!env.$("#dictateBtn").classes.has("listening"));
  assert.match(env.$("#dictateState").textContent, /could not start/);
  env.$("#commandBtn").onclick();
  assert.equal(env.voice.commandRec, null);
  assert.ok(!env.$("#commandBtn").classes.has("listening"));
});

test("command: stop/start race — stale onend cannot clear the new session or its confirm", () => {
  const env = makeEnv();
  env.$("#commandBtn").onclick();
  const first = env.srInstances.at(-1);
  env.$("#commandBtn").onclick(); // stop
  env.$("#commandBtn").onclick(); // start again
  const second = env.srInstances.at(-1);
  first.onend();
  assert.equal(env.voice.commandRec, second);
  assert.ok(env.$("#commandBtn").classes.has("listening"));
  second.result("read status", true);
  assert.equal(env.$("#voiceConfirmRow").hidden, false, "confirm row shown for new command");
  second.onend();
  assert.equal(env.voice.commandRec, null);
  assert.equal(env.$("#voiceConfirmRow").hidden, false, "confirm survives session end");
  env.$("#voiceCancelBtn").onclick(); // clear the 30s confirm timer
});

test("mutual exclusion: note start aborts dictation; dictation blocked while noting", async () => {
  const env = makeEnv();
  env.$("#dictateBtn").onclick();
  const dictate = env.srInstances.at(-1);
  await env.voice.toggleVoiceNote("m1", env.noteBtn);
  assert.equal(dictate.aborts, 1, "dictation aborted when note starts");
  assert.equal(env.voice.dictateRec, null);
  const before = env.srInstances.length;
  env.$("#dictateBtn").onclick();
  assert.equal(env.srInstances.length, before, "no dictation while a note records");
  assert.match(env.$("#dictateState").textContent, /voice note is being recorded/);
  env.voice.stopAllVoice();
  await flush();
  assert.equal(env.streams[0].track.stopped, 1);
  assert.equal(env.voice.noteSession, null);
});

test("speech: long text is chunked at word boundaries with nothing truncated", () => {
  const env = makeEnv();
  const sentence = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ") + ".";
  const chunks = env.voice.chunkSpeech(sentence);
  assert.ok(chunks.every((c) => c.length <= 220));
  assert.equal(chunks.join(" "), sentence, "every word spoken exactly once");
  const longWord = "x".repeat(500);
  assert.equal(env.voice.chunkSpeech(longWord).join(""), longWord);
  env.voice.speak(sentence + " " + sentence); // >4000 chars total path also intact
  assert.equal(env.spoken.map((u) => u.text).join(" "), sentence + " " + sentence);
});

test("spliceDictation: edited segment appends instead of overwriting user words", () => {
  const env = makeEnv();
  const seg = { start: 4, text: " hello" };
  assert.deepEqual(env.voice.spliceDictation("Task hello EDIT", seg, " hello world"),
    { value: "Task hello world EDIT", seg: { start: 4, text: " hello world" } });
  const edited = env.voice.spliceDictation("Task HELLO", seg, "hello world");
  assert.equal(edited.value, "Task HELLO hello world", "user edit inside segment preserved");
});
