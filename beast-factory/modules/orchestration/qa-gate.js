// Split mechanically from better.js (modularization M6, zero behavior change).
// Full QA gate composition and preview-per-run records.

import { hashOf } from "./shared.js";
import { executableChecks } from "./evidence-checks.js";
import { previewAssert } from "./preview-gate.js";
import { executionGate } from "./sandbox.js";
import { layoutGate } from "./layout-gate.js";
import { renderedDomGate } from "./rendered-dom-gate.js";
import { interactionGate } from "./interaction-gate.js";
import { uiQualityGate } from "./ui-gate.js";
import { antiSlopGate } from "./anti-slop-gate.js";
import { a11yPerfGate } from "./a11y-perf-gate.js";

export function fullQaGate(artifacts=[], objective="") {
  // F4/F5: gate the LATEST body per name (highest step). Checking every
  // historical version meant a repaired page still failed on its own
  // pre-repair body, and stale QA copies counted as current evidence.
  // Owner score breaks same-name ties before step: a QA/security/report
  // copy of index.html rerun after the code step must not supersede the
  // code/design deliverable — ui/anti-slop/a11y exempt report owners,
  // so latest-step-wins let a report copy exempt the real page from
  // design gates (and become the rendered primary). Repair steps are
  // code-owned, so a repaired page still supersedes its pre-repair body.
  const ownerScore=(a)=>(a.gate||["qa","security"].includes(a.owner)?0:["code","design"].includes(a.owner)?3:1)
    -((a.templateFallback||/template fallback/i.test(a.summary||""))?2:0);
  const latestByName=new Map();
  for(const a of artifacts){ if(!a?.content) continue;
    const cur=latestByName.get(a.name);
    if(!cur || ownerScore(a)>ownerScore(cur)
      || (ownerScore(a)===ownerScore(cur) && (a.step||0)>=(cur.step||0))) latestByName.set(a.name,a); }
  const current=[...latestByName.values()];
  const exec=executableChecks(current), prev=previewAssert(current), run=executionGate(current), layout=layoutGate(current), rendered=renderedDomGate(current, objective), interaction=interactionGate(current, objective), ui=uiQualityGate(current, objective), slop=antiSlopGate(current, objective), a11y=a11yPerfGate(current, objective);
  // Duplicate content under different names/roles (Noor Coffee:
  // index = index-step2 = qa-report). A report byte-identical to the
  // page is false QA evidence -> blocker; other duplicates warn.
  const byHash=new Map();
  for(const a of current){ const h=hashOf(a.content); (byHash.get(h)||byHash.set(h,[]).get(h)).push(a); }
  for(const group of byHash.values()){ if(group.length<2) continue;
    const names=group.map(a=>a.name);
    const reportCopy=group.some(a=>/(qa|security|test|verification)[-_ ]?report/i.test(a.name||"")
      || ["qa","security"].includes(a.owner));
    exec.findings.push({severity:reportCopy?"blocker":"warning",check:"duplicate-artifact-content",
      detail:`${names.join(", ")} are byte-identical — ${reportCopy?"a QA/security report that copies the page is not QA evidence":"duplicate deliverable under different names"}`}); }
  // CDN-dependent artifact (T2 Noor Coffee): Tailwind CDN script +
  // Google Fonts rendered unstyled in the sandboxed preview and
  // offline. Deliverable must be self-contained: inline CSS/JS.
  for(const a of current){ if(!/\.html?$/i.test(a.name||"")) continue;
    const ext=[...String(a.content).matchAll(/<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["']((?:https?:)?\/\/[^"']+)["']/gi)].map(m=>m[1]);
    if(ext.length) exec.findings.push({severity:"blocker",check:"cdn-dependent-artifact",
      detail:`${a.name} loads external ${ext.slice(0,3).join(", ")} — preview/offline rendering breaks; inline all CSS/JS in a <style>/<script> block, no CDN/Tailwind/Google Fonts`}); }
  // Shrink guard: same-name later body <50% of largest = overwrite/report
  // masquerading as deliverable; build objective needs a real page.
  const byName={}; for(const a of artifacts){ if(a?.content)(byName[a.name]=byName[a.name]||[]).push(a); }
  for(const [name,list] of Object.entries(byName)){ const sizes=list.map(a=>String(a.content).length); const max=Math.max(...sizes);
    if(list.length>1 && Math.min(...sizes)<max*0.5) exec.findings.push({severity:"warning",check:"artifact-shrink",detail:`${name}: ${Math.min(...sizes)}B version vs ${max}B — smaller report must not replace deliverable`}); }
  if(/\b(landing page|website|web ?app)\b/i.test(objective)){
    const html=current.filter(a=>a?.content&&/\.html?$/i.test(a.name||""));
    const primary=html.sort((a,b)=>ownerScore(b)-ownerScore(a)||(b.step||0)-(a.step||0)||String(b.content).length-String(a.content).length)[0];
    if(!primary) exec.findings.push({severity:"blocker",check:"primary-deliverable",detail:"build objective produced no HTML deliverable"});
    else if(String(primary.content).length<1000) exec.findings.push({severity:"blocker",check:"primary-deliverable",detail:`primary HTML only ${String(primary.content).length}B — report/stub, not a landing page`});
    else if(/\b(test report|qa report|verification report)\b/i.test(String(primary.content).slice(0,3000)) && !/<section|<nav|<header/i.test(primary.content))
      exec.findings.push({severity:"blocker",check:"primary-deliverable",detail:"primary HTML is a test report, not the requested page"});
  }
  // Objective blank-content: renderedDomGate above (rendered text, not raw markup/data arrays).
  exec.ok=!exec.findings.some(f=>f.severity==="blocker");
  return { ok:exec.ok&&prev.ok&&run.ok&&layout.ok&&rendered.ok&&interaction.ok&&ui.ok&&slop.ok&&a11y.ok, executable:exec, previewAssert:prev, execution:run, layout, renderedDom:rendered, interaction, ui, antiSlop:slop, a11yPerf:a11y,
    findings:[...exec.findings,...prev.findings,...run.findings,...layout.findings,...rendered.findings,...interaction.findings,...ui.findings,...slop.findings,...a11y.findings] };
}
// Preview-per-run: one record per checkpoint artifact version, hash-bound,
// path only when a registry artifact id exists (never a fake URL).
export function previewPerRun(orch, registryArtifacts=[]) {
  const byHash=new Map(registryArtifacts.filter(a=>a.content||a.sha256).map(a=>[a.sha256||hashOf(a.content),a]));
  const out=[];
  for (const cp of orch?.checkpoints||[]) for (const h of cp.artifactHashes||[]) {
    const reg=[...byHash.values()].find(a=>(a.sha256||"").startsWith(h.hash)||hashOf(a.content||"")===h.hash);
    out.push({ afterStep:cp.afterStep, at:cp.at, name:h.name, hash:h.hash,
      previewPath:reg?`/preview/${encodeURIComponent(reg.id)}`:null,
      note:reg?"shareable preview of this run version":"inline result preview only — no saved artifact, no public URL claimed" });
  }
  return out;
}
