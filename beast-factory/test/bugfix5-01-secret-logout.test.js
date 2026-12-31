// BUGFIX 5-01 (bugs-4 H1/H2): secret keys must not leak via a native
// GET form when JS is slow/blocked, and logout/session-expiry must
// clear local data + modals and stop in-flight loads resurrecting the
// authenticated app.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const read = (name) => readFileSync(new URL(`../public/app-js/${name}`, import.meta.url), "utf8");
const apiJs = read("api.js"), loadJs = read("load.js"), composerJs = read("composer.js");
const settingsJs = read("settings.js"), chromeJs = read("chrome.js"), previewJs = read("preview.js");

test("H1: every form is POST; secret inputs are unnamed, autocomplete off, submit disabled until JS", () => {
  const forms = html.match(/<form\b[^>]*>/g) || [];
  assert.ok(forms.length >= 5, "forms present");
  for (const f of forms) assert.match(f, /method="post"/, `no native GET form: ${f}`);
  // No named input/textarea at all: a native submit can put nothing in the URL.
  assert.doesNotMatch(html, /<(input|textarea)\b[^>]*\bname=/, "no named fields to leak via native submit");
  for (const id of ["accessKey", "globalKeyInput", "whatsappKeyInput"]) {
    const tag = html.match(new RegExp(`<input id="${id}"[^>]*>`))?.[0] || "";
    assert.ok(tag, `${id} present`);
    assert.match(tag, /type="password"/, `${id} password`);
    assert.match(tag, /autocomplete="off"/, `${id} autocomplete off`);
    assert.doesNotMatch(tag, /\bname=/, `${id} unnamed`);
  }
  for (const id of ["loginBtn", "globalKeySaveBtn", "whatsappKeySaveBtn"])
    assert.match(html, new RegExp(`id="${id}"[^>]*disabled`), `${id} disabled until JS wires it`);
  // JS enables each submit only when its handler is bound, and reads
  // secret values by id (never FormData, which needed the leaky name).
  assert.match(apiJs, /loginBtn\.disabled = false/);
  assert.match(settingsJs, /globalKeySaveBtn\.disabled = false/);
  assert.match(settingsJs, /whatsappKeySaveBtn\.disabled = false/);
  assert.doesNotMatch(settingsJs, /FormData/, "settings reads keys by id");
  assert.match(settingsJs, /\$\("#globalKeyInput"\)/);
  assert.match(settingsJs, /\$\("#whatsappKeyInput"\)/);
});

test("H2: auth guard bumps generation, latches logged-out, clears local data, keeps theme", async () => {
  const store = new Map([
    ["beastAccessKey", "x"], ["beastDraft", "draft"], ["beastDraft:main-office", "d2"],
    ["waisSubmissions", "[]"], ["waisIntakeChecked", "[]"], ["waisTheme", "dark"],
  ]);
  globalThis.localStorage = {
    get length() { return store.size; },
    key: (i) => [...store.keys()][i] ?? null,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  globalThis.sessionStorage = globalThis.localStorage;
  try {
    const st = await import("../public/app-js/state.js");
    assert.equal(st.isLoggedOut(), false, "boot may load state");
    const genBefore = st.currentAuthGeneration();
    assert.equal(st.isCurrentAuthGeneration(genBefore), true);
    st.beginLogout();
    assert.equal(st.isLoggedOut(), true, "logout latches");
    assert.equal(st.isCurrentAuthGeneration(genBefore), false, "pre-logout load generation is stale");
    for (const k of ["beastAccessKey", "beastDraft", "beastDraft:main-office", "waisSubmissions", "waisIntakeChecked"])
      assert.equal(store.has(k), false, `${k} cleared`);
    assert.equal(store.get("waisTheme"), "dark", "non-sensitive theme kept");
    st.markLoggedIn();
    assert.equal(st.isLoggedOut(), false, "successful login clears the latch");
    assert.equal(st.isCurrentAuthGeneration(st.currentAuthGeneration()), true);
  } finally {
    delete globalThis.localStorage;
    delete globalThis.sessionStorage;
  }
});

test("H2: load drops stale/latched replies and 401 expiry tears down", () => {
  assert.match(loadJs, /if \(isLoggedOut\(\)\) return;/, "latched load is a no-op");
  assert.match(loadJs, /const gen = currentAuthGeneration\(\)/);
  assert.match(loadJs, /if \(seq !== loadSeq \|\| !isCurrentAuthGeneration\(gen\)\) return;/,
    "in-flight load completing after logout is dropped before applying state");
  assert.match(loadJs, /if \(!isCurrentAuthGeneration\(gen\)\) return;/, "stale failure dropped silently");
  assert.match(loadJs, /e\?\.status === 401\) showLogin\(/, "session expiry funnels into teardown");
  // The generation check must precede applying fresh state / showing the app.
  assert.ok(loadJs.indexOf("isCurrentAuthGeneration(gen)) return; // newer load won")
    < loadJs.indexOf("setState(fresh)"), "guard runs before setState");
});

test("H2: showLogin tears down UI; logout tears down before the server POST", () => {
  assert.match(apiJs, /function showLogin\(msg\) \{\s*beginLogout\(\);/);
  assert.match(apiJs, /clearAuthenticatedUi\(\);/);
  assert.match(apiJs, /dispatchEvent\(new CustomEvent\("wais:logout"\)\)/);
  for (const id of ["board", "projects", "agentKeys", "palette", "previewModal", "repoPanel",
    "accessKey", "globalKeyInput", "whatsappKeyInput", "missionObjective"])
    assert.ok(apiJs.includes(`"${id}"`), `teardown clears ${id}`);
  const logout = apiJs.slice(apiJs.indexOf("logoutBtn.onclick"));
  assert.ok(logout.indexOf('showLogin("Logout ho gaya.")') < logout.indexOf("/api/auth/logout"),
    "local teardown first, server POST second");
  assert.match(logout, /server did not confirm/, "logout POST failure is surfaced, not swallowed");
  assert.match(apiJs, /markLoggedIn\(\); \/\/ only a successful login clears the logout latch/);
});

test("H2: in-memory copies clear on logout and cannot re-persist after it", () => {
  assert.match(composerJs, /addEventListener\("wais:logout"/);
  assert.match(composerJs, /localSubmissions = \[\];/);
  assert.match(composerJs, /submitQueue\.shift\(\)\.settle\(\)/, "queued sends dropped");
  assert.match(composerJs, /if \(isLoggedOut\(\)\) return; \/\/ never re-persist submissions/);
  assert.match(composerJs, /if \(isLoggedOut\(\)\) return; \/\/ an in-flight submit/);
  assert.match(chromeJs, /addEventListener\("wais:logout"/);
  assert.match(chromeJs, /lastRenderSig = "";/, "cleared board re-renders after next login");
  assert.match(chromeJs, /if \(!state\) return; \/\/ no command palette over the login screen/);
  assert.match(previewJs, /addEventListener\("wais:logout", \(\) => closePreview\(\)\)/,
    "preview fetch cannot reopen modal after logout");
});
