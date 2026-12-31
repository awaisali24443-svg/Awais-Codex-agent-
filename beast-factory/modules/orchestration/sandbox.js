// JS execution gate: inline scripts in an isolated, hardened VM DOM stub.
// Isolation model: see vm-isolation.js (child process + no host objects +
// timed handler trampolines + resource caps). This file keeps the gate's
// original semantics: run inline scripts, fire DOMContentLoaded/load, then
// click handlers; a throw means the page's own code broke. Honest label:
// JS execution, NOT a real browser — no layout, no CSS cascade, no network.
// Stub is permissive so missing browser APIs do not false-block.

// Self-contained DOM setup, serialized into the vm context by
// createArtifactContext. Must not reference host closures/imports.
function setupExecutionDom(api) {
  const listeners = api.listeners;
  const elCache = new api.Map();
  const makeEl = (key = "") => {
    if (elCache.has(key)) return elCache.get(key);
    const el = {
      style: {}, dataset: {}, children: [], childNodes: [], textContent: "", innerHTML: "",
      value: "", checked: false, disabled: false, className: "", id: "", tagName: "DIV",
      classList: { add() {}, remove() {}, toggle() { return false; }, contains() { return false; } },
      addEventListener(type, fn) { api.addListener(type, fn, proxy); },
      removeEventListener() {}, setAttribute() {}, getAttribute() { return null; },
      // Phase 0 (live dental task): dialog.showModal / input.removeAttribute
      // returned an element proxy, so calling them threw "is not a function"
      // and QA blocked a page that works in a real browser. Explicit
      // browser APIs pages commonly call; unknown props stay permissive.
      removeAttribute() {}, hasAttribute() { return false; }, toggleAttribute() { return false; },
      showModal() { this.open = true; }, show() { this.open = true; }, close() { this.open = false; },
      insertBefore(c) { return c; }, replaceChild(c) { return c; }, cloneNode() { return makeEl(key + "-clone"); },
      contains() { return false; }, matches() { return false; }, dispatchEvent() { return true; },
      requestSubmit() {}, checkValidity() { return true; }, reportValidity() { return true; },
      setCustomValidity() {}, select() {}, setSelectionRange() {}, setRangeText() {},
      animate() { return { finished: api.Promise.resolve(), cancel() {}, finish() {} }; },
      getContext() { return makeEl(key + "-ctx"); }, play() { return api.Promise.resolve(); },
      pause() {}, load() {}, canPlayType() { return ""; }, toDataURL() { return ""; },
      offsetParent: null, offsetWidth: 100, offsetHeight: 40,
      clientWidth: 100, clientHeight: 40, scrollWidth: 100, scrollHeight: 40,
      appendChild(c) { return c; }, append() {}, prepend() {}, remove() {}, click() {},
      querySelector(sel) { return makeEl(key + " " + sel); },
      querySelectorAll(sel) { return [makeEl(key + " " + sel + "[0]")]; }, closest() { return null; },
      getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 40, bottom: 40, right: 100 }; },
      focus() {}, blur() {}, submit() {}, reset() {}, scrollIntoView() {},
    };
    const proxy = new api.Proxy(el, {
      get(t, prop) {
        if (prop in t) return t[prop];
        if (prop === api.Symbol.toPrimitive) return () => "";
        if (typeof prop === "symbol") return undefined;
        // Unknown member: callable + chainable stub, never "is not a function".
        const fn = function () { return makeEl(key + "." + api.String(prop) + "()"); };
        return new api.Proxy(fn, {
          get: (ft, fp) => fp === api.Symbol.toPrimitive ? () => "" : makeEl(key + "." + api.String(prop) + "." + api.String(fp)),
          set: () => true,
        });
      },
      set(t, prop, v) { t[prop] = v; return true; },
    });
    elCache.set(key, proxy);
    return proxy;
  };
  const documentStub = {
    body: makeEl("body"), head: makeEl("head"), documentElement: makeEl("html"),
    title: "", readyState: "complete", style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() { return false; }, contains() { return false; } },
    querySelector: (sel) => makeEl(sel), querySelectorAll: (sel) => [makeEl(sel + "[0]")],
    getElementById: (id) => makeEl("#" + id), getElementsByClassName: (c) => [makeEl("." + c + "[0]")],
    getElementsByTagName: (t) => [makeEl("<" + t + ">[0]")],
    createElement: (tag) => makeEl("<" + tag + ">" + api.Math.random()),
    createTextNode: (t) => ({ textContent: api.String(t) }),
    addEventListener: (type, fn) => api.addListener(type, fn, documentStub),
    removeEventListener() {},
  };
  api.setGlobal("document", documentStub);

  const fire = (types, limit) => {
    let fired = 0;
    for (const l of listeners.filter((x) => types.includes(x.type))) {
      if (limit != null && fired >= limit) break;
      fired++;
      const target = l.target || makeEl("evt-target");
      const evt = api.makeEvent(l.type, target, target);
      try {
        l.fn.call(l.target || globalThis, evt);
      } catch (e) {
        return { fired, error: api.describeError(e) };
      }
    }
    return { fired, error: null };
  };
  return {
    fireLifecycle: () => api.stringify(fire(["DOMContentLoaded", "load"], null)),
    fireClicks: (limit) => api.stringify(fire(["click"], limit)),
  };
}

import {
  GATE_LIMITS, cap, isHtmlArtifact, inlineScripts,
  createArtifactContext, runIsolatedGate, GateBudgetError,
} from "./vm-isolation.js";

const NOTE = "inline JS executed in isolated process (hardened VM DOM stub, no host objects) + click simulation; not a real browser (no layout/network)";

function localExecutionGate(artifacts = []) {
  const findings = []; let ran = 0, clicks = 0;
  const deadlineMs = Date.now() + GATE_LIMITS.totalBudgetMs;
  for (const a of artifacts) {
    if (!isHtmlArtifact(a)) continue;
    const name = a.name || "artifact", body = String(a.content || "");
    const scripts = inlineScripts(body);
    if (!scripts.length) continue;
    if (scripts.length > GATE_LIMITS.maxScripts) {
      findings.push({ severity: "blocker", check: "js-execution",
        detail: `${name}: ${scripts.length} inline scripts exceeds isolated-gate limit ${GATE_LIMITS.maxScripts}` });
      continue;
    }
    const oversize = scripts.find((s) => s.length > GATE_LIMITS.maxScriptChars);
    if (oversize) {
      findings.push({ severity: "blocker", check: "js-execution",
        detail: `${name}: inline script ${oversize.length} chars exceeds isolated-gate limit ${GATE_LIMITS.maxScriptChars}` });
      continue;
    }
    try {
      const gate = createArtifactContext({
        config: { userAgent: "WAIS-execution-gate", timerMode: "noop" },
        gateSetup: setupExecutionDom, deadlineMs,
      });
      for (const src of scripts) { ran++; gate.runScript(src, name); }
      const lifecycle = gate.callBridge("fireLifecycle");
      if (lifecycle.error) throw new Error(lifecycle.error);
      let clickResult;
      try {
        clickResult = gate.callBridge("fireClicks", [20]);
      } catch (e) {
        clicks += 1; // a click handler was being simulated when it timed out
        throw e;
      }
      clicks += clickResult.fired || 0;
      if (clickResult.error) throw new Error(clickResult.error);
    } catch (e) {
      findings.push({ severity: "blocker", check: "js-execution",
        detail: `${name}: page script throws at runtime — ${cap(e?.message || e, 180)}` });
      if (e instanceof GateBudgetError) break;
    }
  }
  return { ok: !findings.some((f) => f.severity === "blocker"), browserRun: false,
    jsExecuted: true, scriptsRan: ran, clicksSimulated: clicks, note: NOTE, findings };
}

export function executionGate(artifacts = []) {
  const withScripts = (artifacts || []).filter(
    (a) => isHtmlArtifact(a) && inlineScripts(a.content).length);
  if (!withScripts.length)
    return { ...localExecutionGate(artifacts), isolation: "in-process" };
  const totalScripts = withScripts.reduce((n, a) => n + inlineScripts(a.content).length, 0);
  return runIsolatedGate("execution",
    { artifacts: withScripts.map((a) => ({ name: a.name, content: a.content })), objective: "" },
    () => localExecutionGate(artifacts),
    (reason) => ({ ok: false, browserRun: false, jsExecuted: true,
      scriptsRan: totalScripts, clicksSimulated: 0, note: NOTE,
      findings: [{ severity: "blocker", check: "js-execution",
        detail: `page script exceeded isolated execution limits — ${reason}` }] }));
}
