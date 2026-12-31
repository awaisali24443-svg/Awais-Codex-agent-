// Split mechanically from gaps.js (modularization M6, zero behavior change).
// Deterministic executable QA checks over artifact bodies.

import { cap } from "./shared.js";

// ---- P0 executable QA gate (deterministic, not LLM opinion) -----------------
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
        try { new Function(sc[1].replace(/^\s*(import|export)\s.*$/gm, "")); }
        catch (e) { findings.push({ severity: "blocker", check: "inline-js-syntax", detail: `${name}: inline script will not run — ${cap(e.message, 140)}` }); }
      }
      const css = [...body.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join("");
      if (css && (css.split("{").length !== css.split("}").length))
        findings.push({ severity: "warning", check: "css-braces", detail: `${name}: unbalanced CSS braces — styling may break` });
      if (/\bundefined\b|\[object Object\]/.test(body)) findings.push({ severity: "warning", check: "render-smoke", detail: `${name}: undefined/[object Object] rendered` });
    }
    if (/\.m?js$/i.test(name)) {
      try { new Function(body.replace(/^\s*(import|export)\s.*$/gm, "")); }
      catch (e) { findings.push({ severity: "blocker", check: "js-syntax", detail: `${name}: ${cap(e.message, 160)}` }); }
    }
    if (/\.json$/i.test(name)) {
      try { JSON.parse(body); } catch { findings.push({ severity: "blocker", check: "json-parse", detail: `${name}: invalid JSON` }); }
    }
  }
  return { ok: !findings.some((f) => f.severity === "blocker"), findings };
}
