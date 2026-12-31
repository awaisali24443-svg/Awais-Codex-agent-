/* ==========================================================================
   Codex — client.

   The rule this file follows: the server owns the run, this only draws it.
   Nothing here is required for a task to finish, so a dropped connection, a
   backgrounded tab or a phone that sleeps mid-task costs nothing. On reconnect
   the stream replays from the last event we acknowledged and the UI is whole
   again.

   Two kinds of event arrive:
     *.delta    decoration. No id, never stored, dropped when the socket is
                busy. Rendered instantly so tokens appear as they are produced.
     everything else is durable and carries `id:`. A snapshot carries the FULL
                text so far, so drawing it is a replace, not an append — replay
                is idempotent and no merge logic can drift.
   ========================================================================== */

/* `$` hands back whatever element the id names. The cast keeps the file
   checkable: without it, every `el.prompt.value` is an error on `HTMLElement`,
   the noise buries the mistakes worth catching (a function that does not
   exist), and the check gets turned off. */
const $ = (id) => /** @type {any} */ (document.getElementById(id));

const el = {
  login: $('screen-login'),
  app: $('screen-app'),
  loginForm: $('login-form'),
  loginKey: $('login-key'),
  loginSubmit: $('login-submit'),
  loginHint: $('login-hint'),

  stream: $('stream'),
  thread: $('thread'),
  hero: $('hero'),
  chips: $('chips'),
  composer: $('composer'),
  prompt: $('prompt'),
  send: $('btn-send'),

  drawer: $('drawer'),
  scrim: $('scrim'),
  convos: $('convos'),
  budget: $('budget'),
  memory: $('memory'),
  memoryTitle: $('memory-title'),
  memoryBody: $('memory-body'),
  memoryToggle: $('memory-toggle'),
  settings: $('settings'),
  settingsTitle: $('settings-title'),
  settingsBody: $('settings-body'),
  settingsToggle: $('settings-toggle'),
  topbarTitle: $('topbar-title'),
  statusDot: $('status-dot'),
  toast: $('toast'),
  srStatus: $('sr-status'),
  menu: $('btn-menu'),
  closeDrawerBtn: $('btn-close-drawer'),
  note: $('composer-note'),
};

const APP_TITLE = el.topbarTitle.textContent.trim() || 'Codex';

const state = {
  conversationId: null,
  runId: null,
  source: null,
  card: null,
  lastEventId: 0,
  running: false,
  submitting: false,
  conversations: [],
  budget: null,
  memory: null,
  settings: null,
};

/* Generation counters are the race defence: every navigation bumps viewGen,
   every sign-in/out bumps sessionGen, and any await that resumes under a
   stale generation drops its result instead of drawing into the wrong
   conversation — or into a signed-out screen. */
let viewGen = 0;
let sessionGen = 0;
let memoryTimer;
let suppressSecretRestore = false;

const asArray = (value) => (Array.isArray(value) ? value : []);
const asText = (value) => (typeof value === 'string' ? value : value == null ? '' : String(value));
const asNumber = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

/* ------------------------------------------------------------------ api -- */

async function api(path, options = {}) {
  const { headers, signal, skipAuthRedirect, timeoutMs = 60_000, ...rest } = options;
  // A hung request must not hang the UI with it (login spinner forever).
  const controller = signal ? null : new AbortController();
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let res;
  try {
    res = await fetch(path, {
      ...rest,
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', ...(headers || {}) },
      signal: signal || controller.signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError' && !signal) {
      throw Object.assign(new Error('The server took too long to answer. Try again.'), { status: 0 });
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (res.status === 401) {
    // A failed login attempt is not a session expiry: tearing down here would
    // wipe the typed key before the hint explaining the failure is read.
    if (!skipAuthRedirect) showLogin();
    /** @type {Error & { status: number, body?: unknown }} */
    const err = Object.assign(new Error('unauthorized'), { status: 401 });
    throw err;
  }

  const raw = await res.text();
  let body = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = { message: raw }; }

  if (!res.ok) {
    /** @type {Error & { status: number, body: unknown }} */
    const err = Object.assign(new Error(body?.message || body?.error || `HTTP ${res.status}`), {
      status: res.status,
      body,
    });
    throw err;
  }
  return body;
}

/* --------------------------------------------------------------- screens -- */

/* One teardown for sign-out and session expiry alike: nothing from the old
   session — thread, history, memory, settings, typed secrets, a live stream,
   a pending panel reload — may survive into the login screen or the next
   sign-in. */
function teardownSession() {
  sessionGen += 1;
  viewGen += 1;
  clearTimeout(memoryTimer);
  closeStream();
  state.conversationId = null;
  state.runId = null;
  state.card = null;
  state.lastEventId = 0;
  state.running = false;
  state.submitting = false;
  state.conversations = [];
  state.budget = null;
  state.memory = null;
  state.settings = null;
  el.thread.innerHTML = '';
  el.convos.innerHTML = '';
  el.budget.innerHTML = '';
  el.memoryBody.innerHTML = '';
  el.settingsBody.innerHTML = '';
  el.memory.hidden = true;
  el.settings.hidden = true;
  el.prompt.value = '';
  el.topbarTitle.textContent = APP_TITLE;
  el.statusDot.hidden = true;
  note('');
  closeDrawer();
}

function showLogin() {
  teardownSession();
  el.app.hidden = true;
  el.login.hidden = false;
  el.loginKey.value = '';
  setTimeout(() => { if (!el.login.hidden) el.loginKey.focus(); }, 60);
}

function showApp() {
  const focusWasInLogin = el.login.contains(document.activeElement);
  el.login.hidden = true;
  el.app.hidden = false;
  // After sign-in focus would otherwise be dropped to <body> with the hidden
  // form; on a cold boot (focus on body) nothing is stolen.
  if (focusWasInLogin) el.prompt.focus();
}

/** @type {ReturnType<typeof setTimeout> | undefined} */
let toastTimer;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let toastHideTimer;
let toastShowing = false;
const toastQueue = [];

/* Polite announcements for milestones only (run started/complete, loaded).
   Streaming tokens are deliberately not live: a screen reader re-reading
   every delta would bury the answer it is trying to deliver. */
function announce(message) {
  el.srStatus.textContent = '';
  requestAnimationFrame(() => { el.srStatus.textContent = message; });
}

function toast(message, ms = 4200) {
  // Queue rather than replace: a second toast used to silently eat the first
  // (and the first's hide timer could then hide the second early).
  if (toastShowing) { toastQueue.push([message, ms]); return; }
  toastShowing = true;
  clearTimeout(toastHideTimer);
  el.toast.hidden = false;
  el.toast.textContent = message;
  requestAnimationFrame(() => el.toast.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.toast.classList.remove('show');
    toastHideTimer = setTimeout(() => {
      el.toast.hidden = true;
      toastShowing = false;
      const next = toastQueue.shift();
      if (next) toast(next[0], next[1]);
    }, 220);
  }, ms);
}

function note(message) {
  if (!message) { el.note.hidden = true; el.note.textContent = ''; return; }
  el.note.hidden = false;
  el.note.textContent = message;
}

/* ---------------------------------------------------------------- login --- */

el.loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (el.loginSubmit.disabled) return;
  // Not trimmed: a key that legitimately begins or ends with a space must be
  // able to match. Only a truly empty field is a no-op.
  const key = el.loginKey.value;
  if (!key) return;

  el.loginSubmit.disabled = true;
  el.loginSubmit.textContent = 'Checking…';
  el.loginSubmit.setAttribute('aria-busy', 'true');
  el.loginHint.classList.remove('bad');
  el.loginKey.removeAttribute('aria-invalid');

  try {
    await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ key }), skipAuthRedirect: true });
    el.loginHint.textContent = 'You’re in. This device will stay signed in.';
    // The key is not kept in localStorage on purpose: the httpOnly cookie is
    // the credential, so a script on this page can never read it back out.
    el.loginKey.value = '';
    await enter();
  } catch (err) {
    el.loginHint.classList.add('bad');
    el.loginKey.setAttribute('aria-invalid', 'true');
    el.loginHint.textContent =
      err.status === 401 ? 'That key doesn’t match. Check it and try again.' : 'Can’t reach the server. Check your connection and try again.';
    el.loginKey.focus();
    el.loginKey.select();
  } finally {
    el.loginSubmit.disabled = false;
    el.loginSubmit.removeAttribute('aria-busy');
    el.loginSubmit.textContent = 'Continue';
  }
});

el.loginKey.addEventListener('input', () => el.loginKey.removeAttribute('aria-invalid'));

/* ----------------------------------------------------------------- boot -- */

let entering = false;

async function enter() {
  if (entering) return;
  entering = true;
  const gen = ++sessionGen;
  const view = ++viewGen;
  try {
    showApp();
    renderThread([]);
    showHero(false);
    // Panels load alongside the active-run check, not before it: a slow
    // settings fetch must not delay reattaching to a live run, and a 401 in
    // any of them tears the session down (gen check below then stops us).
    const panels = Promise.allSettled([loadConversations(), loadBudget(), loadMemory(), loadSettings()]);

    let run = null;
    try {
      ({ run } = await api('/api/runs/active'));
    } catch { /* not fatal: just means nothing is running */ }
    if (gen !== sessionGen || view !== viewGen) return;

    if (run?.id) {
      state.conversationId = run.conversationId ?? null;
      showHero(false);
      el.topbarTitle.textContent =
        state.conversations.find((c) => c.id === state.conversationId)?.title ?? APP_TITLE;
      renderAsk(asText(run.prompt));
      setRunning(true);
      attach(run.id, 0, { startedAt: run.startedAt });
      renderConversations();
      toast('A task is already running — here it is, live.');
      void panels;
      return;
    }

    await panels;
    if (gen !== sessionGen || view !== viewGen) return;
    if (state.conversationId) {
      await openConversation(state.conversationId);
    } else {
      showHero(true);
    }
  } finally {
    entering = false;
  }
}

function showHero(on) {
  el.hero.hidden = !on;
  el.chips.classList.toggle('hide', !on);
}

/* ---------------------------------------------------------- conversations -- */

async function loadConversations() {
  const gen = sessionGen;
  try {
    const data = await api('/api/conversations');
    if (gen !== sessionGen) return;
    // Validate at the boundary: a malformed payload must not poison state so
    // that a later .find/.length throws somewhere unrelated.
    state.conversations = asArray(data?.conversations).filter((c) => c && typeof c === 'object' && c.id != null);
    renderConversations();
  } catch (err) {
    if (gen !== sessionGen || err?.status === 401) return;
    if (!state.conversations.length) {
      el.convos.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'empty-note';
      p.innerHTML = '<span class="empty-title">Couldn’t load tasks</span><span class="empty-hint">Check your connection.</span>';
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn';
      retry.textContent = 'Retry';
      retry.addEventListener('click', () => loadConversations());
      el.convos.append(p, retry);
    }
  }
}

function renderConversations() {
  el.convos.innerHTML = '';
  if (!state.conversations.length) {
    const p = document.createElement('p');
    p.className = 'empty-note';
    p.innerHTML = '<span class="empty-title">No tasks yet</span><span class="empty-hint">Your conversations will appear here.</span>';
    el.convos.append(p);
    return;
  }

  for (const convo of state.conversations) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'convo' + (convo.id === state.conversationId ? ' on' : '');
    if (convo.id === state.conversationId) button.setAttribute('aria-current', 'true');

    const title = document.createElement('span');
    title.className = 'convo-title';
    title.textContent = asText(convo.title) || 'Untitled task';

    const meta = document.createElement('small');
    meta.className = 'convo-meta';
    const runs = asNumber(convo.runCount);
    meta.textContent = `${relativeTime(convo.updatedAt)} · ${runs} run${runs === 1 ? '' : 's'}`;

    button.append(title, meta);
    button.addEventListener('click', () => {
      closeDrawer();
      openConversation(convo.id);
    });
    el.convos.append(button);
  }
}

/* Navigating away from a live run detaches this screen from it — the run
   itself keeps going on the server, and reopening its conversation (or
   reloading) reattaches. What must never happen is the old stream drawing
   into a detached card and posting its notices into the new conversation. */
function detachRun() {
  closeStream();
  state.card = null;
  state.runId = null;
  state.lastEventId = 0;
  if (state.running) setRunning(false);
}

async function openConversation(id) {
  const view = ++viewGen;
  const gen = sessionGen;
  const stale = () => view !== viewGen || gen !== sessionGen;
  detachRun();
  state.conversationId = id;
  el.topbarTitle.textContent = state.conversations.find((c) => c.id === id)?.title ?? APP_TITLE;
  showHero(false);
  renderThread([]);
  const loading = renderNotice('Loading conversation…', false, 'info');
  loading.classList.add('is-loading');
  loading.setAttribute('aria-busy', 'true');

  try {
    const data = await api(`/api/conversations/${encodeURIComponent(id)}/messages`);
    if (stale()) return;
    const messages = asArray(data?.messages).filter((m) => m && typeof m === 'object');
    loading.remove();
    if (!messages.length) {
      const empty = renderNotice('Nothing here yet. Send a task below to begin.', false, 'info');
      empty.classList.add('is-empty');
    }
    // Files belong to a run, and messages carry their runId, so history shows
    // the same downloads the live card did instead of losing them on navigate.
    const anchors = new Map();
    for (const message of messages) {
      let node = null;
      if (message.role === 'user') node = renderAsk(asText(message.content));
      else if (message.role === 'assistant') node = renderAnswer(asText(message.content));
      if (node && message.runId) {
        const prior = anchors.get(message.runId);
        if (!prior || message.role === 'assistant') anchors.set(message.runId, node);
      }
    }
    for (const [runId, anchor] of anchors) {
      const files = document.createElement('div');
      files.className = 'files';
      anchor.after(files);
      void loadArtifacts({ runId, files });
    }
    announce(`${el.topbarTitle.textContent} loaded.`);

    // A run may still be live in this conversation (we detached on the way
    // out, or it was started from WhatsApp): reattach rather than showing a
    // dead transcript with Send enabled into a 409.
    try {
      const { run } = await api('/api/runs/active');
      if (stale()) return;
      if (run?.id && run.conversationId === id && !state.running) {
        const lastUser = [...messages].reverse().find((m) => m.role === 'user');
        if (asText(lastUser?.content) !== asText(run.prompt)) renderAsk(asText(run.prompt));
        setRunning(true);
        attach(run.id, 0, { startedAt: run.startedAt });
      }
    } catch { /* no live run to reattach to */ }
  } catch (err) {
    if (stale() || err?.status === 401) return;
    loading.remove();
    renderNotice('Couldn’t load this conversation. Check your connection and try again.', true, 'warn');
  }

  if (stale()) return;
  renderConversations();
  scrollToEnd(true);
}

/* --------------------------------------------------------------- drawing -- */

function renderThread(nodes) {
  el.thread.innerHTML = '';
  for (const node of nodes) el.thread.append(node);
}

function renderAsk(text) {
  el.thread.querySelector('.notice.is-empty')?.remove();
  const node = document.createElement('div');
  node.className = 'ask';
  node.setAttribute('role', 'article');
  node.setAttribute('aria-label', 'Your task');
  node.textContent = text;
  el.thread.append(node);
  scrollToEnd();
  return node;
}

function renderAnswer(text) {
  const node = document.createElement('div');
  node.className = 'answer';
  node.setAttribute('role', 'article');
  node.setAttribute('aria-label', 'Codex reply');
  node.innerHTML = markdown(text);
  el.thread.append(node);
  scrollToEnd();
  return node;
}

function renderNotice(text, bad = false, icon = 'info') {
  const node = document.createElement('div');
  node.className = 'notice' + (bad ? ' bad' : '');
  node.setAttribute('role', bad ? 'alert' : 'status');
  node.innerHTML = `${iconFor(icon)}<span class="notice-text"></span>`;
  node.querySelector('.notice-text').textContent = text;
  el.thread.append(node);
  scrollToEnd();
  return node;
}

/* A run in progress is drawn as one card: thinking, then steps, then answer. */
function createRunCard(runId = null, startedAt = null) {
  const card = document.createElement('div');
  card.className = 'run';
  card.setAttribute('role', 'article');
  card.setAttribute('aria-label', 'Task run');
  card.setAttribute('aria-busy', 'true');

  const thinking = document.createElement('details');
  thinking.className = 'thinking';
  thinking.open = true;
  thinking.innerHTML = `
    <summary class="thinking-head">
      <span class="spinner" aria-hidden="true"></span>
      <span class="label">Thinking…</span>
      <span class="meta"></span>
      <svg class="thinking-chevron" aria-hidden="true" focusable="false" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>
    </summary>
    <div class="thinking-body"></div>`;

  const steps = document.createElement('div');
  steps.className = 'steps';
  steps.setAttribute('role', 'list');
  steps.setAttribute('aria-label', 'Task steps');

  const answer = document.createElement('div');
  answer.className = 'answer';

  // Filled at the end of the run, from the artifact record rather than from the
  // stream, so a replayed or reopened conversation shows the same files.
  const files = document.createElement('div');
  files.className = 'files';

  card.append(thinking, steps, answer, files);
  el.thread.append(card);
  scrollToEnd();

  const startedMs = startedAt ? new Date(startedAt).getTime() : NaN;
  const runCard = {
    card,
    files,
    runId,
    thinking,
    thinkingBody: thinking.querySelector('.thinking-body'),
    thinkingMeta: thinking.querySelector('.meta'),
    thinkingLabel: thinking.querySelector('.label'),
    spinner: thinking.querySelector('.spinner'),
    steps,
    answer,
    // the durable text, and the un-acknowledged tail drawn on top of it
    thinkingText: '',
    thinkingTail: '',
    answerText: '',
    answerTail: '',
    stepIndex: new Map(),
    pendingTools: [],
    finished: false,
    thinkingUserToggled: false,
    drawQueued: false,
    reattachAttempts: 0,
    elapsed: null,
    // Elapsed is measured from when the run started, not from when this
    // screen happened to attach to it.
    startedAt: Number.isFinite(startedMs) ? startedMs : Date.now(),
  };
  thinking.addEventListener('toggle', () => { runCard.thinkingUserToggled = true; });
  return runCard;
}

function drawThinking(card) {
  const text = card.thinkingText + card.thinkingTail;
  card.thinkingBody.textContent = text || 'Working on it…';
  card.thinkingBody.classList.toggle('is-placeholder', !text);
  card.thinkingMeta.textContent = card.elapsed ?? `${Math.round(text.length / 4)} tok`;
}

function drawAnswer(card, streaming) {
  const text = card.answerText + card.answerTail;
  card.answer.innerHTML = markdown(text) + (streaming ? '<span class="caret" aria-hidden="true"></span>' : '');
}

/* Deltas can arrive far faster than frames. Coalesce redraws to one per
   frame instead of re-parsing the whole markdown per token (O(n^2), and it
   destroys any text selection the reader just made). */
function scheduleDraw(card) {
  if (card.drawQueued) return;
  card.drawQueued = true;
  requestAnimationFrame(() => {
    card.drawQueued = false;
    if (card.finished) return;
    drawThinking(card);
    drawAnswer(card, true);
    scrollToEnd();
  });
}

function addStep(card, key, { name, detail = '', icon = 'dot', done = false }) {
  let step = card.stepIndex.get(key);
  if (!step) {
    step = document.createElement('div');
    step.className = 'step is-active';
    step.setAttribute('role', 'listitem');
    step.setAttribute('aria-current', 'step');
    step.innerHTML = `
      <div class="step-rail"><span class="step-icon">${iconFor(icon)}</span></div>
      <div class="step-body">
        <div class="step-name"></div>
        <div class="step-detail" hidden></div>
      </div>`;
    card.steps.append(step);
    card.stepIndex.set(key, step);
  }

  step.querySelector('.step-name').textContent = name;
  if (detail === null) {
    const detailNode = step.querySelector('.step-detail');
    detailNode.hidden = true;
    detailNode.textContent = '';
  } else if (detail) {
    const detailNode = step.querySelector('.step-detail');
    detailNode.hidden = false;
    detailNode.textContent = detail;
  }
  if (done) {
    step.removeAttribute('aria-current');
    step.classList.remove('is-active');
    step.classList.add('is-done');
    step.querySelector('.step-icon').innerHTML = iconFor('check');
  }
  scrollToEnd();
  return step;
}

/* ----------------------------------------------------------------- icons -- */

const ICONS = {
  check: '<path d="M20 6 9 17l-5-5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 8h.01M12 11v5"/>',
  warn: '<path d="M12 3 2 20h20L12 3Z"/><path d="M12 9v5M12 17h.01"/>',
  code: '<path d="m8 8-4 4 4 4M16 8l4 4-4 4"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z"/><path d="M14 3v5h5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  terminal: '<path d="m5 7 5 5-5 5M13 17h6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18"/>',
  android: '<rect x="6" y="2" width="12" height="20" rx="3"/><path d="M11 18h2"/>',
  package: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9Z"/><path d="M12 12l8-4.5M12 12v9M12 12 4 7.5"/>',
  spark: '<path d="M12 3v5M12 16v5M3 12h5M16 12h5"/>',
};

function iconFor(name) {
  const path = ICONS[name] || ICONS.info;
  return `<svg aria-hidden="true" focusable="false" viewBox="0 0 24 24">${path}</svg>`;
}

function iconForTool(name = '') {
  const n = asText(name).toLowerCase();
  if (/command|shell|exec|run|gradle|npm|build/.test(n)) return 'terminal';
  if (/create_file|edit_file|write|file/.test(n)) return 'file';
  if (/read|list|glob|dir|folder/.test(n)) return 'folder';
  if (/search|find|grep/.test(n)) return 'search';
  if (/browse|fetch|http|url|web/.test(n)) return 'globe';
  if (/apk|android|package/.test(n)) return 'android';
  if (/code|script|python/.test(n)) return 'code';
  return 'package';
}

/* ------------------------------------------------------------ event sink -- */

function handleEvent(card, event, data, eventId = null) {
  if (card.finished) return; // replayed terminal/tail events are no-ops
  if (!data || typeof data !== 'object') data = {};
  // Durable events carry a server sequence id: keying steps by it makes SSE
  // replay idempotent. children.length keys duplicated the whole timeline
  // on every reconnect.
  const key = (kind) => (eventId ? `${kind}:${eventId}` : `${kind}:${card.stepIndex.size}`);
  switch (event) {
    case 'run.started':
      note('');
      break;

    case 'log':
      addStep(card, key('log'), {
        name: asText(data.message) || 'Working…',
        icon: data.level === 'error' ? 'warn' : data.level === 'warn' ? 'warn' : 'info',
        done: true,
      });
      break;

    case 'tool.call': {
      const stepKey = key('tool');
      if (!card.stepIndex.has(stepKey)) card.pendingTools.push(stepKey);
      addStep(card, stepKey, {
        name: prettyTool(data.name),
        detail: shortJson(data.args),
        icon: iconForTool(data.name),
      });
      break;
    }

    case 'tool.result': {
      // Match the result to the oldest still-pending call, not to whatever
      // step happens to be last (a log line used to steal the check mark).
      const stepKey = card.pendingTools.shift();
      const step = stepKey ? card.stepIndex.get(stepKey) : null;
      if (step) {
        step.querySelector('.step-icon').innerHTML = iconFor('check');
        step.removeAttribute('aria-current');
        step.classList.remove('is-active');
        step.classList.add('is-done');
      }
      break;
    }

    case 'thinking.snapshot':
      card.thinkingText = asText(data.text);
      card.thinkingTail = '';
      scheduleDraw(card);
      break;

    case 'thinking.delta':
      card.thinkingTail += asText(data.chunk);
      // Never force the panel back open: if the reader collapsed it while
      // streaming, that choice stands.
      scheduleDraw(card);
      break;

    case 'text.snapshot':
      card.answerText = asText(data.text);
      card.answerTail = '';
      scheduleDraw(card);
      break;

    case 'text.delta':
      card.answerTail += asText(data.chunk);
      scheduleDraw(card);
      break;

    case 'run.environment':
      if (data.environmentId) {
        addStep(card, 'env', {
          name: 'Sandbox ready',
          detail: String(data.environmentId),
          icon: 'package',
          done: true,
        });
      }
      break;

    case 'artifact':
      addStep(card, data.id ? `artifact:${data.id}` : key('artifact'), {
        name: `Created ${asText(data.name) || 'a file'}`,
        detail: data.path ? String(data.path) : '',
        icon: iconForTool(asText(data.name)),
        done: true,
      });
      break;

    case 'memory.recall':
      // Only worth a line when something was actually remembered, and phrased
      // so it explains why the answer may sound like it knows you.
      if (asNumber(data.recalled) > 0) {
        addStep(card, 'memory', {
          name: `Recalled ${asNumber(data.recalled)} memor${asNumber(data.recalled) === 1 ? 'y' : 'ies'} about you`,
          icon: 'spark',
          done: true,
        });
      }
      break;

    case 'run.completed':
      finishCard(card, 'done');
      break;

    case 'run.failed':
      finishCard(card, 'failed', data);
      break;

    case 'run.cancelled':
      finishCard(card, 'cancelled');
      break;
  }
}

function finishCard(card, outcome, data = {}) {
  if (card.finished) return;
  card.finished = true;
  const isCurrent = state.card === card;
  if (isCurrent) {
    closeStream();
    state.runId = null;
    state.lastEventId = 0;
  }
  card.spinner.classList.add('done');
  card.spinner.style.animation = 'none';
  card.spinner.setAttribute('class', 'spinner done');
  card.elapsed = `${((Date.now() - card.startedAt) / 1000).toFixed(1)}s`;
  card.card.classList.add(`is-${outcome}`);
  card.card.setAttribute('aria-busy', 'false');
  if (outcome === 'done') announce('Task complete.');
  card.thinkingLabel.textContent =
    outcome === 'failed' ? 'Stopped with an error' : outcome === 'cancelled' ? 'Stopped' : 'Done';
  drawThinking(card);
  drawAnswer(card, false);
  // Collapse thinking once there is an answer to read — unless the reader
  // has been toggling it themselves.
  if (outcome === 'done' && !card.thinkingUserToggled && (card.answerText + card.answerTail).trim()) {
    card.thinking.open = false;
  }

  // Notices belong to the conversation on screen; a detached card finishing
  // late must not post into whatever replaced it.
  if (card.card.isConnected) {
    if (outcome === 'failed') {
      renderNotice(humanError(data.errorType, data.errorMessage), true, 'warn');
    } else if (outcome === 'cancelled') {
      renderNotice('Stopped. Anything already produced is kept below.', false, 'info');
    }
  }

  if (!isCurrent) return;
  note('');
  setRunning(false);
  loadBudget();
  loadConversations();
  loadArtifacts(card);
  // Extraction runs after the run is closed, so give it a moment to land
  // before asking what was learned — otherwise the list is always one behind.
  // Tracked + generation-checked so sign-out cannot be repopulated by it.
  const gen = sessionGen;
  clearTimeout(memoryTimer);
  memoryTimer = setTimeout(() => { if (gen === sessionGen) loadMemory(); }, 1_200);
}

/* Files the mission produced. Read from the artifact record, so it works the
   same live, on replay, and months later from the history drawer — and a file
   whose sandbox has expired still appears, with the reason it cannot be
   fetched rather than a silently broken link. */
async function loadArtifacts(card) {
  if (!card.runId || !card.files) return;
  const gen = sessionGen;
  try {
    const data = await api(`/api/runs/${encodeURIComponent(card.runId)}/artifacts`);
    if (gen !== sessionGen) return;
    const artifacts = asArray(data?.artifacts).filter((a) => a && typeof a === 'object');
    card.files.innerHTML = '';
    if (artifacts.length) {
      const heading = document.createElement('p');
      heading.className = 'files-title';
      heading.textContent = artifacts.length === 1 ? '1 file created' : `${artifacts.length} files created`;
      card.files.append(heading);
    }
    for (const artifact of artifacts) card.files.append(artifactChip(artifact));
  } catch (err) {
    if (gen !== sessionGen || err?.status === 401) return;
    card.files.innerHTML = '<p class="files-note">Files couldn’t be loaded.</p>';
  }
}

function artifactChip(artifact) {
  const name = asText(artifact.name) || 'download';
  const size = asNumber(artifact.size, NaN);
  const chip = document.createElement('button');
  chip.className = 'file';
  chip.type = 'button';
  chip.setAttribute('aria-label', `Download ${name}${size > 0 ? ` (${formatBytes(size)})` : ''}`);
  chip.innerHTML = `${iconFor('package')}<span class="file-name"></span>${size > 0 ? '<span class="file-size"></span>' : ''}`;
  chip.querySelector('.file-name').textContent = name;
  if (size > 0) chip.querySelector('.file-size').textContent = formatBytes(size);

  chip.addEventListener('click', async () => {
    if (chip.disabled) return;
    // Only ever fetch same-origin download URLs the API handed us.
    let target;
    try {
      target = new URL(asText(artifact.downloadUrl), location.origin);
    } catch { target = null; }
    if (!target || target.origin !== location.origin) {
      toast(`Couldn’t download ${name}. Try again.`);
      return;
    }
    chip.disabled = true; // .busy alone is pointer-events only; Enter repeats
    chip.classList.add('busy');
    chip.setAttribute('aria-busy', 'true');
    try {
      const response = await fetch(target, { credentials: 'same-origin' });
      if (response.status === 401) { showLogin(); return; }
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        toast(asText(body?.message) || `Couldn’t download ${name}. Try again.`);
        return;
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      document.body.append(link);
      link.click();
      link.remove();
      // Revoking synchronously can cancel the download in some browsers.
      setTimeout(() => URL.revokeObjectURL(url), 4_000);
      toast(`Downloaded ${name}.`);
    } catch {
      toast('Download failed — check your connection.');
    } finally {
      chip.disabled = false;
      chip.classList.remove('busy');
      chip.removeAttribute('aria-busy');
    }
  });

  return chip;
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

function humanError(type, message) {
  const known = {
    quota_exceeded: 'Today’s agent quota is used up. It resets around noon.',
    rate_limited: 'The agent was busy. Try again in a moment.',
    auth_failed: 'The API key was rejected. Check it in Settings.',
    agent_unavailable: 'That agent is no longer available. Try again.',
    idle_timeout: 'The agent went quiet, so the task was closed to free the slot.',
    budget_exceeded: 'You’ve used today’s runs. They reset at midnight UTC.',
    network_error: 'Lost the connection to the agent.',
    truncated: 'The agent finished without an answer. Try asking again.',
  };
  // Raw server messages can carry env var names, hosts and other internals;
  // the mapped copy above is what the operator needs.
  if (known[type]) return known[type];
  void message;
  return 'The task failed. Please try again.';
}

function prettyTool(name = '') {
  return String(name).replace(/[_-]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function shortJson(value) {
  if (!value || (typeof value === 'object' && !Object.keys(value).length)) return '';
  try {
    const text = JSON.stringify(value);
    return text.length > 220 ? `${text.slice(0, 220)}…` : text;
  } catch { return ''; }
}

/* ------------------------------------------------------------------ sse -- */

function closeStream() {
  if (state.source) {
    state.source.close();
    state.source = null;
  }
}

function attach(runId, after = 0, { card: existingCard = null, startedAt = null } = {}) {
  closeStream();
  state.runId = runId;
  state.lastEventId = asNumber(after);

  const card = existingCard || createRunCard(runId, startedAt);
  card.runId = runId;
  state.card = card;
  announce('Task running.');
  const url = `/api/runs/${encodeURIComponent(runId)}/stream${after ? `?after=${encodeURIComponent(after)}` : ''}`;
  const source = new EventSource(url, { withCredentials: true });
  state.source = source;

  const durable = [
    'run.started', 'log', 'tool.call', 'tool.result',
    'thinking.snapshot', 'text.snapshot', 'run.environment',
    'artifact', 'memory.recall',
    'run.completed', 'run.failed', 'run.cancelled',
  ];
  for (const name of durable) {
    source.addEventListener(name, (message) => {
      if (state.source !== source) return; // a superseded stream stays silent
      let data = {};
      try { data = JSON.parse(message.data); } catch { /* ignore */ }
      const seq = Number(message.lastEventId);
      if (Number.isFinite(seq) && seq > 0) state.lastEventId = Math.max(state.lastEventId, seq);
      handleEvent(card, name, data, message.lastEventId || null);
    });
  }

  // Decoration only — no id, so these never move the replay position.
  source.addEventListener('text.delta', (m) => {
    try { handleEvent(card, 'text.delta', JSON.parse(m.data)); } catch { /* ignore */ }
  });
  source.addEventListener('thinking.delta', (m) => {
    try { handleEvent(card, 'thinking.delta', JSON.parse(m.data)); } catch { /* ignore */ }
  });

  source.addEventListener('end', () => {
    source.close();
    if (state.source === source) state.source = null;
    // 'end' normally follows a terminal event (card.finished). Without one
    // the UI would sit on "Working…" forever: reconcile with the server.
    if (!card.finished && state.card === card) void reconcileRun(card);
  });

  source.addEventListener('error', () => {
    // EventSource reconnects on its own and replays from Last-Event-ID, so a
    // blip is invisible. A CLOSED stream (e.g. 401) never reconnects, so
    // reconcile: session check first, then the run's real state.
    if (source.readyState === EventSource.CLOSED && state.running && state.card === card) {
      if (state.source === source) state.source = null;
      void reconcileRun(card);
    }
  });
}

/* The stream died without a terminal event. Ask the server what is true:
   still running -> reattach to the same card from the last durable event;
   no longer running -> settle the card so Send comes back; signed out ->
   api()'s 401 handling shows the login screen. Bounded attempts so a server
   that ends every stream cannot loop us. */
async function reconcileRun(card) {
  if (card.finished || state.card !== card) return;
  const gen = sessionGen;
  let run = null;
  try {
    ({ run } = await api('/api/runs/active'));
  } catch (err) {
    if (err?.status === 401 || gen !== sessionGen) return;
    note('Connection lost. The task keeps running — reopen to catch up.');
    return;
  }
  if (gen !== sessionGen || card.finished || state.card !== card) return;
  if (run?.id && run.id === card.runId) {
    if (card.reattachAttempts >= 3) {
      note('Connection lost. The task keeps running — reopen to catch up.');
      setRunning(false);
      return;
    }
    card.reattachAttempts += 1;
    attach(run.id, state.lastEventId, { card });
    return;
  }
  // The run is over but its terminal event never reached us. The transcript
  // on the server has the answer; reloading this conversation shows it.
  finishCard(card, 'cancelled');
  toast('That task finished while the connection was down.');
  if (state.conversationId) void openConversation(state.conversationId);
}

/* ------------------------------------------------------------- composer -- */

function setRunning(on) {
  state.running = on;
  el.statusDot.hidden = !on;
  el.statusDot.setAttribute('aria-hidden', 'true');
  el.send.setAttribute('aria-label', on ? 'Task running' : 'Send task');
  el.send.title = on ? 'Task running' : 'Send task (Enter)';
  el.topbarTitle.textContent = on ? 'Working…' : (state.conversations.find((c) => c.id === state.conversationId)?.title ?? APP_TITLE);
  el.send.disabled = on || state.submitting || !el.prompt.value.trim();
}

el.prompt.addEventListener('input', () => {
  autoGrow();
  el.send.disabled = state.running || state.submitting || !el.prompt.value.trim();
});

el.prompt.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    el.composer.requestSubmit();
  }
});

function autoGrow() {
  el.prompt.style.height = 'auto';
  el.prompt.style.height = `${Math.min(el.prompt.scrollHeight, window.innerHeight * 0.34)}px`;
}

for (const chip of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('.chip'))) {
  chip.addEventListener('click', () => {
    // A suggestion must never eat a draft already typed, nor force-enable
    // Send while a task is running.
    if (el.prompt.value.trim()) {
      toast('Your draft is kept — clear it first to use a suggestion.');
      el.prompt.focus();
      return;
    }
    el.prompt.value = chip.dataset.fill || '';
    autoGrow();
    el.send.disabled = state.running || state.submitting || !el.prompt.value.trim();
    el.prompt.focus();
    el.prompt.setSelectionRange(el.prompt.value.length, el.prompt.value.length);
  });
}

el.composer.addEventListener('submit', async (event) => {
  event.preventDefault();
  const prompt = el.prompt.value.trim();
  if (!prompt || state.running || state.submitting) return;

  // The draft stays in the composer until the server accepts the run: on
  // 429/500/offline it is still there to retry, not lost behind a bubble.
  state.submitting = true;
  el.send.disabled = true;
  showHero(false);
  const askNode = renderAsk(prompt);
  scrollToEnd(true);
  const gen = sessionGen;

  try {
    const data = await api('/api/runs', {
      method: 'POST',
      body: JSON.stringify({ prompt, conversationId: state.conversationId }),
    });
    if (gen !== sessionGen) return;
    const run = data?.run;
    if (!run?.id) throw new Error('Couldn’t start the task. Please try again.');
    if (el.prompt.value.trim() === prompt) { el.prompt.value = ''; autoGrow(); }
    state.conversationId = run.conversationId ?? state.conversationId;
    const budget = data.budget;
    if (budget && Number.isFinite(Number(budget.remaining)) && Number.isFinite(Number(budget.limit))) {
      note(`${asNumber(budget.remaining)} of ${asNumber(budget.limit)} runs left today`);
    }
    setRunning(true);
    attach(run.id, 0, { startedAt: run.startedAt });
    loadConversations();
    loadBudget();
  } catch (err) {
    if (gen !== sessionGen || err?.status === 401) return;
    // 409 means something is already running. That is a state, not a failure:
    // adopt that run — and its conversation — instead of showing an error.
    // The rejected prompt's bubble goes: the answer below is not its answer.
    if (err.status === 409 && err.body?.activeRunId) {
      askNode.remove();
      let active = null;
      try { ({ run: active } = await api('/api/runs/active')); } catch { /* attach by id anyway */ }
      if (gen !== sessionGen) return;
      if (active?.conversationId && active.conversationId !== state.conversationId) {
        viewGen += 1;
        state.conversationId = active.conversationId;
        renderThread([]);
        showHero(false);
        el.topbarTitle.textContent =
          state.conversations.find((c) => c.id === state.conversationId)?.title ?? APP_TITLE;
        if (active.prompt) renderAsk(asText(active.prompt));
      }
      renderNotice('Another task is still running, so here it is instead.', false, 'info');
      setRunning(true);
      attach(err.body.activeRunId, 0, { startedAt: active?.startedAt });
      loadConversations();
      return;
    }
    askNode.remove();
    if (err.status === 429) {
      renderNotice(humanError('budget_exceeded', err.body?.message), true, 'warn');
      return;
    }
    renderNotice(err.message || 'Couldn’t start the task. Please try again.', true, 'warn');
  } finally {
    state.submitting = false;
    el.send.disabled = state.running || !el.prompt.value.trim();
  }
});

/* --------------------------------------------------------------- budget -- */

async function loadBudget() {
  const gen = sessionGen;
  try {
    const data = await api('/api/budget');
    if (gen !== sessionGen) return;
    const buckets = asArray(data?.buckets).filter((b) => b && typeof b === 'object');
    state.budget = buckets.find((b) => b.bucket === 'web') || buckets[0] || null;
    renderBudget();
  } catch { /* the panel simply stays as it was */ }
}

function renderBudget() {
  el.budget.innerHTML = '';
  if (!state.budget) return;
  // Coerce + clamp: API values were interpolated into innerHTML/aria attrs
  // unescaped, and limit=0 produced NaN% widths.
  const limit = Math.max(0, asNumber(state.budget.limit));
  const used = Math.min(limit, Math.max(0, asNumber(state.budget.used)));
  const remaining = Math.max(0, asNumber(state.budget.remaining, limit - used));
  const pct = limit > 0 ? Math.min(100, Math.max(0, Math.round((used / limit) * 100))) : 0;

  const label = document.createElement('div');
  label.className = 'budget-label';
  const labelText = document.createElement('span');
  labelText.textContent = 'Runs today';
  const count = document.createElement('span');
  count.className = 'budget-count';
  count.textContent = `${remaining} of ${limit} left`;
  label.append(labelText, count);

  const bar = document.createElement('div');
  bar.className = 'budget-bar';
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', 'Runs used today');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', String(limit));
  bar.setAttribute('aria-valuenow', String(used));
  bar.setAttribute('aria-valuetext', `${remaining} of ${limit} runs left`);
  const fill = document.createElement('div');
  fill.className = 'budget-fill' + (limit > 0 && remaining <= limit * 0.15 ? ' low' : '');
  fill.style.width = `${pct}%`;
  bar.append(fill);
  el.budget.append(label, bar);
}

/* ----------------------------------------------------------------- memory -- */

/* Two panels in the drawer read the server's state: what the agent remembers
   and what it is configured with. Both are lazy and silent — a failure to load
   either must never take the app down with it, which is exactly what happened
   when `enter()` called a renderer that did not exist yet. */

async function loadMemory() {
  const gen = sessionGen;
  try {
    const data = await api('/api/memory');
    if (gen !== sessionGen) return;
    state.memory = data && typeof data === 'object' ? data : null;
    renderMemory();
  } catch { /* the app works without the panel */ }
}

function profileLine(profile) {
  if (!profile || typeof profile !== 'object') return '';
  const parts = [];
  if (profile.name) parts.push(asText(profile.name));
  if (profile.role) parts.push(asText(profile.role));
  if (profile.environment) parts.push(`on ${asText(profile.environment)}`);
  const frameworks = asArray(profile.preferredFrameworks).map(asText).filter(Boolean);
  if (frameworks.length) parts.push(frameworks.join(', '));
  const directives = asArray(profile.customDirectives).map(asText).filter(Boolean);
  if (directives.length) parts.push(directives.join('; '));
  return parts.join(' · ');
}

function renderMemory() {
  const data = state.memory;
  if (!data) return;

  const profile = profileLine(data.profile);
  const items = asArray(data.memories).filter((m) => m && typeof m === 'object');

  // Nothing learned yet: an empty "Remembered" section teaches the operator
  // nothing, so it stays out of the way until there is something in it.
  if (!profile && items.length === 0) {
    el.memory.hidden = true;
    return;
  }

  el.memory.hidden = false;
  el.memoryTitle.textContent = items.length ? `Remembered (${items.length})` : 'Remembered';

  const rows = [];
  if (profile) {
    rows.push(`<div class="memory-item"><span class="tag">you</span><span class="memory-text">${escapeHtml(profile)}</span></div>`);
  }
  for (const item of items.slice(0, 6)) {
    rows.push(
      `<div class="memory-item"><span class="tag">${escapeHtml(asText(item.category))}</span><span class="memory-text">${escapeHtml(asText(item.content))}</span></div>`,
    );
  }
  if (items.length > 6) {
    rows.push(`<div class="memory-note">And ${items.length - 6} more</div>`);
  }
  rows.push('<button type="button" class="memory-forget" id="memory-forget" aria-label="Forget everything remembered about you">Forget everything</button>');

  el.memoryBody.innerHTML = rows.join('');
  el.memoryBody.querySelector('#memory-forget')?.addEventListener('click', forgetEverything);
}

async function forgetEverything() {
  const button = el.memoryBody.querySelector('#memory-forget');
  if (button?.dataset.busy) return;
  if (!window.confirm('Forget everything remembered about you? This cannot be undone.')) return;
  if (button) { button.dataset.busy = '1'; button.setAttribute('aria-busy', 'true'); button.textContent = 'Forgetting…'; }
  const gen = sessionGen;
  try {
    const data = await api('/api/memory/clear', { method: 'POST' });
    if (gen !== sessionGen) return;
    const removed = asNumber(data?.removed);
    state.memory = null;
    el.memory.hidden = true;
    el.memoryBody.innerHTML = '';
    el.closeDrawerBtn.focus();
    toast(removed ? `Forgot ${removed} thing${removed === 1 ? '' : 's'}.` : 'Nothing was remembered.');
  } catch (err) {
    toast(err.message || 'Couldn’t clear memory. Please try again.');
    if (button) { button.dataset.busy = ''; button.removeAttribute('aria-busy'); button.textContent = 'Forget everything'; }
  }
}

/* --------------------------------------------------------------- settings -- */

const SECRET_STATE = {
  stored: (secret) => ({
    text: secret.fingerprint ? `saved here · ${secret.fingerprint}` : 'saved here',
    className: 'ok',
  }),
  environment: (secret) => ({
    text: secret.envVar ? `from ${secret.envVar} in the environment` : 'from the environment',
    className: 'ok',
  }),
  missing: () => ({ text: 'not set', className: 'bad' }),
  unreadable: () => ({ text: 'cannot decrypt — MASTER_KEY changed', className: 'bad' }),
};

async function loadSettings() {
  const gen = sessionGen;
  try {
    const data = await api('/api/settings');
    if (gen !== sessionGen) return;
    state.settings = data && typeof data === 'object' ? data : null;
    renderSettings();
  } catch { /* the app works without the panel */ }
}

function renderSettings() {
  const data = state.settings;
  if (!data) return;
  // Validate before unhiding: a malformed payload used to leave an empty
  // visible Settings panel behind.
  const settings = asArray(data.settings).filter((x) => x && typeof x === 'object' && x.key != null);
  const secretsList = asArray(data.secrets).filter((x) => x && typeof x === 'object' && x.name != null);
  const encryption = data.encryption && typeof data.encryption === 'object' ? data.encryption : {};
  if (!settings.length && !secretsList.length) { el.settings.hidden = true; return; }

  // Preserve an in-progress edit across the re-render (a save elsewhere, a
  // panel reload): focus, typed value and caret all survive.
  const active = /** @type {any} */ (document.activeElement);
  const dirtySetting = active?.classList?.contains('setting-input') && active.value !== active.defaultValue
    ? { key: active.dataset.setting, value: active.value, start: active.selectionStart, end: active.selectionEnd }
    : null;
  const openSecret = suppressSecretRestore ? null : /** @type {any} */ (el.settingsBody.querySelector('.secret-input'));
  const secretDraft = openSecret
    ? { name: openSecret.dataset.name, value: openSecret.value, focused: active === openSecret }
    : null;
  suppressSecretRestore = false;

  el.settings.hidden = false;
  const saved = settings.filter((x) => x.source === 'stored').length;
  el.settingsTitle.textContent = saved ? `Settings (${saved})` : 'Settings';

  const rows = settings.map((setting) => `
    <label class="setting-row">
      <span class="setting-label">
        ${escapeHtml(setting.label)}
        <em class="setting-source">${setting.source === 'stored' ? 'Saved here' : setting.envVar ? `From ${escapeHtml(asText(setting.envVar))}` : 'Default'}</em>
      </span>
      <input class="setting-input" data-setting="${escapeHtml(asText(setting.key))}"
        aria-label="${escapeHtml(asText(setting.label))}" autocomplete="off" spellcheck="false"
        type="${typeof setting.value === 'number' ? 'number' : 'text'}"
        value="${escapeHtml(asText(setting.value))}" />
    </label>`);

  const secrets = secretsList.map((secret) => {
    const state_ = (SECRET_STATE[secret.source] || SECRET_STATE.missing)(secret);
    return `
      <div class="secret" data-secret="${escapeHtml(asText(secret.name))}">
        <div class="secret-main">
          <span class="secret-name">${escapeHtml(asText(secret.label))}</span>
          <span class="secret-state ${state_.className}"><span class="secret-dot" aria-hidden="true"></span>${escapeHtml(state_.text)}</span>
        </div>
        <div class="secret-actions">
          <button type="button" class="btn primary" data-act="set" data-name="${escapeHtml(asText(secret.name))}" aria-label="Replace ${escapeHtml(asText(secret.label))}">Replace</button>
          ${secret.source === 'stored'
            ? `<button type="button" class="btn danger" data-act="remove" data-name="${escapeHtml(asText(secret.name))}" aria-label="Remove ${escapeHtml(asText(secret.label))}">Remove</button>`
            : ''}
        </div>
      </div>`;
  });

  // Whether the phone channel is actually connected. "Paste the API key" is the
  // whole setup, so the panel shows the result of having done it — including the
  // reason when it is not working, which is the difference between "it is off"
  // and "it is broken".
  const whatsapp = data.whatsapp;
  const whatsappNote = !whatsapp
    ? ''
    : whatsapp.state === 'running'
      ? `<p class="setting-note"><b>WhatsApp connected</b>${whatsapp.agentId ? ` as ${escapeHtml(whatsapp.agentId)}` : ''}. Text it a task and it answers here too.</p>`
      : whatsapp.state === 'error'
        ? `<p class="setting-note bad"><b>WhatsApp cannot connect.</b> ${escapeHtml(asText(whatsapp.lastError) || 'The platform refused the key.')} Generate a new API key in WhatsApp → Settings → Agents, and replace it here.</p>`
        : `<p class="setting-note">${escapeHtml(asText(whatsapp.detail) || 'WhatsApp is not connected.')}</p>`;

  const encryptionNote = encryption.available
    ? `<p class="setting-note">Keys are encrypted before they are stored, and are never sent back to this screen — only a short fingerprint is.</p>`
    : `<p class="setting-note bad">${escapeHtml(asText(encryption.hint) || 'Storing secrets is unavailable.')}</p>`;

  el.settingsBody.innerHTML = `${rows.join('')}<p class="setting-note">Changes apply immediately — no redeploy.</p>${secrets.join('')}${whatsappNote}${encryptionNote}`;

  for (const input of el.settingsBody.querySelectorAll('.setting-input')) {
    input.addEventListener('change', () => saveSetting(input));
  }
  // NOTE: the delegated click listener is bound once, outside render —
  // binding it here stacked a copy per render, so one Replace click fired
  // N times and stacked N secret-save listeners.

  if (dirtySetting) {
    const input = el.settingsBody.querySelector(`.setting-input[data-setting="${CSS.escape(dirtySetting.key)}"]`);
    if (input) {
      input.value = dirtySetting.value;
      input.focus();
      try { input.setSelectionRange(dirtySetting.start, dirtySetting.end); } catch { /* number inputs */ }
    }
  }
  if (secretDraft?.name) {
    const button = el.settingsBody.querySelector(`button[data-act="set"][data-name="${CSS.escape(secretDraft.name)}"]`);
    if (button) {
      askSecret(button, secretDraft.name);
      const input = el.settingsBody.querySelector('.secret-input');
      if (input) {
        input.value = secretDraft.value;
        if (!secretDraft.focused) input.blur();
      }
    }
  }
}

async function saveSetting(input) {
  if (input.disabled) return;
  const key = input.dataset.setting;
  const raw = input.value;
  const lastSaved = input.dataset.saved ?? input.defaultValue;
  // Clearing a number field is not "save 0".
  if (input.type === 'number' && raw.trim() === '') {
    toast('Enter a number, or leave the current value.');
    input.value = lastSaved;
    return;
  }
  const value = input.type === 'number' ? Number(raw) : raw;
  if (input.type === 'number' && !Number.isFinite(value)) {
    toast('That value wasn’t accepted.');
    input.value = lastSaved;
    return;
  }
  input.disabled = true;
  input.setAttribute('aria-busy', 'true');
  const gen = sessionGen;
  try {
    const data = await api(`/api/settings/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ value }),
    });
    if (gen !== sessionGen) return;
    const applied = data?.value;
    input.dataset.saved = asText(applied ?? value);
    toast(`${key === 'dailyRunBudget' ? 'Budget' : 'Setting'} saved${applied == null ? '' : `: ${applied}`}`);
    // The budget shown at the top of the drawer must agree with the new limit.
    if (key === 'dailyRunBudget') await loadBudget();
    await loadSettings();
  } catch (err) {
    if (gen !== sessionGen) return;
    toast(err.message || 'That value wasn’t accepted.');
    input.value = lastSaved; // last saved, not the value at first render
  } finally {
    input.disabled = false;
    input.removeAttribute('aria-busy');
    // Saving re-renders the panel, which would drop focus to <body>.
    const activeNow = /** @type {any} */ (document.activeElement);
    const focusElsewhere = activeNow && activeNow !== document.body
      && !(activeNow.classList?.contains('setting-input') && activeNow.dataset.setting === key);
    if (gen === sessionGen && !focusElsewhere) {
      el.settingsBody.querySelector(`.setting-input[data-setting="${CSS.escape(key)}"]`)?.focus();
    }
  }
}

function onSettingsClick(event) {
  const button = event.target.closest('button[data-act]');
  if (!button || button.disabled) return;
  const name = button.dataset.name;
  if (button.dataset.act === 'remove') void removeSecret(name, button);
  if (button.dataset.act === 'set') askSecret(button, name);
  // Save/Cancel live in the same delegated handler, reading the live input —
  // askSecret itself binds nothing to the persistent actions container, so
  // Replace/Cancel cycles cannot stack listeners that replay stale keys.
  if (button.dataset.act === 'save' || button.dataset.act === 'cancel') {
    const actions = button.closest('.secret-actions');
    const input = actions?.querySelector('.secret-input');
    if (button.dataset.act === 'save') void saveSecret(name, input?.value ?? '', actions);
    else {
      suppressSecretRestore = true;
      void loadSettings().then(() => focusSecretButton(name));
    }
  }
}

// Bound exactly once for the life of the page.
el.settingsBody.addEventListener('click', onSettingsClick);

/** The value is entered, sent, and forgotten by this screen — it is never shown again. */
function askSecret(button, name) {
  const row = button.closest('.secret');
  const actions = row?.querySelector('.secret-actions');
  if (!actions) return;
  actions.innerHTML = `
    <input class="secret-input" type="password" autocomplete="new-password" spellcheck="false"
      aria-label="New value for ${escapeHtml(asText(name))}" placeholder="Paste the key" data-name="${escapeHtml(asText(name))}" />
    <button type="button" class="btn primary" data-act="save" data-name="${escapeHtml(asText(name))}">Save</button>
    <button type="button" class="btn" data-act="cancel" data-name="${escapeHtml(asText(name))}">Cancel</button>`;
  const input = actions.querySelector('.secret-input');
  input.focus();
  // The input is recreated per edit, so its own listener dies with it.
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') void saveSecret(name, input.value, actions);
    if (event.key === 'Escape') {
      event.stopPropagation(); // cancel the edit, do not close the drawer
      suppressSecretRestore = true;
      void loadSettings().then(() => focusSecretButton(name));
    }
  });
}

function focusSecretButton(name) {
  el.settingsBody.querySelector(`button[data-act="set"][data-name="${CSS.escape(name)}"]`)?.focus();
}

async function saveSecret(name, value, actions = null) {
  if (!value || !value.trim()) {
    toast('Paste a key first.');
    return;
  }
  if (actions?.dataset.busy) return;
  const controls = actions ? [...actions.querySelectorAll('button, input')] : [];
  if (actions) {
    actions.dataset.busy = '1';
    for (const control of controls) control.disabled = true;
  }
  const gen = sessionGen;
  try {
    const data = await api(`/api/settings/secrets/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify({ value }),
    });
    if (gen !== sessionGen) return;
    const secret = data?.secret && typeof data.secret === 'object' ? data.secret : {};
    const whatsapp = data?.whatsapp;
    // The response is metadata; the value is deliberately not echoed anywhere.
    toast(`${asText(secret.label) || 'Key'} saved${secret.fingerprint ? ` (${secret.fingerprint})` : ''}.`);
    // Saving the WhatsApp key connects (or fails to) immediately — say which,
    // rather than leaving the answer to be discovered by texting it.
    if (name === 'whatsapp_token' && whatsapp) {
      toast(
        whatsapp.state === 'running'
          ? 'WhatsApp connected.'
          : whatsapp.state === 'error'
            ? `WhatsApp refused that key: ${whatsapp.lastError || 'check it and try again'}`
            : asText(whatsapp.detail) || 'WhatsApp is not connected.',
        6_000,
      );
    }
    suppressSecretRestore = true; // the saved value must not be restored
    await loadSettings();
    focusSecretButton(name);
  } catch (err) {
    if (gen !== sessionGen) return;
    toast(err.message || 'Couldn’t store that key. Please try again.');
    if (actions) {
      delete actions.dataset.busy;
      for (const control of controls) control.disabled = false;
      actions.querySelector('.secret-input')?.focus();
    }
  }
}

async function removeSecret(name, button = null) {
  if (button?.disabled) return;
  if (!window.confirm('Remove this saved key? The environment value, if any, applies again.')) return;
  if (button) button.disabled = true;
  const gen = sessionGen;
  try {
    await api(`/api/settings/secrets/${encodeURIComponent(name)}`, { method: 'DELETE' });
    if (gen !== sessionGen) return;
    toast('Removed. The environment value, if any, applies again.');
    suppressSecretRestore = true;
    await loadSettings();
    focusSecretButton(name);
  } catch (err) {
    if (gen !== sessionGen) return;
    toast(err.message || 'Couldn’t remove that key. Please try again.');
    if (button) button.disabled = false;
  }
}

/* --------------------------------------------------------------- drawer -- */

let drawerReturnFocus = null;
let scrimTimer;

function openDrawer() {
  if (el.app.hidden) return; // the drawer must never overlay the login screen
  clearTimeout(scrimTimer); // a pending close must not hide the scrim under us
  drawerReturnFocus = document.activeElement;
  el.drawer.classList.add('open');
  el.drawer.removeAttribute('inert');
  el.drawer.inert = false;
  el.drawer.setAttribute('aria-hidden', 'false');
  el.menu.setAttribute('aria-expanded', 'true');
  el.scrim.hidden = false;
  requestAnimationFrame(() => el.scrim.classList.add('show'));
  el.closeDrawerBtn.focus();
}

function closeDrawer() {
  const wasOpen = el.drawer.classList.contains('open');
  el.drawer.classList.remove('open');
  // inert, not just off-screen: a translated drawer is still tabbable, and
  // focusable content inside aria-hidden is unreachable-yet-focusable.
  el.drawer.setAttribute('inert', '');
  el.drawer.inert = true;
  el.drawer.setAttribute('aria-hidden', 'true');
  el.menu.setAttribute('aria-expanded', 'false');
  el.scrim.classList.remove('show');
  clearTimeout(scrimTimer);
  scrimTimer = setTimeout(() => {
    if (!el.drawer.classList.contains('open')) el.scrim.hidden = true;
  }, 240);
  if (wasOpen && drawerReturnFocus?.isConnected && !el.app.hidden) {
    drawerReturnFocus.focus();
  }
  drawerReturnFocus = null;
}

/* Modal drawer keyboard contract: Escape closes, Tab cycles inside. */
document.addEventListener('keydown', (event) => {
  if (!el.drawer.classList.contains('open')) return;
  if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); return; }
  if (event.key !== 'Tab') return;
  const focusable = [...el.drawer.querySelectorAll(
    'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
  )].filter((node) => !node.closest('[hidden]'));
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault(); last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault(); first.focus();
  }
});

$('btn-menu').addEventListener('click', openDrawer);

/* Collapsible panels. The bodies are populated separately, so opening one is
   only ever a matter of flipping two attributes. */
function bindPanel(toggle, body) {
  toggle.addEventListener('click', () => {
    const open = toggle.getAttribute('aria-expanded') === 'true';
    toggle.setAttribute('aria-expanded', String(!open));
    body.hidden = open;
  });
}

bindPanel(el.memoryToggle, el.memoryBody);
bindPanel(el.settingsToggle, el.settingsBody);
$('btn-close-drawer').addEventListener('click', closeDrawer);
el.scrim.addEventListener('click', closeDrawer);

function newTask() {
  viewGen += 1;
  closeDrawer();
  detachRun();
  state.conversationId = null;
  note('');
  setRunning(false);
  renderThread([]);
  showHero(true);
  el.topbarTitle.textContent = APP_TITLE;
  el.prompt.focus();
  renderConversations();
}

$('btn-new').addEventListener('click', newTask);
$('btn-new-2').addEventListener('click', newTask);

$('btn-signout').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (button.disabled) return;
  button.disabled = true;
  let serverOk = true;
  try {
    await api('/api/auth/logout', { method: 'POST', skipAuthRedirect: true });
  } catch (err) {
    serverOk = err?.status === 401; // already signed out server-side is fine
  } finally {
    button.disabled = false;
  }
  showLogin();
  // Local state is wiped either way, but if the server never heard the
  // logout the cookie may still be valid on reload — say so, don't pretend.
  if (!serverOk) {
    el.loginHint.classList.add('bad');
    el.loginHint.textContent = 'Signed out on this screen, but the server didn’t confirm. Reload to check you are really signed out.';
  }
});

/* ---------------------------------------------------------------- scroll -- */

let pinned = true;
el.stream.addEventListener('scroll', () => {
  const distance = el.stream.scrollHeight - el.stream.scrollTop - el.stream.clientHeight;
  pinned = distance < 90;
}, { passive: true });

let scrollQueued = false;
function scrollToEnd(force = false) {
  if (!force && !pinned) return;
  if (force) pinned = true;
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    // Instant, not the CSS smooth behaviour: an animated scroll lags the
    // stream, the distance-from-bottom crosses the pin threshold, and
    // auto-follow silently switches itself off mid-answer.
    try {
      el.stream.scrollTo({ top: el.stream.scrollHeight, behavior: 'instant' });
    } catch {
      el.stream.scrollTop = el.stream.scrollHeight;
    }
  });
}

/* -------------------------------------------------------------- markdown -- */

function escapeHtml(text) {
  return asText(text)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function inline(text) {
  // Code spans are lifted out first so emphasis/link transforms cannot
  // mangle their contents (or an href), then put back verbatim.
  const codeSpans = [];
  let out = text.replace(/`([^`]+)`/g, (_, code) => {
    codeSpans.push(code);
    return '\u0000' + (codeSpans.length - 1) + '\u0000';
  });
  out = out
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    // One level of balanced parens in the URL (Wikipedia-style links).
    .replace(/\[([^\]]+)\]\((https?:(?:[^()\s]|\([^()\s]*\))+)\)/g,
      '<a class="md-link" href="$2" target="_blank" rel="noopener noreferrer" title="Opens in a new tab">$1</a>');
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => '<code>' + codeSpans[Number(i)] + '</code>');
}

/**
 * A deliberately small markdown subset: headings, lists, fences, inline code
 * and emphasis. It escapes first, so model output can never inject markup into
 * the page — the cost of a full markdown library is not worth its attack
 * surface here.
 */
function markdown(source) {
  const text = escapeHtml(source || '').replace(/\r\n/g, '\n');
  const parts = text.split(/```/);
  let html = '';

  parts.forEach((part, index) => {
    if (index % 2 === 1) {
      const body = part.replace(/^[a-zA-Z0-9+-]*\n/, '').replace(/\n$/, '');
      html += `<pre class="code-block"><code>${body}</code></pre>`;
      return;
    }

    // Line-based blocks: a heading followed by a paragraph, or a list
    // followed by prose, must not collapse into one giant heading/paragraph.
    const lines = part.split('\n');
    let i = 0;
    const isBlank = (l) => !l.trim();
    while (i < lines.length) {
      const line = lines[i];
      if (isBlank(line)) { i += 1; continue; }
      const trimmed = line.trim();

      const heading = trimmed.match(/^(#{1,3})\s+(.*)$/);
      if (heading) {
        const level = heading[1].length;
        html += `<h${level}>${inline(heading[2])}</h${level}>`;
        i += 1;
        continue;
      }
      if (/^(-{3,}|\*{3,})$/.test(trimmed)) { html += '<hr class="md-rule" />'; i += 1; continue; }

      if (trimmed.startsWith('&gt;')) {
        const quote = [];
        while (i < lines.length && lines[i].trim().startsWith('&gt;')) {
          quote.push(lines[i].trim().replace(/^&gt;\s?/, ''));
          i += 1;
        }
        html += `<blockquote class="md-quote">${inline(quote.join('\n')).replace(/\n/g, '<br />')}</blockquote>`;
        continue;
      }

      // Pipe table: header row, --- separator row, body rows.
      if (trimmed.includes('|') && i + 1 < lines.length
          && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes('-')) {
        const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
        const head = cells(trimmed);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].includes('|') && !isBlank(lines[i])) {
          bodyRows.push(cells(lines[i]));
          i += 1;
        }
        html += '<table class="md-table"><thead><tr>'
          + head.map((c) => `<th>${inline(c)}</th>`).join('')
          + '</tr></thead><tbody>'
          + bodyRows.map((row) => `<tr>${head.map((_, c) => `<td>${inline(row[c] ?? '')}</td>`).join('')}</tr>`).join('')
          + '</tbody></table>';
        continue;
      }

      if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
        const ordered = /^\s*\d+[.)]\s+/.test(line);
        const itemRe = ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*+]\s+/;
        const items = [];
        while (i < lines.length && itemRe.test(lines[i])) {
          items.push(lines[i].replace(itemRe, ''));
          i += 1;
        }
        const tag = ordered ? 'ol' : 'ul';
        html += `<${tag}>${items.map((item) => `<li>${inline(item)}</li>`).join('')}</${tag}>`;
        continue;
      }

      const para = [];
      while (i < lines.length && !isBlank(lines[i])
          && !/^(#{1,3})\s+/.test(lines[i].trim())
          && !/^\s*[-*+]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i])
          && !lines[i].trim().startsWith('&gt;')) {
        para.push(lines[i].trim());
        i += 1;
      }
      if (para.length) html += `<p>${inline(para.join('\n')).replace(/\n/g, '<br />')}</p>`;
    }
  });

  return html;
}

function relativeTime(iso) {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  if (then - Date.now() > 60_000) {
    return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/* ------------------------------------------------------------------ pwa -- */

/* Installable, and usable with no network. The worker itself is network-first,
   so this never serves a stale app while you are online — it only fills in when
   the phone has nothing. Registration is best-effort: in an iframe, or on an
   origin that refuses workers, the app carries on regardless. */
function registerWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost') return;
  const register = () => navigator.serviceWorker.register('/sw.js').catch(() => { /* not fatal */ });
  // 'load' may already have fired by the time this module runs.
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register);
}

/* ------------------------------------------------------------------ go --- */

(async function start() {
  registerWorker();
  try {
    await api('/api/auth/session', { skipAuthRedirect: true });
    await enter();
  } catch (err) {
    showLogin();
    // Offline/500 at boot is not "wrong key": say which it is.
    if (err?.status !== 401) {
      el.loginHint.classList.add('bad');
      el.loginHint.textContent = 'Can’t reach the server. Check your connection and reload.';
    }
  }
})();

window.addEventListener('pagehide', closeStream);

/* bfcache restore / phone waking up: pagehide closed the stream, so a run
   that was live must reattach to the same card instead of sitting on
   "Working…" with Send disabled forever. */
function reattachIfNeeded() {
  if (el.app.hidden || !state.running || state.source || !state.card || state.card.finished) return;
  attach(state.card.runId, state.lastEventId, { card: state.card });
}
window.addEventListener('pageshow', (event) => { if (event.persisted) reattachIfNeeded(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') reattachIfNeeded();
});
