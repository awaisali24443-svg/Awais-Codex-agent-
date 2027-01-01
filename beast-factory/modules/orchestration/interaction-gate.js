// Interaction QA gate (Phase0 all-5: artifacts rendered, controls dead:
// +Add total stayed Rs0, Book modal never opened, calculator options empty/
// total Rs0, search did not filter). Click/type/submit simulation against a
// real element tree (inline handlers, addEventListener + delegation, dialog,
// forms, search, calculator inputs). Targeted rules only — navigation/theme
// buttons are not false-blocked. Not a real browser: no layout/network.
// Isolation model: see vm-isolation.js. The element tree lives inside the
// vm context; host drives it through timed bridge calls (dispatch/setProps)
// and JSON element descriptors — host never calls artifact handlers or
// reads artifact objects directly.

// Self-contained DOM setup, serialized into the vm context. Markup arrives
// via api.config.body and is parsed inside the context.
function setupInteractionDom(api) {
  const body = api.config.body || "";
  const VOID = new api.Set(["IMG", "INPUT", "BR", "HR", "META", "LINK", "SOURCE",
    "AREA", "BASE", "COL", "EMBED", "TRACK", "WBR"]);
  const maxElements = api.config.maxElements || 20000;
  let els = [], docListeners = [], winListeners = [], elementCount = 0;
  const inlineRegistry = new api.Map(); // code string -> function | null (broken)
  const parseAttrs = (str) => { const o = {};
    for (const m of api.String(str || "").matchAll(/([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'`=<>]+)))?/g))
      o[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
    return o; };
  const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const clean = (t) => api.String(t || "").replace(/\s+/g, " ").trim();
  const textOf = (el, seen, depth) => {
    if (!el || depth > 50) return "";
    seen = seen || new api.Set();
    if (typeof el === "object") { if (seen.has(el)) return ""; seen.add(el); }
    return api.String(el._text || "") + " "
      + (el._kids || []).map((k) => textOf(k, seen, depth + 1)).join(" ");
  };
  function descendants(el) {
    const out = []; const seen = new api.Set();
    const walk = (n) => { (n._kids || []).forEach((k) => {
      if (k.tagName && !seen.has(k)) { seen.add(k); out.push(k); walk(k); } }); };
    walk(el); return out;
  }
  function registerTree(el) {
    if (el.tagName && !els.includes(el)) els.push(el);
    descendants(el).forEach((k) => { if (!els.includes(k)) els.push(k); });
  }
  function matches(el, sel) {
    if (!el || !el.tagName) return false;
    return api.String(sel).split(",").some((part) => {
      part = part.trim().split(/\s+|>/).pop() || "";
      if (!part || part === "*") return true;
      const id = part.match(/#([a-zA-Z0-9_-]+)/)?.[1];
      if (id && el.id !== id) return false;
      const classes = [...part.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map((x) => x[1]);
      if (classes.some((c) => !el._classes.has(c))) return false;
      const tag = part.match(/^[a-zA-Z][a-zA-Z0-9-]*/)?.[0];
      if (tag && el.tagName !== tag.toUpperCase()) return false;
      for (const am of part.matchAll(/\[([a-zA-Z-]+)(?:\s*=\s*["']?([^"'\]]+)["']?)?\]/g)) {
        const v = el.getAttribute(am[1]); if (v == null) return false;
        if (am[2] != null && v !== am[2]) return false;
      }
      if (/:checked/.test(part) && !el.checked) return false;
      return true;
    });
  }
  function query(sel, root) {
    const pool = root ? descendants(root) : els;
    return pool.filter((el) => matches(el, sel));
  }
  function parseInto(html, root) {
    const stack = [root];
    const re = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
    let m;
    while ((m = re.exec(html))) {
      if (m[5] != null) {
        const t = m[5].replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&");
        if (t.trim()) stack[stack.length - 1]._kids.push({ _text: t, _kids: [] });
        continue;
      }
      if (!m[2]) continue;
      const tag = m[2].toUpperCase();
      if (m[1]) {
        for (let i = stack.length - 1; i > 0; i--)
          if (stack[i].tagName === tag) { stack.length = i; break; }
        continue;
      }
      if (elementCount >= maxElements) continue;
      const el = mkEl(tag, parseAttrs(m[3] || ""));
      const parent = stack[stack.length - 1];
      el.parentNode = parent; el.parentElement = parent; parent._kids.push(el);
      if (!VOID.has(tag) && m[4] !== "/") stack.push(el);
    }
  }
  function dispatch(target, type, extra) {
    const ev = api.makeEvent(type, target, target, extra || {});
    if (!ev.key) ev.key = (extra && extra.key) || "";
    if (!ev.code) ev.code = (extra && extra.code) || "";
    const chain = []; let n = target;
    const seen = new api.Set();
    while (n && !seen.has(n)) { seen.add(n); chain.push(n); n = n.parentNode; }
    for (const node of chain) {
      ev.currentTarget = node;
      for (const fn of [...((node._listeners && node._listeners[type]) || [])]) {
        try { fn.call(node, ev); } catch { /* handler errors swallowed, parity */ }
      }
      const inline = node._attrs ? node._attrs["on" + type] : null;
      if (inline) {
        const fn = inlineRegistry.get(inline);
        if (typeof fn === "function") { try { fn.call(node, ev); } catch { /* parity */ } }
        // Uncompiled inline (dynamic markup + artifact-initiated dispatch):
        // host-initiated dispatch pre-compiles via needsInline; here it is
        // skipped rather than compiled from a string inside the context.
      }
      if (ev._stop) break;
    }
    if (!ev._stop) {
      ev.currentTarget = doc;
      for (const l of docListeners.filter((x) => x.type === type)) {
        try { l.fn.call(doc, ev); } catch { /* parity */ }
      }
      ev.currentTarget = globalThis;
      for (const l of winListeners.filter((x) => x.type === type)) {
        try { l.fn.call(globalThis, ev); } catch { /* parity */ }
      }
    }
    // Native form submit via submit button.
    if (type === "click" && target.tagName === "BUTTON"
      && (target.type === "submit" || !(target._attrs && target._attrs.type))) {
      const form = target.closest ? target.closest("form") : null;
      if (form && !ev.defaultPrevented) dispatch(form, "submit");
    }
    return !ev.defaultPrevented;
  }
  // Inline handler codes along the dispatch chain (incl. native form
  // submit) that the host has not compiled yet.
  function missingInline(target, type) {
    const missing = [];
    const collect = (t, ty) => {
      let n = t; const seen = new api.Set();
      while (n && !seen.has(n)) {
        seen.add(n);
        const code = n._attrs ? n._attrs["on" + ty] : null;
        if (code && !inlineRegistry.has(code) && !missing.includes(code)) missing.push(code);
        n = n.parentNode;
      }
    };
    collect(target, type);
    if (type === "click" && target.tagName === "BUTTON"
      && (target.type === "submit" || !(target._attrs && target._attrs.type))) {
      const form = target.closest ? target.closest("form") : null;
      if (form) collect(form, "submit");
    }
    return missing;
  }
  function mkEl(tag, attrs) {
    attrs = attrs || {};
    elementCount++;
    const el = { tagName: api.String(tag || "DIV").toUpperCase(), _attrs: { ...attrs },
      _kids: [], _text: "", _listeners: {}, parentNode: null, parentElement: null,
      style: {}, dataset: {}, value: attrs.value ?? "", checked: "checked" in attrs,
      disabled: "disabled" in attrs, open: "open" in attrs, selectedIndex: 0,
      files: [], validity: { valid: true } };
    el.id = attrs.id || ""; el.className = attrs.class || ""; el.name = attrs.name || "";
    el.type = (attrs.type || (el.tagName === "BUTTON" ? "submit"
      : el.tagName === "INPUT" ? "text" : "")).toLowerCase();
    el._classes = new api.Set(el.className.split(/\s+/).filter(Boolean));
    for (const [k, v] of api.Object.entries(attrs)) {
      if (k.startsWith("data-")) el.dataset[camel(k.slice(5))] = v;
      if (k === "style") for (const d of v.split(";")) {
        const [i, ...rest] = d.split(":"); if (i) el.style[camel(i.trim())] = rest.join(":").trim();
      }
    }
    el.classList = {
      add(...cs) { cs.forEach((c) => el._classes.add(c)); el.className = [...el._classes].join(" "); },
      remove(...cs) { cs.forEach((c) => el._classes.delete(c)); el.className = [...el._classes].join(" "); },
      toggle(c, force) { const on = force ?? !el._classes.has(c);
        on ? el._classes.add(c) : el._classes.delete(c);
        el.className = [...el._classes].join(" "); return on; },
      contains: (c) => el._classes.has(c),
    };
    el.setAttribute = (k, v) => { el._attrs[k.toLowerCase()] = api.String(v);
      if (k === "id") el.id = api.String(v);
      if (k === "class") { el.className = api.String(v);
        el._classes = new api.Set(el.className.split(/\s+/).filter(Boolean)); }
      if (k.startsWith("data-")) el.dataset[camel(k.slice(5))] = api.String(v); };
    el.getAttribute = (k) => el._attrs[k.toLowerCase()] ?? null;
    el.removeAttribute = (k) => { delete el._attrs[k.toLowerCase()];
      if (k === "hidden") el.hidden = false; };
    el.hasAttribute = (k) => k.toLowerCase() in el._attrs;
    el.toggleAttribute = (k, force) => { const on = force ?? !el.hasAttribute(k);
      on ? el.setAttribute(k, "") : el.removeAttribute(k); return on; };
    api.defineProperty(el, "hidden", { get: () => "hidden" in el._attrs,
      set: (v) => { v ? el._attrs.hidden = "" : delete el._attrs.hidden; } });
    api.defineProperty(el, "children", { get: () => el._kids.filter((k) => k.tagName) });
    api.defineProperty(el, "childNodes", { get: () => el._kids });
    api.defineProperty(el, "options", { get: () => el._kids.filter((k) => k.tagName === "OPTION") });
    api.defineProperty(el, "elements", { get: () => descendants(el)
      .filter((k) => ["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(k.tagName)) });
    api.defineProperty(el, "textContent", { get: () => textOf(el),
      set: (v) => { el._kids = []; el._text = api.String(v ?? ""); } });
    api.defineProperty(el, "innerText", { get: () => textOf(el),
      set: (v) => { el.textContent = v; } });
    api.defineProperty(el, "innerHTML", {
      get: () => el._kids.map((k) => k.tagName
        ? "<" + k.tagName.toLowerCase() + ">" + textOf(k) + "</" + k.tagName.toLowerCase() + ">"
        : k._text || "").join("") || el._text,
      set: (v) => { el._kids = []; el._text = ""; parseInto(api.String(v ?? ""), el); registerTree(el); } });
    el.appendChild = (c) => { if (c && typeof c === "object") {
      c.parentNode = el; c.parentElement = el; el._kids.push(c); registerTree(c); } return c; };
    el.append = (...cs) => cs.forEach((c) => el.appendChild(
      typeof c === "string" ? { _text: c, _kids: [] } : c));
    el.prepend = (...cs) => cs.forEach((c) => { if (c && typeof c === "object") {
      c.parentNode = el; c.parentElement = el; el._kids.unshift(c); registerTree(c); } });
    el.replaceChildren = (...cs) => { el._kids = []; el.append(...cs); };
    el.insertAdjacentHTML = (pos, html) => { const frag = mkEl("DIV");
      parseInto(api.String(html || ""), frag);
      if (pos === "beforeend") frag._kids.forEach((k) => el.appendChild(k));
      else if (pos === "afterbegin") [...frag._kids].reverse().forEach((k) => el.prepend(k));
      else if (el.parentNode) frag._kids.forEach((k) => el.parentNode.appendChild(k)); };
    el.insertBefore = (c) => el.appendChild(c);
    el.replaceChild = (c) => c;
    el.remove = () => { if (el.parentNode)
      el.parentNode._kids = el.parentNode._kids.filter((k) => k !== el); };
    el.cloneNode = () => mkEl(el.tagName, { ...el._attrs });
    el.addEventListener = (t, fn) => {
      if (typeof fn !== "function") return;
      const list = (el._listeners[t] ??= []);
      if (list.length < 1000) list.push(fn);
    };
    el.removeEventListener = (t, fn) => {
      el._listeners[t] = (el._listeners[t] || []).filter((f) => f !== fn); };
    el.dispatchEvent = (ev) => dispatch(el, (ev && ev.type) || "click", ev || {});
    el.click = () => dispatch(el, "click");
    el.focus = () => {}; el.blur = () => {}; el.scrollIntoView = () => {};
    el.select = () => {}; el.setSelectionRange = () => {};
    el.showModal = () => { el.open = true; el._attrs.open = ""; };
    el.show = () => { el.open = true; };
    el.close = () => { el.open = false; delete el._attrs.open; };
    el.requestSubmit = () => dispatch(el, "submit");
    el.submit = () => dispatch(el, "submit");
    el.reset = () => { descendants(el).forEach((k) => {
      if ("value" in k) k.value = (k._attrs && k._attrs.value) ?? "";
      if ("checked" in k) k.checked = "checked" in (k._attrs || {}); }); };
    el.checkValidity = () => descendants(el).every((k) =>
      !("required" in (k._attrs || {})) || api.String(k.value || "").trim());
    el.reportValidity = el.checkValidity;
    el.setCustomValidity = () => {};
    el.querySelector = (sel) => query(sel, el)[0] || null;
    el.querySelectorAll = (sel) => query(sel, el);
    el.closest = (sel) => { let n = el; const seen = new api.Set();
      while (n && !seen.has(n)) { seen.add(n); if (matches(n, sel)) return n; n = n.parentNode; }
      return null; };
    el.matches = (sel) => matches(el, sel);
    el.contains = (o) => o === el || descendants(el).includes(o);
    el.getBoundingClientRect = () => ({ top: 0, left: 0, width: 100, height: 40, bottom: 40, right: 100 });
    el.getContext = () => new api.Proxy({}, { get: () => () => ({}) });
    el.animate = () => ({ finished: api.Promise.resolve(), cancel() {}, finish() {} });
    el.play = () => api.Promise.resolve(); el.pause = () => {}; el.load = () => {};
    el.canPlayType = () => ""; el.toDataURL = () => "";
    el.offsetParent = null; el.offsetWidth = 100; el.offsetHeight = 40;
    el.clientWidth = 100; el.clientHeight = 40;
    return new api.Proxy(el, {
      get(t, prop) {
        if (prop in t) return t[prop];
        if (typeof prop === "symbol") return undefined;
        const fn = function () { return mkEl("DIV"); };
        return new api.Proxy(fn, {
          get: (ft, fp) => fp === api.Symbol.toPrimitive ? () => "" : undefined, set: () => true });
      },
      set(t, prop, v) { t[prop] = v; return true; },
    });
  }
  const rootEl = mkEl("HTML");
  parseInto(body, rootEl);
  els = []; registerTree(rootEl);
  const bodyEl = els.find((e) => e.tagName === "BODY") || rootEl;
  const doc = { body: bodyEl, head: els.find((e) => e.tagName === "HEAD") || mkEl("HEAD"),
    documentElement: rootEl, title: "", readyState: "complete",
    getElementById: (id) => els.find((e) => e.id === id) || null,
    querySelector: (sel) => query(sel)[0] || null,
    querySelectorAll: (sel) => query(sel),
    getElementsByClassName: (c) => els.filter((e) => e._classes.has(c)),
    getElementsByTagName: (t) => els.filter((e) => e.tagName === api.String(t).toUpperCase()),
    createElement: (t) => mkEl(t),
    createTextNode: (t) => ({ _text: api.String(t), _kids: [] }),
    addEventListener: (t, fn) => { if (typeof fn === "function" && docListeners.length < 1000) docListeners.push({ type: t, fn }); },
    removeEventListener() {} };
  api.setGlobal("document", doc);
  api.setGlobal("addEventListener", (t, fn) => {
    if (typeof fn === "function" && winListeners.length < 1000) winListeners.push({ type: t, fn });
  });
  const visible = (el) => { let n = el; const seen = new api.Set();
    while (n && n.tagName && !seen.has(n)) { seen.add(n);
      if (n.hidden || (n._classes && (n._classes.has("hidden") || n._classes.has("d-none")))
        || /display\s*:\s*none/i.test((n._attrs && n._attrs.style) || "")
        || (n.style && n.style.display === "none")
        || (n.getAttribute && n.getAttribute("aria-hidden") === "true")) return false;
      if (n.tagName === "DIALOG" && !n.open) return false;
      n = n.parentNode; }
    return true; };
  return {
    registerInline: (code, fn) => {
      inlineRegistry.set(api.String(code), typeof fn === "function" ? fn : null);
      return api.stringify({});
    },
    inlineCodes: () => {
      const codes = [];
      for (const el of els) for (const k of api.keys(el._attrs || {}))
        if (k.startsWith("on") && el._attrs[k] && !codes.includes(el._attrs[k]))
          codes.push(el._attrs[k]);
      return api.stringify({ codes: codes.slice(0, 200) });
    },
    fireLifecycle: () => {
      for (const l of docListeners.filter((x) => ["DOMContentLoaded", "load"].includes(x.type))) {
        try { l.fn.call(doc, api.makeEvent(l.type, doc, doc)); } catch { /* parity */ }
      }
      for (const l of winListeners.filter((x) => ["DOMContentLoaded", "load"].includes(x.type))) {
        try { l.fn.call(globalThis, api.makeEvent(l.type, globalThis, globalThis)); } catch { /* parity */ }
      }
      return api.stringify({});
    },
    reregister: () => { els = []; registerTree(rootEl); return api.stringify({ count: els.length }); },
    descriptors: () => {
      const index = new api.Map(els.map((el, i) => [el, i]));
      return api.stringify({ elements: els.map((el, i) => {
        try {
          return { i, tagName: el.tagName, id: el.id || "", className: el.className || "",
            classes: [...(el._classes || [])], name: el.name || "", type: el.type || "",
            value: api.capStr(el.value ?? "", 500), checked: !!el.checked, open: !!el.open,
            hidden: !!el.hidden, styleDisplay: (el.style && el.style.display) || "",
            selectedIndex: el.selectedIndex || 0,
            attrs: { href: el.getAttribute("href"), "aria-label": el.getAttribute("aria-label"),
              placeholder: el.getAttribute("placeholder"), title: el.getAttribute("title"),
              value: el.getAttribute("value"), type: el.getAttribute("type") },
            text: api.capStr(clean(textOf(el)), 4000),
            parent: el.parentNode && index.has(el.parentNode) ? index.get(el.parentNode) : -1 };
        } catch {
          return { i, tagName: el.tagName || "DIV", id: "", className: "", classes: [],
            name: "", type: "", value: "", checked: false, open: false, hidden: false,
            styleDisplay: "", selectedIndex: 0, attrs: {}, text: "", parent: -1 };
        }
      }) });
    },
    snapshot: (excludeI) => api.stringify({ snapshot: els
      .filter((e, i) => i !== excludeI)
      .map((e) => {
        try {
          return e.tagName + "#" + e.id + "." + e.className + "|"
            + clean(textOf(e)).slice(0, 160) + "|v=" + (e.value ?? "")
            + "|c=" + (e.checked ? 1 : 0) + "|o=" + (e.open ? 1 : 0)
            + "|h=" + (e.hidden ? 1 : 0) + "|d=" + ((e.style && e.style.display) || "")
            + "|vis=" + (visible(e) ? 1 : 0);
        } catch { return e.tagName + "|error"; }
      }).join("\n") }),
    totalText: () => api.stringify({ total: clean(textOf(bodyEl))
      .match(/(?:total|grand total|subtotal|kul|majmooa)[^0-9]{0,30}(?:Rs\.?|PKR)?\s*([0-9,]+)/i)?.[1] || "" }),
    bodyText: () => api.stringify({ text: api.capStr(clean(textOf(bodyEl)), 20000) }),
    dispatch: (i, type, extra) => {
      const target = els[i];
      if (!target) return api.stringify({ error: "no such element" });
      const missing = missingInline(target, type);
      if (missing.length) return api.stringify({ needsInline: missing });
      const notPrevented = dispatch(target, type, extra || {});
      return api.stringify({ defaultPrevented: !notPrevented });
    },
    setProps: (i, props) => {
      const el = els[i];
      if (el && props && typeof props === "object")
        for (const k of ["value", "checked", "selectedIndex"])
          if (k in props) el[k] = props[k];
      return api.stringify({});
    },
  };
}

import {
  GATE_LIMITS, cap, inlineScripts, createArtifactContext, runIsolatedGate,
  GateBudgetError,
} from "./vm-isolation.js";

const NOTE = "click/type/submit simulation in isolated process on a real element tree; not a real browser (no layout/network)";
const clean = (t) => String(t || "").replace(/\s+/g, " ").trim();

function primaryArtifact(artifacts = []) {
  const htmlArts = artifacts.filter((a) => a?.content
    && (/\.html?$/i.test(a.name || "") || /<html[\s>]/i.test(String(a.content).slice(0, 2000))));
  const score = (a) => (["code", "design"].includes(a.owner) ? 3
    : a.gate || ["qa", "security"].includes(a.owner) ? 0 : 1);
  return [...htmlArts].sort((x, y) => score(y) - score(x) || (y.step || 0) - (x.step || 0)
    || String(y.content).length - String(x.content).length)[0];
}

function localInteractionGate(artifacts = [], objective = "") {
  const findings = [], checks = [];
  const primary = primaryArtifact(artifacts);
  if (!primary)
    return { ok: true, browserRun: false, interactionSimulated: true, note: NOTE, checks, findings };
  const name = primary.name || "artifact", body = String(primary.content || "");
  const scripts = inlineScripts(body);
  let scriptError = null, handlerError = null;
  let gate;
  try {
    gate = createArtifactContext({
      config: { userAgent: "WAIS-interaction-gate", timerMode: "immediate",
        timerRunCap: 80, body },
      gateSetup: setupInteractionDom,
    });
  } catch (e) {
    // Bootstrap/parse failure must fail closed as a gate blocker, never
    // crash fullQaGate/supervisor.
    return { ok: false, browserRun: false, interactionSimulated: true, note: NOTE,
      checks, findings: [{ severity: "blocker", check: "interaction:handler-timeout",
        detail: `${name}: page could not be loaded into the isolated interaction gate — ${cap(e?.message || e, 180)}` }] };
  }
  // Pre-compile inline on* handlers found in the markup (context-realm
  // functions; host never calls them — bridge dispatch does, timed).
  try {
    const { codes } = gate.callBridge("inlineCodes");
    for (const code of (codes || []).slice(0, GATE_LIMITS.maxInlineHandlers))
      // Oversize handler: register as broken so dispatch skips it (fail
      // closed) instead of compiling unbounded attribute code.
      gate.registerInline(code, String(code).length > GATE_LIMITS.maxInlineChars);
  } catch (e) {
    if (e instanceof GateBudgetError) scriptError = cap(e.message, 180);
  }
  if (scripts.length > GATE_LIMITS.maxScripts
    || scripts.some((s) => s.length > GATE_LIMITS.maxScriptChars)) {
    scriptError = "inline scripts exceed isolated-gate resource limits";
    findings.push({ severity: "blocker", check: "interaction:resource-limit",
      detail: `${name}: ${scriptError} — page not executed` });
  } else {
    try {
      for (const src of scripts) gate.runScript(src, name);
      gate.callBridge("fireLifecycle");
    } catch (e) {
      scriptError = cap(e?.message || e, 180);
    }
  }
  try { gate.callBridge("reregister"); } catch { /* descriptors still usable */ }

  let els = [];
  const refresh = () => {
    const out = gate.callBridge("descriptors");
    els = Array.isArray(out.elements) ? out.elements : [];
    return els;
  };
  const byIndex = (i) => els.find((e) => e.i === i);
  const label = (el) => clean(`${el.text} ${el.attrs?.["aria-label"] || ""} `
    + `${el.attrs?.placeholder || ""} ${el.attrs?.title || ""} ${el.id || ""} `
    + `${el.name || ""} ${el.className || ""} ${el.value || ""}`);
  const visible = (el) => {
    let n = el; const seen = new Set();
    while (n && n.tagName && !seen.has(n.i)) {
      seen.add(n.i);
      if (n.hidden || n.classes?.includes("hidden") || n.classes?.includes("d-none")
        || n.styleDisplay === "none") return false;
      if (n.tagName === "DIALOG" && !n.open) return false;
      n = n.parent >= 0 ? byIndex(n.parent) : null;
    }
    return true;
  };
  const descendantsOf = (el) => {
    const out = [];
    const walk = (parentI) => {
      for (const e of els) if (e.parent === parentI) { out.push(e); walk(e.i); }
    };
    walk(el.i);
    return out;
  };
  const snapshot = (excludeI = -1) => gate.callBridge("snapshot", [excludeI]).snapshot || "";
  const totalText = () => gate.callBridge("totalText").total || "";
  const bodyText = () => gate.callBridge("bodyText").text || "";
  const block = (check, detail) => findings.push({ severity: "blocker",
    check: `interaction:${check}`,
    detail: `${name}: ${detail}${scriptError ? ` (script error: ${scriptError})` : ""}` });
  const buttons = () => els.filter((e) => ["BUTTON", "A"].includes(e.tagName)
    || (e.tagName === "INPUT" && ["button", "submit"].includes(e.type)));
  // Host-initiated dispatch: timed bridge trampoline; compiles any dynamic
  // inline handlers first (two-phase), refreshes descriptors afterwards.
  const dispatch = (el, type, extra = {}) => {
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        const res = gate.callBridge("dispatch", [el.i, type, extra]);
        if (Array.isArray(res.needsInline) && res.needsInline.length) {
          for (const code of res.needsInline.slice(0, GATE_LIMITS.maxInlineHandlers))
            gate.registerInline(code, String(code).length > GATE_LIMITS.maxInlineChars);
          continue;
        }
        refresh();
        return res;
      }
      refresh();
      return {};
    } catch (e) {
      // Handler timed out / budget exceeded: control is broken; record and
      // let the targeted checks judge the (unchanged) state.
      handlerError = handlerError || cap(e?.message || e, 180);
      try { refresh(); } catch { /* keep prior descriptors */ }
      return { error: handlerError };
    }
  };
  const setProps = (el, props) => {
    try { gate.callBridge("setProps", [el.i, props]); } catch (e) {
      handlerError = handlerError || cap(e?.message || e, 180);
    }
  };

  try {
    refresh();
    // 1) Add-to-cart/order: click must move total/count.
    const addBtn = buttons().find((b) => /(\+\s*add|add to (cart|order)|^add$|^\+$|cart me|shamil|add-item|qty-plus|quantity-plus)/i.test(label(b))
      && !/wa\.me|whatsapp/i.test(b.attrs?.href || ""));
    // A WhatsApp order button is an order path, not a cart: only an explicit
    // cart requirement blocks when no add control exists. (Chai-dhaba deadlock:
    // "WhatsApp order button" objective demanded a cart the brief never asked for.)
    const wantsCart = /\b(add to cart|shopping cart|cart total|cart drawer)\b/i.test(objective)
      || (/\bcart\b/i.test(objective) && !/whatsapp/i.test(objective));
    if (addBtn || wantsCart) {
      if (!addBtn) block("add-to-cart", "objective needs add/cart control but none exists");
      else {
        const before = snapshot(), beforeTotal = totalText();
        dispatch(addBtn, "click");
        const changed = snapshot() !== before, totalChanged = totalText() !== beforeTotal;
        checks.push({ key: "add-to-cart",
          pass: changed && (totalChanged || /cart|item|order/i.test(bodyText())) });
        if (!changed) block("add-to-cart",
          `'${label(addBtn).slice(0, 40)}' click changed nothing — order total/count stays put`);
      }
    }
    // 2) Book/modal: click must open dialog/modal/form.
    const modalEls = () => els.filter((e) => e.tagName === "DIALOG"
      || /modal|dialog|popup|booking-form|appointment-form/i.test(`${e.id} ${e.className}`));
    const bookBtn = buttons().find((b) => /\b(book|appointment|admission|register|enroll|apply now)\b/i.test(label(b))
      && !/wa\.me|whatsapp/i.test(b.attrs?.href || ""));
    if (/\b(modal|dialog|popup)\b/i.test(objective) || (bookBtn && modalEls().length)) {
      if (!modalEls().length) block("modal", "objective needs a modal/dialog but none exists in the page");
      else if (!bookBtn) block("modal", "modal exists but no book/open control to open it");
      else {
        const beforeOpen = modalEls().filter(visible).length, before = snapshot();
        dispatch(bookBtn, "click");
        const opened = beforeOpen > 0
          || (modalEls().some((e) => e.open || visible(e))
            && modalEls().filter(visible).length > beforeOpen);
        checks.push({ key: "modal-open", pass: opened || snapshot() !== before });
        if (!opened && snapshot() === before) block("modal",
          `'${label(bookBtn).slice(0, 40)}' click did not open the modal/dialog`);
      }
    }
    // 3) Search/filter: typing must filter the list.
    const searchInput = els.find((e) => e.tagName === "INPUT"
      && (e.type === "search" || /search|filter|talash|dhoond/i.test(label(e))));
    if (searchInput || /\b(search|filter)\b/i.test(objective)) {
      if (!searchInput) block("search", "objective needs search/filter but no search input exists");
      else {
        const items = els.filter((e) => ["LI", "TR", "ARTICLE"].includes(e.tagName)
          || /item|card|row|product/i.test(e.className || ""));
        const words = clean(items.map((e) => e.text).join(" ")).split(/\s+/)
          .filter((w) => w.length >= 3 && !/^(rs|pkr|total|items?)$/i.test(w));
        const q = (words.find((w) => /chini|sugar|atta|chai/i.test(w)) || words[0] || "test")
          .replace(/[^a-zA-Z0-9]/g, "");
        const before = snapshot(searchInput.i), beforeVisible = items.filter(visible).length;
        setProps(searchInput, { value: q });
        dispatch(searchInput, "input");
        dispatch(searchInput, "keyup", { key: q.slice(-1) });
        dispatch(searchInput, "change");
        const afterVisible = els.filter((e) => ["LI", "TR", "ARTICLE"].includes(e.tagName)
          || /item|card|row|product/i.test(e.className || "")).filter(visible).length;
        const changed = snapshot(searchInput.i) !== before;
        checks.push({ key: "search-filter", pass: changed });
        if (!changed) block("search",
          `typing '${q}' in search changed nothing (${beforeVisible} items still visible, no filter)`);
        void afterVisible;
      }
    }
    // 4) Calculator: options populated + changing inputs moves the total.
    if (/\b(calculator|calculate|live total|price calculator)\b/i.test(objective)) {
      const optionsOf = (sel) => els.filter((e) => e.parent === sel.i && e.tagName === "OPTION");
      const selects = els.filter((e) => e.tagName === "SELECT");
      const emptySelect = selects.find((s) => optionsOf(s)
        .filter((o) => clean(o.text) && !/select|choose|chunein/i.test(clean(o.text))).length < 1);
      const optionGroups = els.filter((e) => /cloth|suit|options?|choices?/i.test(`${e.id} ${e.className}`)
        && !/total|summary/i.test(`${e.id} ${e.className}`));
      const emptyGroup = optionGroups.find((g) => descendantsOf(g)
        .filter((k) => ["BUTTON", "INPUT", "SELECT", "LABEL", "OPTION"].includes(k.tagName)).length === 0
        && clean(g.text).length < 25);
      if (emptySelect) block("calculator-options",
        `select '${label(emptySelect).slice(0, 40)}' has no real options to choose`);
      if (emptyGroup) block("calculator-options",
        `option group '${emptyGroup.id || emptyGroup.className}' renders empty — nothing to select`);
      const controls = els.filter((e) => ["SELECT", "INPUT"].includes(e.tagName)
        && e.type !== "search" && !/search/i.test(label(e)));
      if (!controls.length) block("calculator", "objective needs a calculator but no inputs/selects exist");
      else {
        const before = snapshot(), beforeTotal = totalText();
        for (const c of controls.slice(0, 12)) {
          const cur = byIndex(c.i) || c;
          if (cur.tagName === "SELECT") {
            const opts = optionsOf(cur);
            const idx = opts.findIndex((o, i) => i > 0 && clean(o.text));
            if (idx > 0) setProps(cur, { selectedIndex: idx,
              value: opts[idx].attrs?.value ?? clean(opts[idx].text) });
          } else if (cur.type === "radio" || cur.type === "checkbox") {
            setProps(cur, { checked: true });
          } else if (["number", "range"].includes(cur.type)) {
            setProps(cur, { value: String(Math.max(2, Number(cur.value) || 0) + 1) });
          } else if (cur.type === "text" && /quantity|qty|tadad|amount/i.test(label(cur))) {
            setProps(cur, { value: "2" });
          } else continue;
          dispatch(cur, "input"); dispatch(cur, "change");
          if (cur.type === "radio" || cur.type === "checkbox") dispatch(cur, "click");
        }
        const changed = snapshot() !== before;
        const totalChanged = totalText() !== beforeTotal && totalText() !== "0";
        checks.push({ key: "calculator-total", pass: changed && totalChanged });
        if (!totalChanged) block("calculator-total",
          `changing calculator inputs did not move the live total (stays '${totalText() || "blank"}')`);
      }
    }
    // 5) Form submit: filled form must validate/succeed visibly.
    const forms = els.filter((e) => e.tagName === "FORM");
    if (forms.length && /\b(booking|appointment|admission|contact|order|inventory|crud|add item)\b/i.test(objective)) {
      const form = forms.find((f) => visible(f)) || forms[0];
      for (const f of descendantsOf(form)
        .filter((k) => ["INPUT", "SELECT", "TEXTAREA"].includes(k.tagName))) {
        const cur = byIndex(f.i) || f;
        const l = label(cur);
        if (cur.tagName === "SELECT") {
          const opts = els.filter((e) => e.parent === cur.i && e.tagName === "OPTION");
          const idx = opts.findIndex((o, i) => i > 0 && clean(o.text));
          if (idx > 0) setProps(cur, { selectedIndex: idx,
            value: opts[idx].attrs?.value ?? clean(opts[idx].text) });
        } else if (cur.type === "checkbox" || cur.type === "radio") setProps(cur, { checked: true });
        else if (cur.type === "email") setProps(cur, { value: "test@example.com" });
        else if (cur.type === "tel" || /phone|mobile|whatsapp/i.test(l)) setProps(cur, { value: "03001234567" });
        else if (cur.type === "date") setProps(cur, { value: "2027-01-15" });
        else if (cur.type === "number") setProps(cur, { value: "2" });
        else if (!["submit", "button", "hidden"].includes(cur.type)) setProps(cur, { value: "Test" });
        dispatch(cur, "input"); dispatch(cur, "change");
      }
      const before = snapshot();
      const submitBtn = descendantsOf(byIndex(form.i) || form)
        .find((k) => k.tagName === "BUTTON" || (k.tagName === "INPUT" && k.type === "submit"));
      if (submitBtn) dispatch(submitBtn, "click"); else dispatch(form, "submit");
      const changed = snapshot() !== before;
      checks.push({ key: "form-submit", pass: changed });
      if (!changed) block("form-submit",
        "submitting the filled form produced no success/validation/state change");
    }
  } catch (e) {
    handlerError = handlerError || cap(e?.message || e, 180);
  }
  if (handlerError)
    findings.push({ severity: "blocker", check: "interaction:handler-timeout",
      detail: `${name}: artifact event handler exceeded isolated execution limits — ${handlerError}` });
  return { ok: !findings.some((f) => f.severity === "blocker"), browserRun: false,
    interactionSimulated: true, note: NOTE, checks, findings };
}

export function interactionGate(artifacts = [], objective = "") {
  const primary = primaryArtifact(artifacts);
  const body = String(primary?.content || "");
  const needsExecution = !!primary
    && (inlineScripts(body).length > 0 || /\son[a-z]+\s*=/i.test(body));
  if (!needsExecution)
    return { ...localInteractionGate(artifacts, objective), isolation: "in-process" };
  return runIsolatedGate("interaction",
    { artifacts: [{ name: primary.name, content: primary.content,
        owner: primary.owner, step: primary.step, gate: primary.gate }],
      objective },
    () => localInteractionGate(artifacts, objective),
    (reason) => ({ ok: false, browserRun: false, interactionSimulated: true,
      note: NOTE, checks: [],
      findings: [{ severity: "blocker", check: "interaction:handler-timeout",
        detail: `${primary.name || "artifact"}: page script exceeded isolated execution limits — ${reason}` }] }));
}
