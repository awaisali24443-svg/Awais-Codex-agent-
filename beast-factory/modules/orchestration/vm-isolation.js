// Artifact-script isolation for the QA gates (sandbox / rendered-dom /
// interaction). Threat model: inline scripts in AI-generated HTML are
// untrusted (prompt-injected or client-influenced content must not become
// server RCE during QA).
//
// Defense in depth, strongest first:
//  1. Artifact code runs in a disposable child process (spawnSync) with an
//     empty environment (no secrets), Node's permission model (fs read-only
//     for this directory + package.json, no writes/spawns/addons), a heap
//     cap, --disallow-code-generation-from-strings (blocks even a host
//     Function-constructor escape inside the child), and a wall-clock kill.
//  2. Inside the child, scripts run in a node:vm context whose global is a
//     null-prototype object with NO host-realm objects/functions injected.
//     Every browser stub (document, fetch, storage, timers, URL, ...) is
//     defined by a bootstrap evaluated inside the context, so anything the
//     artifact can touch is context-realm; with codeGeneration strings/wasm
//     off, `.constructor` escapes throw EvalError.
//  3. microtaskMode:"afterEvaluate" + per-script timeouts: infinite
//     microtask/async loops are interrupted (default mode hangs the host
//     event loop forever even though the script "returned").
//  4. Host code never calls artifact functions or reads artifact objects
//     directly (untimed + getter/Proxy traps). All host-initiated handler
//     invocations go through a timed vm trampoline into a frozen bridge;
//     only JSON strings cross the boundary, and thrown values are described
//     inside the context under a timeout.
//  5. Resource caps: per-script/handler 250ms, total gate budget, script
//     count/size, listener/element/timer caps, payload/result size caps,
//     binary-allocation globals (ArrayBuffer/TypedArrays/Atomics/Wasm)
//     removed so external memory cannot bypass the heap cap.
//
// Residual risk (documented, not claimed solved): node:vm is not a formal
// security boundary; a vm escape inside the child still faces the permission
// model + empty env + no string codegen, but the permission model does not
// restrict network egress from an escaped child. QA-result integrity also
// rests on the child: compromised child code could falsify findings (it
// cannot reach host secrets through the result channel; findings are
// shape-validated and size-capped parent-side).
//
// Fallback: if spawning is unavailable (bad flag on old Node, spawn blocked)
// the gate runs in-process with the same hardened vm (layers 2-5) and the
// result is annotated isolation:"in-process". A child that started and died
// (timeout/OOM/crash) is NEVER retried in-process — that would rerun the
// bomb in the host; it becomes a blocker finding instead.
// Kill switch: BEAST_GATE_ISOLATION=off forces the in-process path.

import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

export const GATE_LIMITS = Object.freeze({
  scriptTimeoutMs: 250,      // per inline <script> (parity with prior gate)
  handlerTimeoutMs: 250,     // per host-initiated handler/bridge invocation
  totalBudgetMs: 3000,       // whole gate, all scripts+handlers+bridge calls
  childTimeoutMs: 6000,      // spawnSync wall-clock kill (backstop)
  childHeapMb: 128,
  maxScripts: 100,
  maxScriptChars: 1_000_000,
  maxInlineHandlers: 200,
  maxInlineChars: 20_000,
  maxListeners: 10_000,
  maxElements: 20_000,
  maxPayloadChars: 12_000_000,
  maxBridgeResultChars: 4_000_000,
  maxChildStdoutBytes: 8 * 1024 * 1024,
});

export const cap = (v, n) => String(v ?? "").trim().slice(0, n);

export function isHtmlArtifact(a) {
  if (!a || typeof a !== "object") return false;
  const name = a.name || "artifact", body = String(a.content || "");
  return /\.html?$/i.test(name) || /<html[\s>]/i.test(body.slice(0, 2000));
}

export function inlineScripts(body) {
  return [...String(body || "").matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1]).filter((x) => x.trim());
}

export class GateBudgetError extends Error {
  constructor(message = "gate time budget exceeded") { super(message); this.name = "GateBudgetError"; }
}
export class GateScriptError extends Error {
  constructor(message) { super(message); this.name = "GateScriptError"; }
}

// ---------------------------------------------------------------------------
// In-context bootstrap. Serialized with Function#toString and evaluated
// inside the vm context, so it must be fully self-contained: no host closure
// references, only its parameters and context intrinsics. gateSetup is the
// per-gate DOM implementation, likewise self-contained; it receives `api`
// (all context-realm) and returns bridge methods. Every bridge method must
// return a JSON string (api.stringify) — never a live object.
// ---------------------------------------------------------------------------
function artifactBootstrap(configJson, gateSetup) {
  const _Object = Object, _Array = Array, _JSON = JSON, _Map = Map, _Set = Set,
    _Promise = Promise, _Error = Error, _String = String, _Number = Number,
    _Boolean = Boolean, _Date = Date, _Math = Math, _Proxy = Proxy,
    _Reflect = Reflect, _Symbol = Symbol, _RegExp = RegExp;
  const _stringify = _JSON.stringify, _parse = _JSON.parse,
    _defineProperty = _Object.defineProperty, _freeze = _Object.freeze,
    _getDesc = _Object.getOwnPropertyDescriptor, _keys = _Object.keys,
    _isArray = _Array.isArray;
  const config = _parse(configJson);

  // Remove binary-allocation / codegen / async-escape globals before any
  // artifact code runs. ArrayBuffer/TypedArray memory is external to the V8
  // heap and would bypass the child's heap cap; FinalizationRegistry
  // callbacks would run artifact code outside a timed trampoline.
  for (const name of ["ArrayBuffer", "SharedArrayBuffer", "Atomics", "WebAssembly",
    "DataView", "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array",
    "Uint16Array", "Int32Array", "Uint32Array", "Float16Array", "Float32Array",
    "Float64Array", "BigInt64Array", "BigUint64Array", "WeakRef",
    "FinalizationRegistry", "eval", "Function"]) {
    try { delete globalThis[name]; } catch { /* already gone */ }
  }

  const capStr = (v, n) => _String(v ?? "").slice(0, n);
  // Describe a thrown value without trusting it: data-descriptor reads only,
  // String() as a last resort. Runs inside a timed trampoline, so Proxy
  // traps / getters that loop are interrupted by the vm timeout.
  const describeError = (e) => {
    try {
      if (typeof e === "string") return capStr(e, 300) || "script error";
      if (typeof e === "number" || typeof e === "boolean" || typeof e === "bigint")
        return capStr(_String(e), 300);
      if (e && (typeof e === "object" || typeof e === "function")) {
        const msg = _getDesc(e, "message");
        if (msg && typeof msg.value === "string" && msg.value) return capStr(msg.value, 300);
        const name = _getDesc(e, "name");
        if (name && typeof name.value === "string" && name.value) return capStr(name.value, 300);
        return capStr(_String(e), 300) || "script error";
      }
    } catch { /* fall through */ }
    return "script error";
  };
  const errorCode = (e) => {
    try {
      if (e && typeof e === "object") {
        const d = _getDesc(e, "code");
        if (d && typeof d.value === "string") return capStr(d.value, 80);
      }
    } catch { /* ignore */ }
    return "";
  };

  const setGlobal = (name, value) => {
    _defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: true });
  };

  const makeStorage = () => {
    const map = new _Map();
    return {
      getItem: (k) => (map.has(_String(k)) ? map.get(_String(k)) : null),
      setItem(k, v) {
        if (map.size >= 1000 && !map.has(_String(k))) return;
        map.set(_String(k), capStr(v, 1_000_000));
      },
      removeItem(k) { map.delete(_String(k)); },
      clear() { map.clear(); },
      key: (i) => [...map.keys()][i] ?? null,
      get length() { return map.size; },
    };
  };
  const storage = makeStorage();

  // Timers: "immediate" runs the callback synchronously (capped), matching
  // the prior gates; it always runs inside an already-timed script or
  // trampoline, so a looping callback is interrupted. "noop" never runs it.
  let timerRuns = 0;
  const runTimer = (fn, args) => {
    if (typeof fn === "function" && timerRuns++ < (config.timerRunCap ?? 50)) {
      try { fn(...(args || [])); } catch { /* timer errors swallowed, parity */ }
    }
    return 0;
  };
  const timerMode = config.timerMode || "noop";

  class GateURLSearchParams {
    constructor(init) {
      this._map = new _Map();
      if (typeof init === "string") {
        for (const pair of init.replace(/^\?/, "").split("&")) {
          if (!pair) continue;
          const eq = pair.indexOf("=");
          const k = decodeURIComponent((eq < 0 ? pair : pair.slice(0, eq)).replace(/\+/g, " "));
          const v = eq < 0 ? "" : decodeURIComponent(pair.slice(eq + 1).replace(/\+/g, " "));
          this.append(k, v);
        }
      } else if (_isArray(init)) {
        for (const [k, v] of init) this.append(k, v);
      } else if (init && typeof init === "object") {
        for (const k of _keys(init)) this.append(k, init[k]);
      }
    }
    append(k, v) { const key = _String(k); if (!this._map.has(key)) this._map.set(key, []); this._map.get(key).push(_String(v)); }
    set(k, v) { this._map.set(_String(k), [_String(v)]); }
    get(k) { const v = this._map.get(_String(k)); return v ? v[0] : null; }
    getAll(k) { return [...(this._map.get(_String(k)) || [])]; }
    has(k) { return this._map.has(_String(k)); }
    delete(k) { this._map.delete(_String(k)); }
    toString() {
      const parts = [];
      for (const [k, vs] of this._map) for (const v of vs)
        parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(v));
      return parts.join("&");
    }
    *entries() { for (const [k, vs] of this._map) for (const v of vs) yield [k, v]; }
    *keys() { for (const [k] of this.entries()) yield k; }
    *values() { for (const [, v] of this.entries()) yield v; }
    forEach(fn) { for (const [k, v] of this.entries()) fn(v, k, this); }
    [Symbol.iterator]() { return this.entries(); }
  }
  class GateURL {
    constructor(url, base) {
      let raw = _String(url ?? "");
      const baseRaw = base ? _String(base) : "https://preview.local/";
      if (!/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
        if (raw.startsWith("//")) raw = "https:" + raw;
        else if (raw.startsWith("/")) raw = "https://preview.local" + raw;
        else if (raw.startsWith("?") || raw.startsWith("#")) raw = baseRaw.split(/[?#]/)[0] + raw;
        else raw = baseRaw.replace(/[^/]*$/, "") + raw;
      }
      const m = raw.match(/^([a-z][a-z0-9+.-]*:)\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/i)
        || raw.match(/^([a-z][a-z0-9+.-]*:)([^?#]*)(\?[^#]*)?(#.*)?$/i);
      this.protocol = m ? m[1].toLowerCase() : "https:";
      this.host = m && m[2] && raw.includes("//") ? m[2] : "";
      const pathPart = m ? (raw.includes("//") ? (m[3] || "/") : (m[2] || "")) : "/";
      this.pathname = pathPart || "/";
      this.search = (m && (raw.includes("//") ? m[4] : m[3])) || "";
      this.hash = (m && (raw.includes("//") ? m[5] : m[4])) || "";
      const hostParts = this.host.split(":");
      this.hostname = hostParts[0] || "";
      this.port = hostParts[1] || "";
      this.origin = this.host ? this.protocol + "//" + this.host : "null";
      this.searchParams = new GateURLSearchParams(this.search);
      this.href = this.origin !== "null"
        ? this.origin + this.pathname + this.search + this.hash : raw;
    }
    toString() { return this.href; }
    static createObjectURL() { return "blob:https://preview.local/gate-stub"; }
    static revokeObjectURL() {}
  }

  class GateEvent {
    constructor(type, opts) {
      this.type = _String(type ?? "");
      this.bubbles = !!(opts && opts.bubbles);
      this.cancelable = !!(opts && opts.cancelable);
      this.defaultPrevented = false;
      this.target = null; this.currentTarget = null;
    }
    preventDefault() { this.defaultPrevented = true; }
    stopPropagation() { this._stop = true; }
    stopImmediatePropagation() { this._stop = true; }
  }
  class GateCustomEvent extends GateEvent {
    constructor(type, opts) { super(type, opts); this.detail = opts ? opts.detail : null; }
  }
  const makeEvent = (type, target, currentTarget, extra) => {
    const ev = new GateEvent(type);
    ev.target = target ?? null; ev.currentTarget = currentTarget ?? null;
    if (extra && typeof extra === "object")
      for (const k of _keys(extra)) { try { ev[k] = extra[k]; } catch { /* ignore */ } }
    ev.type = _String(type ?? "");
    return ev;
  };

  const listeners = [];
  const maxListeners = config.maxListeners ?? 10000;
  const addListener = (type, fn, target) => {
    if (typeof fn === "function" && listeners.length < maxListeners)
      listeners.push({ type: _String(type), fn, target: target ?? null });
  };

  const start = _Date.now();
  const location = {
    href: "https://preview.local/", origin: "https://preview.local",
    protocol: "https:", host: "preview.local", hostname: "preview.local", port: "",
    pathname: "/", search: "", hash: "",
    assign() {}, replace() {}, reload() {},
    toString() { return this.href; },
  };
  const navigatorStub = {
    userAgent: config.userAgent || "WAIS-execution-gate", language: "en",
    languages: ["en"], platform: "", onLine: true,
  };

  setGlobal("console", { log() {}, warn() {}, error() {}, info() {}, debug() {}, trace() {} });
  setGlobal("navigator", navigatorStub);
  setGlobal("location", location);
  setGlobal("localStorage", storage);
  setGlobal("sessionStorage", storage);
  setGlobal("setTimeout", timerMode === "immediate"
    ? (fn, _delay, ...args) => runTimer(fn, args) : () => 0);
  setGlobal("clearTimeout", () => {});
  setGlobal("setInterval", () => 0);
  setGlobal("clearInterval", () => {});
  setGlobal("requestAnimationFrame", timerMode === "immediate"
    ? (fn) => runTimer(fn, [_Date.now() - start]) : () => 0);
  setGlobal("cancelAnimationFrame", () => {});
  setGlobal("queueMicrotask", (fn) => {
    if (typeof fn === "function") _Promise.resolve().then(() => fn());
  });
  setGlobal("performance", { now: () => _Date.now() - start });
  setGlobal("fetch", () => _Promise.resolve({
    ok: true, status: 200, headers: { get: () => null },
    json: async () => ({}), text: async () => "",
  }));
  setGlobal("alert", () => {});
  setGlobal("confirm", () => true);
  setGlobal("prompt", () => null);
  setGlobal("matchMedia", (q) => ({
    matches: false, media: _String(q ?? ""),
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  }));
  const observer = class { constructor(cb) { this._cb = cb; } observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
  setGlobal("IntersectionObserver", observer);
  setGlobal("ResizeObserver", observer);
  setGlobal("MutationObserver", observer);
  setGlobal("URL", GateURL);
  setGlobal("URLSearchParams", GateURLSearchParams);
  setGlobal("Event", GateEvent);
  setGlobal("CustomEvent", GateCustomEvent);
  setGlobal("innerWidth", 390);
  setGlobal("innerHeight", 844);
  setGlobal("devicePixelRatio", 2);
  setGlobal("addEventListener", (type, fn) => addListener(type, fn, null));
  setGlobal("removeEventListener", () => {});
  setGlobal("scrollTo", () => {});
  setGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
  setGlobal("window", globalThis);
  setGlobal("self", globalThis);

  const api = {
    config, listeners, addListener, setGlobal, makeStorage, storage, location,
    navigator: navigatorStub, makeEvent, describeError, capStr,
    stringify: _stringify, parse: _parse,
    Object: _Object, Array: _Array, Map: _Map, Set: _Set, Promise: _Promise,
    Proxy: _Proxy, Symbol: _Symbol, String: _String, Number: _Number,
    Boolean: _Boolean, Date: _Date, Math: _Math, RegExp: _RegExp, Error: _Error,
    Reflect: _Reflect, isArray: _isArray, keys: _keys,
    defineProperty: _defineProperty, getDesc: _getDesc,
  };
  const bridgeMethods = gateSetup(api) || {};
  const bridge = {
    describeError: (e) => _stringify({ message: describeError(e), code: errorCode(e) }),
    ...bridgeMethods,
  };

  // Freeze intrinsics and lock intrinsic globals so artifact code cannot
  // tamper with the bridge's foundations or pollute prototypes. Bridge and
  // gate closures use captured references regardless.
  for (const proto of [_Object.prototype, _Array.prototype, _String.prototype,
    _Number.prototype, _Boolean.prototype, _Symbol.prototype, _Promise.prototype,
    _RegExp.prototype, _Date.prototype, _Error.prototype, _Map.prototype,
    _Set.prototype, WeakMap.prototype, WeakSet.prototype,
    (function () {}).constructor.prototype]) {
    try { _freeze(proto); } catch { /* ignore */ }
  }
  try { _freeze(_JSON); } catch { /* ignore */ }
  try { _freeze(_Math); } catch { /* ignore */ }
  try { _freeze(_Reflect); } catch { /* ignore */ }
  for (const name of ["Object", "Array", "Promise", "JSON", "Math", "Date",
    "RegExp", "Error", "TypeError", "RangeError", "SyntaxError",
    "ReferenceError", "EvalError", "URIError", "AggregateError", "Map", "Set",
    "WeakMap", "WeakSet", "Symbol", "BigInt", "Number", "String", "Boolean",
    "Reflect", "Proxy", "parseInt", "parseFloat", "isNaN", "isFinite",
    "encodeURIComponent", "decodeURIComponent", "encodeURI", "decodeURI"]) {
    try {
      const d = _getDesc(globalThis, name);
      if (d && "value" in d)
        _defineProperty(globalThis, name, { value: d.value, writable: false, configurable: false, enumerable: false });
    } catch { /* ignore */ }
  }
  return _freeze(bridge);
}

// ---------------------------------------------------------------------------
// Host side (runs in parent for the no-execution path, in the child otherwise)
// ---------------------------------------------------------------------------
export function createArtifactContext({ config = {}, gateSetup, deadlineMs }) {
  const sandbox = Object.create(null);
  const ctx = vm.createContext(sandbox, {
    name: "artifact-gate",
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: "afterEvaluate",
  });
  const bridgeKey = "__gate_" + randomUUID().replace(/-/g, "");
  const tempKey = "__gate_tmp_" + randomUUID().replace(/-/g, "");
  // Budget starts after bootstrap (trusted code) so compile/parse time on a
  // loaded machine does not eat the artifact-code budget. A caller-supplied
  // shared deadline is respected as-is.
  let deadline = deadlineMs ?? Infinity;
  const remainingMs = () => deadline - Date.now();
  const timeoutFor = (capMs) => {
    const t = Math.min(capMs, remainingMs());
    if (t <= 0) throw new GateBudgetError();
    return Math.max(1, Math.floor(t));
  };

  sandbox[tempKey] = JSON.stringify({
    maxListeners: GATE_LIMITS.maxListeners,
    maxElements: GATE_LIMITS.maxElements,
    ...config,
  });
  let bridge;
  try {
    bridge = new vm.Script(
      `(${artifactBootstrap.toString()})(${tempKey}, ${gateSetup.toString()})`,
      { filename: "gate-bootstrap" },
    ).runInContext(ctx, { timeout: 5000 });
  } finally {
    delete sandbox[tempKey];
  }
  if (deadline === Infinity) deadline = Date.now() + GATE_LIMITS.totalBudgetMs;
  Object.defineProperty(sandbox, bridgeKey, {
    value: bridge, writable: false, configurable: false, enumerable: false,
  });

  // Describe a thrown value inside the context under a timeout; never read
  // properties of artifact-thrown values host-side (getter/Proxy traps).
  const describeThrown = (thrown) => {
    if (typeof thrown === "string") return cap(thrown, 300) || "script error";
    if (typeof thrown === "number" || typeof thrown === "boolean")
      return cap(String(thrown), 300);
    try {
      sandbox[tempKey] = thrown;
      const out = new vm.Script(`${bridgeKey}.describeError(${tempKey})`)
        .runInContext(ctx, { timeout: 500 });
      if (typeof out === "string" && out.length <= 4096) {
        const parsed = JSON.parse(out);
        if (parsed && typeof parsed.message === "string") {
          if (parsed.code === "ERR_SCRIPT_EXECUTION_TIMEOUT")
            return "script timed out (infinite loop or excessive work)";
          return cap(parsed.message, 300) || "script error";
        }
      }
    } catch { /* fall through */ } finally {
      delete sandbox[tempKey];
    }
    return "script error (could not be described safely)";
  };

  const runTrampoline = (source, capMs) => {
    let out;
    try {
      out = new vm.Script(source).runInContext(ctx, { timeout: timeoutFor(capMs) });
    } catch (e) {
      if (e instanceof GateBudgetError) throw e;
      throw new GateScriptError(describeThrown(e));
    }
    if (typeof out !== "string" || out.length > GATE_LIMITS.maxBridgeResultChars)
      throw new GateScriptError("gate bridge returned an invalid result");
    try { return JSON.parse(out); }
    catch { throw new GateScriptError("gate bridge returned an invalid result"); }
  };

  return {
    remainingMs,
    // Run one artifact inline script, timed. Throws GateScriptError /
    // GateBudgetError with a safely-described message.
    runScript(src, filename) {
      const code = String(src).replace(/^\s*(import|export)\s.*$/gm, "");
      try {
        new vm.Script(code, { filename: cap(filename, 120) || "artifact" })
          .runInContext(ctx, { timeout: timeoutFor(GATE_LIMITS.scriptTimeoutMs) });
      } catch (e) {
        if (e instanceof GateBudgetError) throw e;
        throw new GateScriptError(describeThrown(e));
      }
    },
    // Invoke a bridge method with JSON-only arguments, timed; returns the
    // parsed JSON result. This is the ONLY way host code triggers artifact
    // handlers (listeners, clicks, dispatch, getters via descriptors).
    callBridge(method, args = [], capMs = GATE_LIMITS.handlerTimeoutMs) {
      const argSrc = args.map((a) => JSON.stringify(a ?? null)).join(",");
      return runTrampoline(`${bridgeKey}.${method}(${argSrc})`, capMs);
    },
    // Compile an inline on* handler inside the context and register it with
    // the bridge. The compiled function is context-realm; host never calls
    // it. Returns false if the handler does not compile (ignored, parity
    // with the prior gate's try/catch around inline dispatch).
    registerInline(code, forceBroken = false) {
      let fn = null;
      try {
        if (!forceBroken)
          fn = new vm.Script(`(function(event){${code}\n})`, { filename: "inline-handler" })
            .runInContext(ctx, { timeout: timeoutFor(GATE_LIMITS.handlerTimeoutMs) });
      } catch (e) {
        if (e instanceof GateBudgetError) throw e;
        fn = null;
      }
      try {
        sandbox[tempKey] = fn;
        runTrampoline(
          `${bridgeKey}.registerInline(${JSON.stringify(String(code))}, ${tempKey})`,
          GATE_LIMITS.handlerTimeoutMs);
      } finally {
        delete sandbox[tempKey];
      }
      return fn !== null;
    },
  };
}

// ---------------------------------------------------------------------------
// Child-process isolation wrapper
// ---------------------------------------------------------------------------
const ORCH_DIR = dirname(fileURLToPath(import.meta.url));
const CHILD_PATH = join(ORCH_DIR, "gate-child.js");
const PACKAGE_JSON = join(ORCH_DIR, "..", "..", "package.json");

function sanitizeResult(parsed) {
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.findings))
    return null;
  const findings = parsed.findings.slice(0, 50).map((f) => ({
    severity: cap(f?.severity, 20) || "warning",
    check: cap(f?.check, 120) || "gate",
    detail: cap(f?.detail, 600),
  }));
  return { ...parsed, findings, ok: !findings.some((f) => f.severity === "blocker") };
}

// payload: { artifacts, objective } — only what the gate needs.
// runLocal: () => result (hardened in-process implementation).
// makeBlockedResult: (reason) => result for child timeout/OOM/crash/oversize.
export function runIsolatedGate(gateName, payload, runLocal, makeBlockedResult) {
  const inChild = globalThis.__BEAST_GATE_CHILD__ === true;
  const killSwitch = ["off", "in-process", "0"].includes(
    String(process.env.BEAST_GATE_ISOLATION || "").toLowerCase());
  if (inChild || killSwitch) return { ...runLocal(), isolation: "in-process" };

  const payloadJson = JSON.stringify(payload);
  if (payloadJson.length > GATE_LIMITS.maxPayloadChars)
    return { ...makeBlockedResult(
      `artifact payload ${payloadJson.length} chars exceeds isolated-gate limit ${GATE_LIMITS.maxPayloadChars}`),
      isolation: "blocked" };

  const fsRead = [`--allow-fs-read=${ORCH_DIR}`];
  if (existsSync(PACKAGE_JSON)) fsRead.push(`--allow-fs-read=${PACKAGE_JSON}`);
  const flagSets = [
    ["--permission", ...fsRead, "--disallow-code-generation-from-strings",
      `--max-old-space-size=${GATE_LIMITS.childHeapMb}`, "--max-semi-space-size=8"],
    // Older Node without --permission: still an empty-env, heap-capped,
    // no-string-codegen child; vm hardening inside is unchanged.
    ["--disallow-code-generation-from-strings",
      `--max-old-space-size=${GATE_LIMITS.childHeapMb}`, "--max-semi-space-size=8"],
    [`--max-old-space-size=${GATE_LIMITS.childHeapMb}`],
  ];
  const env = { NODE_NO_WARNINGS: "1" };
  if (process.env.TZ) env.TZ = process.env.TZ;

  let lastInfraError = "";
  for (const flags of flagSets) {
    const r = spawnSync(process.execPath, [...flags, CHILD_PATH, gateName], {
      input: payloadJson, encoding: "utf8", env, cwd: tmpdir(),
      timeout: GATE_LIMITS.childTimeoutMs, killSignal: "SIGKILL",
      maxBuffer: GATE_LIMITS.maxChildStdoutBytes, windowsHide: true,
    });
    const stdout = typeof r.stdout === "string" ? r.stdout.trim() : "";
    if (stdout) {
      try {
        const result = sanitizeResult(JSON.parse(stdout.split("\n").pop()));
        if (result) return { ...result, isolation: "process" };
      } catch { /* fall through to crash handling */ }
    }
    const stderr = cap(r.stderr, 2000);
    const infra = r.error?.code === "ENOENT"
      || /bad option|unknown option|ERR_ACCESS_DENIED|Cannot find module|ERR_MODULE_NOT_FOUND/i.test(stderr);
    if (infra) { lastInfraError = stderr || String(r.error?.message || "spawn failed"); continue; }
    // Child started and died without a result: timeout kill, OOM abort, or
    // crash while running untrusted code. Fail closed; never rerun in host.
    const reason = r.error?.code === "ETIMEDOUT" || r.signal === "SIGKILL"
      ? `isolated gate process exceeded ${GATE_LIMITS.childTimeoutMs}ms and was killed`
      : /heap limit|Allocation failed|out of memory/i.test(stderr)
        ? `isolated gate process exceeded ${GATE_LIMITS.childHeapMb}MB heap limit`
        : `isolated gate process died (status ${r.status ?? "?"}, signal ${r.signal ?? "none"})`;
    return { ...makeBlockedResult(reason), isolation: "process" };
  }
  // Spawning unavailable in this environment: hardened in-process fallback.
  const result = runLocal();
  return { ...result, isolation: "in-process",
    note: `${result.note || ""} (isolation fallback: child process unavailable — ${cap(lastInfraError, 160)}; hardened in-process VM used)`.trim() };
}
