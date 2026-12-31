// BUGFIX 5-05: (a) nav boot deleted the saved composer draft before
// restore (setActiveTab("work") -> saveDraft() on empty textarea ->
// localStorage.removeItem("beastDraft") -> restoreDraft() reads nothing);
// (b) safeUrl was https-only, so relative version previewPath
// ("/preview/<id>") rendered as href="#". Extracts and runs the real
// shipped functions.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (name) =>
  fs.readFileSync(new URL(`../public/app-js/${name}`, import.meta.url), "utf8");
const stateJs = read("state.js");
const navJs = read("nav.js");
const composerJs = read("composer.js");

function extract(src, marker) {
  const start = src.indexOf(marker);
  assert.ok(start >= 0, `${marker} exists`);
  let depth = 0;
  for (let j = src.indexOf("{", start); j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}" && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`unbalanced ${marker}`);
}

const safeUrl = new Function(
  `${extract(stateJs, "function esc(")}\n${extract(stateJs, "const safeUrl =")}; return safeUrl;`,
)();

test("safeUrl allows same-origin relative previewPath", () => {
  assert.equal(safeUrl("/preview/abc123"), "/preview/abc123");
  assert.equal(safeUrl("/preview/abc123?v=2#top"), "/preview/abc123?v=2#top");
  assert.equal(safeUrl("/"), "/");
});

test("safeUrl allows https and loopback http only", () => {
  assert.equal(safeUrl("https://github.com/o/r"), "https://github.com/o/r");
  assert.equal(safeUrl("HTTPS://example.com/x"), "HTTPS://example.com/x");
  assert.equal(safeUrl("http://localhost:3000/preview/a"), "http://localhost:3000/preview/a");
  assert.equal(safeUrl("http://127.0.0.1:8080/"), "http://127.0.0.1:8080/");
  assert.equal(safeUrl("http://[::1]:3000/"), "http://[::1]:3000/");
});

test("safeUrl blocks unsafe schemes and external/protocol-relative tricks", () => {
  for (const bad of [
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)",
    "java\tscript:alert(1)", "data:text/html,<script>1</script>",
    "vbscript:x", "file:///etc/passwd", "blob:https://example.com/id",
    "//evil.example/x", "/\\evil.example/x", "\\/evil.example/x",
    "http://evil.example/x", "http://localhost.evil.example/x",
    "http://localhost@evil.example/x", "https:\\\\evil.example",
    "preview/abc", "#frag", "", null, undefined, 0,
    "/preview/a b", "/preview/\"onmouseover=\"x",
  ]) {
    // Quote-bearing relative path is escaped, not passed through raw.
    if (bad === "/preview/\"onmouseover=\"x") {
      assert.equal(safeUrl(bad), "/preview/&quot;onmouseover=&quot;x");
    } else {
      assert.equal(safeUrl(bad), "#", JSON.stringify(bad));
    }
  }
});

test("draft survives boot: first setActiveTab('work') restores, never deletes", () => {
  const el = { value: "", maxLength: 4000 }; // fresh load: empty textarea
  const count = { textContent: "" };
  const store = new Map([["beastDraft", "half-written brief"]]);
  const localStorage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  const $ = (s) => (s === "#missionObjective" ? el : count);
  const document = { querySelectorAll: () => [] };
  const code = `
    const DRAFT_KEY = "beastDraft";
    let draftFactory = null, activeTab = "work", draftRestored = false;
    const current = "main-office", state = null;
    const isLoggedOut = () => false; // auth latch from bugfix5-01; logged in here
    ${extract(composerJs, "function updateDraftCount(")}
    ${extract(composerJs, "function saveDraft(")}
    ${extract(composerJs, "function restoreDraft(")}
    ${extract(navJs, "function setActiveTab(")}
    return { setActiveTab };`;
  const nav = new Function("$", "localStorage", "document", "applySectionContext", "render", code)(
    $, localStorage, document, () => {}, () => {},
  );

  nav.setActiveTab("work"); // boot call in nav.js
  assert.equal(el.value, "half-written brief", "saved draft restored on boot");
  assert.equal(store.get("beastDraft"), "half-written brief", "stored draft not deleted on boot");

  // Navigation still saves/restores after boot.
  el.value = "edited brief";
  nav.setActiveTab("projects");
  assert.equal(store.get("beastDraft"), "edited brief", "saved on switch away");
  nav.setActiveTab("work"); // textarea retains its value while hidden
  assert.equal(el.value, "edited brief", "still there on return");
  assert.equal(store.get("beastDraft"), "edited brief");

  // Intentional clear after restore still clears the stored draft.
  el.value = "";
  nav.setActiveTab("projects");
  assert.equal(store.has("beastDraft"), false, "cleared draft stays cleared");
  nav.setActiveTab("work");
  assert.equal(el.value, "");
});
