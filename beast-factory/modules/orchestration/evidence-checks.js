// Split mechanically from gaps.js (modularization M6, zero behavior change).
// Deterministic executable QA checks over artifact bodies.

import vm from "node:vm";
import { cap } from "./shared.js";

// ---- P0 executable QA gate (deterministic, not LLM opinion) -----------------
// Compile-only syntax check: vm.Script parses but is never run, so artifact
// code cannot execute here. Size-capped to bound parser work on huge bodies.
// Module syntax is normalised (imports dropped, export keywords stripped)
// and the body is wrapped in an async function so top-level await/return
// in module-style artifacts parse the way they would in a module.
const MAX_SYNTAX_BYTES = 512000;
function syntaxError(code) {
  if (Buffer.byteLength(String(code)) > MAX_SYNTAX_BYTES) return "script too large to syntax-check (" + MAX_SYNTAX_BYTES + " byte cap)";
  const stripped = String(code)
    .replace(/^\s*import\s+(?:[\s\S]*?\sfrom\s*)?['"][^'"]+['"]\s*;?/gm, "")
    .replace(/^\s*export\s+\{[^}]*\}\s*(?:from\s*['"][^'"]+['"])?\s*;?/gm, "")
    .replace(/^\s*export\s+\*\s*(?:as\s+\w+\s*)?from\s*['"][^'"]+['"]\s*;?/gm, "")
    .replace(/^\s*export\s+default\s+/gm, "")
    .replace(/^\s*export\s+(?=(?:const|let|var|function|class|async)\b)/gm, "");
  try { new vm.Script("(async () => {\n" + stripped + "\n})", { filename: "artifact.js" }); return null; }
  catch (e) { return String((e && e.message) || e); }
}
export function executableChecks(artifacts = []) {
  const findings = [];
  for (const a of artifacts) {
    if (!a || typeof a !== "object") continue;
    const name = a.name || "artifact", body = String(a.content || "");
    if (!body.trim()) { findings.push({ severity: "blocker", check: "artifact-body", detail: `${name}: summary-only/empty body` }); continue; }
    if (/AIza[0-9A-Za-z_-]{10,}|github_pat_[A-Za-z0-9_]+|postgres(ql)?:\/\/\S+/.test(body))
      findings.push({ severity: "blocker", check: "secret-scan", detail: `${name}: secret pattern in artifact` });
    if (/\.html?$/i.test(name) || /<html[\s>]/i.test(body.slice(0, 2000))) {
      if (!/<\/html>/i.test(body)) findings.push({ severity: "blocker", check: "html-structure", detail: `${name}: missing </html>` });
      if (!/<h1[\s>]/i.test(body)) findings.push({ severity: "warning", check: "html-structure", detail: `${name}: no <h1>` });
      for (const sc of body.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
        if (!sc[1].trim()) continue;
        { const err = syntaxError(sc[1]); if (err) findings.push({ severity: "blocker", check: "inline-js-syntax", detail: `${name}: inline script will not run — ${cap(err, 140)}` }); }
      }
      const css = [...body.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("");
      if (css && (css.split("{").length !== css.split("}").length))
        findings.push({ severity: "warning", check: "css-braces", detail: `${name}: unbalanced CSS braces — styling may break` });
      if (/\bundefined\b|\[object Object\]/.test(body)) findings.push({ severity: "warning", check: "render-smoke", detail: `${name}: undefined/[object Object] rendered` });
    }
    if (/\.m?js$/i.test(name)) {
      { const err = syntaxError(body); if (err) findings.push({ severity: "blocker", check: "js-syntax", detail: `${name}: ${cap(err, 160)}` }); }
    }
    if (/\.json$/i.test(name)) {
      try { JSON.parse(body); } catch { findings.push({ severity: "blocker", check: "json-parse", detail: `${name}: invalid JSON` }); }
    }
  }
  return { ok: !findings.some((f) => f.severity === "blocker"), findings };
}
