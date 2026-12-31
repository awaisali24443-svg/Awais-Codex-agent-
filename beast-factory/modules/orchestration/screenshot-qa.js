// Screenshot QA loop (P1): deterministic gates FIRST, model critique only
// for visual defects deterministic checks cannot see. Max 3 fix iterations.
// Capture/critique/fix are injected — no browser/model call lives here,
// and unavailable screenshot never claims a pass.
import { fullQaGate } from "./qa-gate.js";
import { hashOf } from "./shared.js";
export const MAX_FIX_ITERATIONS = 3;
export const DEFECT_KINDS = Object.freeze(["overlap","overflow","contrast","alignment","spacing","typography","imagery","hierarchy","clipping","empty-space"]);
const SEV = new Set(["blocker","warning"]);
export function critiquePrompt({ objective = "", deterministic = [] } = {}) {
  return [
    "You are a visual QA critic. Look ONLY at the screenshot(s) (mobile 390 + desktop 1280).",
    `Objective: ${String(objective).slice(0, 400)}`,
    deterministic.length ? `Already found deterministically (do NOT repeat): ${deterministic.map(d => d.check).join(", ")}` : "Deterministic checks passed.",
    "Return ONLY JSON: {\"defects\":[{\"kind\":\"" + DEFECT_KINDS.join("|") + "\",\"severity\":\"blocker|warning\",\"viewport\":\"mobile|desktop|both\",\"where\":\"section/element\",\"detail\":\"what is visibly wrong\",\"fix\":\"smallest concrete CSS/HTML change\"}]}",
    "Rules: defects list only, no praise, no redesign, no invented content/prices, max 8 defects, empty list if clean. Judge visible pixels only.",
  ].join("\n");
}
export function parseCritique(raw) {
  let obj = raw;
  if (typeof raw === "string") { const m = raw.match(/\{[\s\S]*\}/); if (!m) return { ok: false, defects: [], error: "critique not JSON" };
    try { obj = JSON.parse(m[0]); } catch { return { ok: false, defects: [], error: "critique JSON invalid" }; } }
  const list = Array.isArray(obj?.defects) ? obj.defects : null;
  if (!list) return { ok: false, defects: [], error: "critique missing defects[]" };
  const defects = list.slice(0, 8).filter(d => DEFECT_KINDS.includes(d?.kind) && SEV.has(d?.severity))
    .map(d => ({ kind: d.kind, severity: d.severity, viewport: ["mobile","desktop","both"].includes(d.viewport) ? d.viewport : "both",
      where: String(d.where || "").slice(0, 120), detail: String(d.detail || "").slice(0, 300), fix: String(d.fix || "").slice(0, 300) }))
    .filter(d => d.detail && d.fix);
  return { ok: true, defects };
}
const sig = (d) => `${d.kind}|${d.where.toLowerCase().slice(0, 60)}`;
// Loop: artifacts -> deterministic -> screenshot -> critique -> fix -> repeat.
// Stop: clean, max 3, same defect repeats after fix, blockers increase
// (regression: keep best version), screenshot/critique unavailable (honest
// ok:null), fix returns identical content.
export async function screenshotQaLoop({ artifacts, objective = "", capture, critique, fix, maxIterations = MAX_FIX_ITERATIONS } = {}) {
  const cap3 = Math.min(Math.max(1, maxIterations), MAX_FIX_ITERATIONS);
  let current = artifacts, best = null, seen = new Set(), history = [];
  for (let i = 0; i <= cap3; i++) {
    const det = fullQaGate(current, objective);
    const detBlockers = det.findings.filter(f => f.severity === "blocker");
    let shots = null;
    try { shots = capture ? await capture(current) : null; } catch (e) { shots = { available: false, error: String(e?.message || e).slice(0, 160) }; }
    if (!shots?.screenshots?.length) return { ok: detBlockers.length ? false : null, iterations: i, artifacts: best?.artifacts || current,
      stop: "screenshot-unavailable", deterministic: det, defects: [], history,
      note: "screenshot unavailable — visual QA NOT run, no visual pass claimed" };
    let parsed;
    try { parsed = parseCritique(await critique({ screenshots: shots.screenshots, prompt: critiquePrompt({ objective, deterministic: detBlockers }), objective })); }
    catch (e) { parsed = { ok: false, defects: [], error: String(e?.message || e).slice(0, 160) }; }
    if (!parsed.ok) return { ok: detBlockers.length ? false : null, iterations: i, artifacts: best?.artifacts || current,
      stop: "critique-unavailable", deterministic: det, defects: [], history, note: parsed.error };
    const defects = parsed.defects, blockers = detBlockers.length + defects.filter(d => d.severity === "blocker").length;
    history.push({ iteration: i, deterministicBlockers: detBlockers.length, defects: defects.length, blockers });
    if (!best || blockers < best.blockers) best = { artifacts: current, blockers };
    if (blockers === 0) return { ok: true, iterations: i, artifacts: current, stop: "clean", deterministic: det, defects, history };
    if (i === cap3) return { ok: false, iterations: i, artifacts: best.artifacts, stop: "max-iterations", deterministic: det, defects, history };
    const repeated = defects.filter(d => d.severity === "blocker" && seen.has(sig(d)));
    if (repeated.length && i > 0) return { ok: false, iterations: i, artifacts: best.artifacts, stop: "defect-repeat", deterministic: det, defects, history };
    defects.forEach(d => seen.add(sig(d)));
    const before = hashOf(current.map(a => a.content || "").join("\0"));
    const next = await fix({ artifacts: current, deterministic: detBlockers, defects, iteration: i + 1 });
    if (!next?.length || hashOf(next.map(a => a.content || "").join("\0")) === before)
      return { ok: false, iterations: i, artifacts: best.artifacts, stop: "fix-no-change", deterministic: det, defects, history };
    current = next;
  }
}
