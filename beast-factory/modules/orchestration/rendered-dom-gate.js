// Rendered DOM content gate (Phase0 Task1: 5/5 done, menu/hours empty
// in preview). Static price-counting passed because prices sat in a JS data
// array that never rendered (id mismatch / render bug). This gate builds a
// REAL element registry from the markup (getElementById/querySelector return
// null/[] for absent nodes, unlike the permissive execution stub), runs the
// inline scripts + DOMContentLoaded + timers, then inspects the RENDERED
// text of objective sections. Empty dynamic section = blocker -> repair.
// Isolation model: see vm-isolation.js. The element registry lives inside
// the vm context; host receives only a JSON snapshot of rendered text.

// Self-contained DOM setup, serialized into the vm context. The element
// registry spec (tag/id/classes/static text) is parsed host-side from the
// markup (regex only, no artifact code) and passed via api.config.
function setupRenderedDom(api) {
  const stripTags = (h) => api.String(h || "").replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
  const els = []; const byId = new api.Map();
  const renderedText = (el, seen, depth) => {
    if (!el || depth > 50) return "";
    seen = seen || new api.Set();
    if (typeof el === "object") { if (seen.has(el)) return ""; seen.add(el); }
    if (el._text != null && el._text !== "") return el._text;
    return [el._static, stripTags(el._html),
      ...(el._kids || []).map((k) => renderedText(k, seen, depth + 1))]
      .filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
  };
  const mkEl = (tag, id, classes, staticText) => {
    const el = { tagName: api.String(tag || "DIV").toUpperCase(), id: id || "",
      className: (classes || []).join(" "), _classes: new api.Set(classes || []),
      _static: staticText || "", _html: "", _text: null, _kids: [], htmlKids: 0,
      style: {}, dataset: {}, value: "", checked: false, disabled: false, open: false,
      classList: { add(c) { el._classes.add(c); }, remove(c) { el._classes.delete(c); },
        toggle(c) { el._classes.has(c) ? el._classes.delete(c) : el._classes.add(c); return el._classes.has(c); },
        contains(c) { return el._classes.has(c); } },
      addEventListener(t, fn) { api.addListener(t, fn, proxy); }, removeEventListener() {},
      setAttribute(k, v) { if (k === "id") { el.id = v; byId.set(v, proxy); }
        if (k === "class") { el.className = v; el._classes = new api.Set(api.String(v).split(/\s+/).filter(Boolean)); } },
      getAttribute(k) { return k === "id" ? el.id || null : k === "class" ? el.className || null : null; },
      removeAttribute() {}, hasAttribute() { return false; }, toggleAttribute() { return false; },
      showModal() { el.open = true; }, show() { el.open = true; }, close() { el.open = false; },
      appendChild(c) { if (c && typeof c === "object") { el._kids.push(c); el.htmlKids++; } return c; },
      append(...cs) { cs.forEach((c) => el.appendChild(typeof c === "string"
        ? { _static: c, _kids: [], _html: "", _text: null, htmlKids: 0 } : c)); },
      prepend(...cs) { cs.forEach((c) => el.appendChild(c)); },
      insertAdjacentHTML(pos, html) { el._html += api.String(html || ""); el.htmlKids++; },
      insertBefore(c) { return el.appendChild(c); }, replaceChild(c) { return c; },
      cloneNode() { return mkEl(el.tagName, "", [...el._classes], el._static); },
      remove() {}, click() {}, focus() {}, blur() {}, submit() {}, reset() {}, scrollIntoView() {},
      querySelector(sel) { return query(sel)[0] || null; },
      querySelectorAll(sel) { return query(sel); },
      closest() { return null; }, matches() { return false; }, contains() { return false; },
      getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 40, bottom: 40, right: 100 }; },
      getContext() { return new api.Proxy({}, { get: () => () => ({}) }); },
      requestSubmit() {}, checkValidity() { return true; }, reportValidity() { return true; },
      setCustomValidity() {}, select() {}, setSelectionRange() {},
      animate() { return { finished: api.Promise.resolve(), cancel() {}, finish() {} }; },
      play() { return api.Promise.resolve(); }, pause() {}, load() {},
      canPlayType() { return ""; }, toDataURL() { return ""; },
      offsetParent: null, offsetWidth: 100, offsetHeight: 40,
      clientWidth: 100, clientHeight: 40, scrollWidth: 100, scrollHeight: 40 };
    api.defineProperty(el, "innerHTML", { get() { return el._html; },
      set(v) { el._html = api.String(v ?? ""); el._kids = [];
        el.htmlKids = (el._html.match(/<(li|div|article|tr|p|span|a|button|img)\b/gi) || []).length; } });
    api.defineProperty(el, "textContent", { get() { return renderedText(el); },
      set(v) { el._text = api.String(v ?? ""); el._html = ""; el._kids = []; } });
    api.defineProperty(el, "innerText", { get() { return renderedText(el); },
      set(v) { el.textContent = v; } });
    api.defineProperty(el, "children", { get() { return el._kids; } });
    api.defineProperty(el, "childNodes", { get() { return el._kids; } });
    const proxy = new api.Proxy(el, {
      get(t, prop) {
        if (prop in t) return t[prop];
        if (typeof prop === "symbol") return undefined;
        const fn = function () { return mkEl("DIV", "", [], ""); };
        return new api.Proxy(fn, {
          get: (ft, fp) => fp === api.Symbol.toPrimitive ? () => "" : undefined, set: () => true });
      },
      set(t, prop, v) { t[prop] = v; return true; },
    });
    return proxy;
  };
  const query = (sel) => {
    const parts = api.String(sel || "").trim().split(/\s+/); const last = parts[parts.length - 1] || "";
    if (last.startsWith("#")) { const e = byId.get(last.slice(1)); return e ? [e] : []; }
    if (last.startsWith(".")) return els.filter((e) => e._classes.has(last.slice(1).split(/[.:[]/)[0]));
    const tag = last.split(/[.#[:]/)[0].toUpperCase();
    let out = tag ? els.filter((e) => e.tagName === tag) : [];
    const cls = last.match(/\.([a-z0-9_-]+)/i)?.[1];
    if (cls) out = out.filter((e) => e._classes.has(cls));
    const idm = last.match(/#([a-z0-9_-]+)/i)?.[1];
    if (idm) out = out.filter((e) => e.id === idm);
    return out;
  };
  for (const spec of api.config.elements || []) {
    const el = mkEl(spec.tag, spec.id, spec.classes, spec.staticText);
    els.push(el);
    if (spec.id && !byId.has(spec.id)) byId.set(spec.id, el);
  }
  const bodyEl = els.find((e) => e.tagName === "BODY")
    || mkEl("BODY", "", [], api.config.bodyStaticText || "");
  const doc = { body: bodyEl, head: mkEl("HEAD"), documentElement: mkEl("HTML"),
    title: "", readyState: "complete",
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => query(sel)[0] || null,
    querySelectorAll: (sel) => query(sel),
    getElementsByClassName: (c) => els.filter((e) => e._classes.has(c)),
    getElementsByTagName: (t) => els.filter((e) => e.tagName === api.String(t).toUpperCase()),
    createElement: (tag) => mkEl(tag),
    createTextNode: (t) => ({ _static: api.String(t), _kids: [], _html: "", _text: null, htmlKids: 0 }),
    addEventListener: (type, fn) => api.addListener(type, fn, doc),
    removeEventListener() {} };
  api.setGlobal("document", doc);
  return {
    fireLifecycle: () => {
      for (const l of api.listeners.filter((x) => ["DOMContentLoaded", "load"].includes(x.type))) {
        try {
          l.fn.call(l.target || globalThis, api.makeEvent(l.type, bodyEl, bodyEl));
        } catch (e) {
          return api.stringify({ error: api.describeError(e) });
        }
      }
      return api.stringify({ error: null });
    },
    snapshot: () => api.stringify({
      elements: els.map((el) => {
        try {
          return { tagName: el.tagName, id: el.id, className: el.className,
            classes: [...el._classes], htmlKids: el.htmlKids,
            text: api.capStr(renderedText(el), 20000) };
        } catch {
          return { tagName: el.tagName || "DIV", id: "", className: "",
            classes: [], htmlKids: 0, text: "" };
        }
      }),
    }),
  };
}

import {
  GATE_LIMITS, cap, inlineScripts, createArtifactContext, runIsolatedGate,
} from "./vm-isolation.js";

const SECTION_RULES = [
  { key: "menu", obj: /\b(menu|prices?|rates?)\b/i, sel: /menu|items|price[-_ ]?list|pricing|rates/i,
    // Supplied-facts: require min(3, prices supplied in brief); demanding
    // 3 when brief gave 2 forced inventing a price (Phase0 template page).
    ok: (t, el, objective = "") => { const supplied = (String(objective).match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi) || []).length;
      const rendered = (t.match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi) || []).length;
      return t.trim().length >= 20 && rendered >= Math.min(3, supplied); },
    need: "rendered menu items with the Rs prices supplied in the brief (up to 3)" },
  { key: "hours", obj: /\b(hours|timings?|opening)\b/i, sel: /hours|timing|opening|schedule/i,
    ok: (t, el, objective = "") => /\d{1,2}(:\d{2})?\s*(am|pm|baje)/i.test(t) || /\b(open|close[sd]?|subah|sham|raat)\b[^<]{0,40}\d/i.test(t)
      || (!/\d{1,2}(:\d{2})?\s*(am|pm|baje)/i.test(objective) && t.trim().length >= 20), // no times supplied: populated honest line passes, never invent hours
    need: "rendered opening hours with times" },
  { key: "location", obj: /\b(location|address|map)\b/i, sel: /location|address|map|visit/i,
    ok: (t) => t.trim().length >= 15, need: "rendered location/address text" },
  { key: "services", obj: /\b(services?|treatments?)\b/i, sel: /services|treatments/i,
    ok: (t) => t.trim().length >= 30, need: "rendered services list" },
  { key: "fees", obj: /\b(fees?|courses?)\b/i, sel: /fees|courses|classes/i,
    ok: (t) => t.trim().length >= 20, need: "rendered courses/fees" },
  { key: "teachers", obj: /\b(teachers?|faculty|doctors?)\b/i, sel: /teachers|faculty|doctors|staff/i,
    ok: (t) => t.trim().length >= 15, need: "rendered teachers/doctors" },
  { key: "gallery", obj: /\bgallery\b/i, sel: /gallery|photos/i,
    ok: (t, el) => t.trim().length >= 10 || el.htmlKids > 0, need: "rendered gallery items" },
];
const stripTags = (h) => String(h || "").replace(/<script[\s\S]*?<\/script>/gi, " ")
  .replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;/gi, " ").replace(/\s+/g, " ").trim();
const NOTE = "scripts executed in isolated process against a real element registry; objective sections inspected after render (not a real browser: no layout/network)";

function primaryArtifact(artifacts = []) {
  const htmlArts = artifacts.filter((a) => a?.content
    && (/\.html?$/i.test(a.name || "") || /<html[\s>]/i.test(String(a.content).slice(0, 2000))));
  const score = (a) => (["code", "design"].includes(a.owner) ? 3
    : a.gate || ["qa", "security"].includes(a.owner) ? 0 : 1);
  return [...htmlArts].sort((x, y) => score(y) - score(x) || (y.step || 0) - (x.step || 0)
    || String(y.content).length - String(x.content).length)[0];
}

// Element registry spec from real markup (host regex parse; no artifact
// code executes). Capped at maxElements.
function elementSpec(body) {
  const spec = [];
  const voidTags = new Set(["IMG", "INPUT", "BR", "HR", "META", "LINK", "SOURCE"]);
  for (const m of body.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/gi)) {
    if (spec.length >= GATE_LIMITS.maxElements) break;
    const tag = m[1].toUpperCase();
    if (["SCRIPT", "STYLE", "META", "LINK", "TITLE"].includes(tag)) continue;
    const attrs = m[2] || "";
    const id = attrs.match(/\bid=(?:["']([^"']+)["']|([^\s>]+))/i)?.slice(1).find(Boolean) || "";
    const classes = ((attrs.match(/\bclass=(?:["']([^"']+)["']|([^\s>]+))/i)?.slice(1).find(Boolean)) || "")
      .split(/\s+/).filter(Boolean);
    if (!id && !classes.length
      && !["BODY", "MAIN", "SECTION", "UL", "OL", "TABLE", "FORM", "DIALOG"].includes(tag)) continue;
    let staticText = "";
    if (!voidTags.has(tag)) {
      const rest = body.slice(m.index + m[0].length);
      const close = rest.search(new RegExp(`</${tag.toLowerCase()}\\s*>`, "i"));
      if (close >= 0) staticText = stripTags(rest.slice(0, close));
    }
    spec.push({ tag, id, classes, staticText: cap(staticText, 20000) });
  }
  return spec;
}

function localRenderedDomGate(artifacts = [], objective = "") {
  const findings = []; const sections = [];
  // Primary deliverable only: an older mock/draft body beside a repaired
  // page must not block (same selection as fullQaGate primary).
  const primary = primaryArtifact(artifacts);
  for (const a of primary ? [primary] : []) {
    const name = a.name || "artifact", body = String(a.content || "");
    const spec = elementSpec(body);
    const scripts = inlineScripts(body);
    let scriptError = null;
    let snapshotEls = spec.map((s) => ({ tagName: s.tag, id: s.id,
      className: s.classes.join(" "), classes: s.classes, htmlKids: 0, text: s.staticText }));
    if (scripts.length > GATE_LIMITS.maxScripts
      || scripts.some((s) => s.length > GATE_LIMITS.maxScriptChars)) {
      scriptError = "inline scripts exceed isolated-gate resource limits";
      findings.push({ severity: "blocker", check: "objective-content",
        detail: `${name}: ${scriptError} — page not executed` });
    } else {
      try {
        const gate = createArtifactContext({
          config: { userAgent: "WAIS-rendered-gate", timerMode: "immediate",
            timerRunCap: 50, elements: spec, bodyStaticText: cap(stripTags(body), 20000) },
          gateSetup: setupRenderedDom,
        });
        try {
          for (const src of scripts) gate.runScript(src, name);
          const lifecycle = gate.callBridge("fireLifecycle");
          if (lifecycle.error) scriptError = cap(lifecycle.error, 180);
        } catch (e) {
          scriptError = cap(e?.message || e, 180);
        }
        try {
          const snap = gate.callBridge("snapshot");
          if (Array.isArray(snap.elements) && snap.elements.length) snapshotEls = snap.elements;
        } catch (e) {
          scriptError = scriptError || cap(e?.message || e, 180);
        }
      } catch (e) {
        scriptError = cap(e?.message || e, 180);
      }
    }
    // Objective sections must be visibly populated AFTER rendering.
    for (const rule of SECTION_RULES) {
      const wanted = rule.obj.test(objective);
      const containers = snapshotEls.filter((e) =>
        rule.sel.test(`${e.id} ${e.className} ${(e.classes || []).join(" ")}`));
      if (!wanted && !["menu", "hours"].includes(rule.key)) continue;
      if (!containers.length) {
        if (wanted && rule.key === "menu") {
          // No container, but a static visible menu (plain list) still counts.
          // Supplied-facts: 2 supplied prices need 2 rendered, not 3.
          const visible = stripTags(body);
          const prices = (visible.match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi) || []).length;
          const supplied = (String(objective).match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi) || []).length;
          if (!(/menu/i.test(visible) && prices >= Math.min(3, supplied || 3)))
            findings.push({ severity: "blocker", check: "objective-content",
              detail: `${name}: objective asks for menu/prices but no menu container exists and visible text carries ${prices} price(s)` });
        }
        continue;
      }
      // Containers are judged together, deduplicated: a menu split
      // into individual .menu-item cards (chai page, no menu-class
      // section) carries one price per card — judging only the
      // single largest container false-blocked a fully rendered
      // menu as "empty/incomplete". Nested duplicates (section >
      // ul.w-menu > li) are contained in the larger text and add
      // nothing, so prices are never double-counted; a JS array
      // that never renders still contributes no text at all.
      const scored = containers.map((el) => ({ el, text: String(el.text || "").trim() }))
        .sort((x, y) => y.text.length - x.text.length);
      const best = scored[0];
      const parts = [];
      for (const { text } of scored) {
        if (!text || parts.some((p) => p.includes(text))) continue;
        parts.push(text);
      }
      const combined = parts.join(" ");
      sections.push({ artifact: name, section: rule.key, renderedChars: combined.length,
        container: best.el.id ? `#${best.el.id}` : best.el.className || best.el.tagName });
      // Menu only: an empty placeholder container beside a static
      // visible menu (prices in plain markup, script/style stripped)
      // is rendered content the user can see — not an empty menu.
      const menuVisibleOk = rule.key === "menu" && (() => {
        const visible = stripTags(body);
        const supplied = (String(objective).match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi) || []).length;
        const prices = (visible.match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi) || []).length;
        return /(menu|fees|services|pricing|prices)/i.test(visible) && prices >= Math.min(3, supplied || 3);
      })();
      if (wanted && !menuVisibleOk && !rule.ok(combined, best.el, objective))
        findings.push({ severity: "blocker", check: "objective-content",
          detail: `${name}: ${rule.key} section renders empty/incomplete (${combined.length} chars${scriptError ? `, script error: ${scriptError}` : ""}) — needs ${rule.need}; data in a JS array that never reaches the DOM does not count` });
      else if (!wanted && combined.length < 10 && !(rule.key === "menu" && (() => {
        // Tutor: fees/services populated elsewhere — an empty stray
        // menu container is repaired/removed upstream, not a reason
        // to block a page whose supplied fees visibly render.
        const visible = stripTags(body);
        const supplied = (String(objective).match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi) || []).length;
        const prices = (visible.match(/(?:Rs\.?|PKR)\s*\d|\d+\s*(?:Rs|PKR|rupees)/gi) || []).length;
        return supplied > 0 && prices >= Math.min(3, supplied);
      })()))
        findings.push({ severity: "blocker", check: "objective-content",
          detail: `${name}: ${rule.key} container renders empty (${combined.length} chars) — blank section in preview` });
    }
  }
  return { ok: !findings.some((f) => f.severity === "blocker"), browserRun: false,
    renderedDom: true, note: NOTE, sections, findings };
}

export function renderedDomGate(artifacts = [], objective = "") {
  const primary = primaryArtifact(artifacts);
  if (!primary || !inlineScripts(primary.content).length)
    return { ...localRenderedDomGate(artifacts, objective), isolation: "in-process" };
  return runIsolatedGate("rendered",
    { artifacts: [{ name: primary.name, content: primary.content,
        owner: primary.owner, step: primary.step, gate: primary.gate }],
      objective },
    () => localRenderedDomGate(artifacts, objective),
    (reason) => ({ ok: false, browserRun: false, renderedDom: true, note: NOTE,
      sections: [],
      findings: [{ severity: "blocker", check: "objective-content",
        detail: `${primary.name || "artifact"}: page script exceeded isolated execution limits — ${reason}` }] }));
}
