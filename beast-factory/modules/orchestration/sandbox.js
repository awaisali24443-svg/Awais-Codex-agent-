// Split mechanically from better.js (modularization M6, zero behavior change).
// JS execution gate: inline scripts in a node:vm sandbox with DOM stub.

import vm from "node:vm";
import { cap } from "./shared.js";

// ---- JS execution gate (comparison gap: Devin/Replit run the app) ----
// Runs inline scripts in a node:vm sandbox with a permissive DOM stub,
// fires DOMContentLoaded/load, then click handlers. Catches runtime
// errors syntax checks miss (null element, undefined fn, bad state).
// Honest label: JS execution, NOT a real browser — no layout, no CSS
// cascade, no network. Stub is permissive so missing browser APIs do
// not false-block; a throw means the page's own code broke.
export function executionGate(artifacts = []) {
  const findings = []; let ran = 0, clicks = 0;
  for (const a of artifacts) {
    if (!a || typeof a !== "object") continue;
    const name = a.name || "artifact", body = String(a.content || "");
    if (!/\.html?$/i.test(name) && !/<html[\s>]/i.test(body.slice(0, 2000))) continue;
    const scripts = [...body.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
      .map((m) => m[1]).filter((x) => x.trim());
    if (!scripts.length) continue;
    const listeners = [];
    const elCache = new Map();
    const makeEl = (key = "") => {
      if (elCache.has(key)) return elCache.get(key);
      const el = {
        style: {}, dataset: {}, children: [], childNodes: [], textContent: "", innerHTML: "",
        value: "", checked: false, disabled: false, className: "", id: "", tagName: "DIV",
        classList: { add() {}, remove() {}, toggle() { return false; }, contains() { return false; } },
        addEventListener(type, fn) { listeners.push({ type, fn }); },
        removeEventListener() {}, setAttribute() {}, getAttribute() { return null; },
        // Phase 0 (live dental task): dialog.showModal / input.removeAttribute
        // returned an element proxy, so calling them threw "is not a function"
        // and QA blocked a page that works in a real browser. Explicit
        // browser APIs pages commonly call; unknown props stay permissive.
        removeAttribute() {}, hasAttribute() { return false; }, toggleAttribute() { return false; },
        showModal() { this.open = true; }, show() { this.open = true; }, close() { this.open = false; },
        insertBefore(c) { return c; }, replaceChild(c) { return c; }, cloneNode() { return makeEl(`${key}-clone`); },
        contains() { return false; }, matches() { return false; }, dispatchEvent() { return true; },
        requestSubmit() {}, checkValidity() { return true; }, reportValidity() { return true; },
        setCustomValidity() {}, select() {}, setSelectionRange() {}, setRangeText() {},
        animate() { return { finished: Promise.resolve(), cancel() {}, finish() {} }; },
        getContext() { return makeEl(`${key}-ctx`); }, play() { return Promise.resolve(); },
        pause() {}, load() {}, canPlayType() { return ""; }, toDataURL() { return ""; },
        getBoundingClientRect2() {}, offsetParent: null, offsetWidth: 100, offsetHeight: 40,
        clientWidth: 100, clientHeight: 40, scrollWidth: 100, scrollHeight: 40,
        appendChild(c) { return c; }, append() {}, prepend() {}, remove() {}, click() {},
        querySelector(sel) { return makeEl(`${key} ${sel}`); },
        querySelectorAll(sel) { return [makeEl(`${key} ${sel}[0]`)]; }, closest() { return null; },
        getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 40, bottom: 40, right: 100 }; },
        focus() {}, blur() {}, submit() {}, reset() {}, scrollIntoView() {},
      };
      const proxy = new Proxy(el, {
        get(t, prop) { if (prop in t) return t[prop]; if (prop === Symbol.toPrimitive) return () => "";
          if (typeof prop === "symbol") return undefined;
          // Unknown member: callable + chainable stub, never "is not a function".
          const fn = function () { return makeEl(`${key}.${String(prop)}()`); };
          return new Proxy(fn, { get: (ft, fp) => fp === Symbol.toPrimitive ? () => "" : makeEl(`${key}.${String(prop)}.${String(fp)}`),
            set: () => true }); },
        set(t, prop, v) { t[prop] = v; return true; },
      });
      elCache.set(key, proxy); return proxy;
    };
    const documentStub = {
      ...makeEl("document"), body: makeEl("body"), head: makeEl("head"),
      documentElement: makeEl("html"), title: "", readyState: "complete",
      querySelector: (sel) => makeEl(sel), querySelectorAll: (sel) => [makeEl(`${sel}[0]`)],
      getElementById: (id) => makeEl(`#${id}`), getElementsByClassName: (c) => [makeEl(`.${c}[0]`)],
      createElement: (tag) => makeEl(`<${tag}>${Math.random()}`),
      addEventListener: (type, fn) => listeners.push({ type, fn }),
    };
    const storeMap = new Map();
    const storage = { getItem: (k) => storeMap.has(k) ? storeMap.get(k) : null,
      setItem(k, v) { storeMap.set(k, String(v)); }, removeItem(k) { storeMap.delete(k); },
      clear() { storeMap.clear(); } };
    const sandbox = {
      console: { log() {}, warn() {}, error() {}, info() {} },
      document: documentStub, navigator: { userAgent: "WAIS-execution-gate", language: "en" },
      location: { href: "https://preview.local/", origin: "https://preview.local", pathname: "/", search: "", hash: "" },
      localStorage: storage, sessionStorage: storage,
      setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
      requestAnimationFrame: () => 0, cancelAnimationFrame() {},
      fetch: () => Promise.resolve({ ok: true, json: async () => ({}), text: async () => "" }),
      alert() {}, confirm: () => true, prompt: () => null,
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
      ResizeObserver: class { observe() {} disconnect() {} },
      MutationObserver: class { observe() {} disconnect() {} },
      URL, URLSearchParams, JSON, Math, Date, Promise, Intl,
      innerWidth: 390, innerHeight: 844, devicePixelRatio: 2,
      addEventListener: (type, fn) => listeners.push({ type, fn }),
      removeEventListener() {}, scrollTo() {}, getComputedStyle: () => ({}),
    };
    sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
    try {
      const ctx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
      for (const src of scripts) {
        ran++;
        new vm.Script(src.replace(/^\s*(import|export)\s.*$/gm, ""), { filename: name })
          .runInContext(ctx, { timeout: 250 });
      }
      const evt = { preventDefault() {}, stopPropagation() {}, target: makeEl("evt-target"), currentTarget: makeEl("evt-current") };
      for (const l of listeners.filter((x) => ["DOMContentLoaded", "load"].includes(x.type))) l.fn(evt);
      for (const l of listeners.filter((x) => x.type === "click").slice(0, 20)) { clicks++; l.fn(evt); }
    } catch (e) {
      findings.push({ severity: "blocker", check: "js-execution",
        detail: `${name}: page script throws at runtime — ${cap(e?.message || e, 180)}` });
    }
  }
  return { ok: !findings.some((f) => f.severity === "blocker"), browserRun: false,
    jsExecuted: true, scriptsRan: ran, clicksSimulated: clicks,
    note: "inline JS executed in VM DOM stub + click simulation; not a real browser (no layout/network)",
    findings };
}
