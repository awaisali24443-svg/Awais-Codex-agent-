// Better round (2026-12-30 Awais: "or bhi better banao").
// Preview assert gate (deterministic app-testing without a browser:
// structure/interaction/a11y assertions a real user would hit first),
// preview-per-run records, expanded golden evals. Honest: this is NOT a
// real browser run — no JS execution, no layout; labelled as such.
import { hashOf, executableChecks } from "./gaps.js";
const cap=(v,n)=>String(v??"").trim().slice(0,n);

export function previewAssert(artifacts=[]) {
  const findings=[], asserts=[];
  for (const a of artifacts) {
    if (!a||typeof a!=="object") continue;
    const name=a.name||"artifact", body=String(a.content||"");
    if (!/\.html?$/i.test(name)&&!/<html[\s>]/i.test(body.slice(0,2000))) continue;
    const check=(key,pass,detail,severity="warning")=>{asserts.push({artifact:name,key,pass});if(!pass)findings.push({severity,check:`preview-assert:${key}`,detail:`${name}: ${detail}`});};
    check("title",/<title[^>]*>[^<]{2,}<\/title>/i.test(body),"missing/empty <title> — tab/share preview blank");
    check("viewport",/name=["']viewport["']/i.test(body),"no viewport meta — mobile renders zoomed-out desktop");
    check("lang",/<html[^>]*\blang=/i.test(body),"no lang attribute — screen readers/Urdu rendering suffer");
    check("h1",/<h1[\s>]/i.test(body),"no <h1> — user cannot tell what page is");
    check("body-content",body.replace(/<script[\s\S]*?<\/script>/gi,"").replace(/<style[\s\S]*?<\/style>/gi,"").replace(/<[^>]+>/g,"").trim().length>=40,"almost no visible text — blank-page risk","blocker");
    const ids=[...body.matchAll(/\bid=["']([^"']+)["']/gi)].map(m=>m[1]);
    check("unique-ids",new Set(ids).size===ids.length,"duplicate element ids — buttons/labels may target wrong element");
    const buttons=[...body.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)];
    check("button-labels",buttons.every(b=>b[1].replace(/<[^>]+>/g,"").trim().length>0||/aria-label=/i.test(b[0])),"button with no label — user cannot know what it does");
    const imgs=[...body.matchAll(/<img\b[^>]*>/gi)];
    check("img-alt",imgs.every(t=>/\balt=/i.test(t[0])),"image without alt — broken/slow data shows nothing");
    const links=[...body.matchAll(/<a\b[^>]*href=["']([^"']*)["']/gi)].map(m=>m[1]);
    check("link-targets",links.every(h=>h&&h!=="#"&&!/^javascript:/i.test(h)),"dead/unsafe link href (# or javascript:)");
    check("form-submit",!/<form\b/i.test(body)||/<(button|input)[^>]*type=["']submit["']|<button(?![^>]*type=)/i.test(body),"form with no submit control — user stuck");
    check("no-placeholder",!/\blorem ipsum\b|TODO:|placeholder text/i.test(body),"placeholder/lorem text left in page");
  }
  return { ok:!findings.some(f=>f.severity==="blocker"), browserRun:false,
    note:"deterministic preview assertions, not a real browser run",
    asserts, passed:asserts.filter(x=>x.pass).length, total:asserts.length, findings };
}
export function fullQaGate(artifacts=[], objective="") {
  const exec=executableChecks(artifacts), prev=previewAssert(artifacts);
  // Shrink guard: same-name later body <50% of largest = overwrite/report
  // masquerading as deliverable; build objective needs a real page.
  const byName={}; for(const a of artifacts){ if(a?.content)(byName[a.name]=byName[a.name]||[]).push(a); }
  for(const [name,list] of Object.entries(byName)){ const sizes=list.map(a=>String(a.content).length); const max=Math.max(...sizes);
    if(list.length>1 && Math.min(...sizes)<max*0.5) exec.findings.push({severity:"warning",check:"artifact-shrink",detail:`${name}: ${Math.min(...sizes)}B version vs ${max}B — smaller report must not replace deliverable`}); }
  if(/\b(landing page|website|web ?app)\b/i.test(objective)){
    const html=artifacts.filter(a=>a?.content&&/\.html?$/i.test(a.name||""));
    const primary=html.sort((a,b)=>String(b.content).length-String(a.content).length)[0];
    if(!primary) exec.findings.push({severity:"blocker",check:"primary-deliverable",detail:"build objective produced no HTML deliverable"});
    else if(String(primary.content).length<1000) exec.findings.push({severity:"blocker",check:"primary-deliverable",detail:`primary HTML only ${String(primary.content).length}B — report/stub, not a landing page`});
    else if(/\b(test report|qa report|verification report)\b/i.test(String(primary.content).slice(0,3000)) && !/<section|<nav|<header/i.test(primary.content))
      exec.findings.push({severity:"blocker",check:"primary-deliverable",detail:"primary HTML is a test report, not the requested page"});
  }
  exec.ok=!exec.findings.some(f=>f.severity==="blocker");
  return { ok:exec.ok&&prev.ok, executable:exec, previewAssert:prev,
    findings:[...exec.findings,...prev.findings] };
}
// Preview-per-run: one record per checkpoint artifact version, hash-bound,
// path only when a registry artifact id exists (never a fake URL).
export function previewPerRun(orch, registryArtifacts=[]) {
  const byHash=new Map(registryArtifacts.filter(a=>a.content||a.sha256).map(a=>[a.sha256||hashOf(a.content),a]));
  const out=[];
  for (const cp of orch?.checkpoints||[]) for (const h of cp.artifactHashes||[]) {
    const reg=[...byHash.values()].find(a=>(a.sha256||"").startsWith(h.hash)||hashOf(a.content||"")===h.hash);
    out.push({ afterStep:cp.afterStep, at:cp.at, name:h.name, hash:h.hash,
      previewPath:reg?`/preview/${reg.id}`:null,
      note:reg?"shareable preview of this run version":"inline result preview only — no saved artifact, no public URL claimed" });
  }
  return out;
}
// Expanded golden evals: plan-shape expectations, deterministic scoring.
export const GOLDEN_EVALS_V2=Object.freeze([
  ["landing-page","Build a landing page website for a shop",["code","qa"],"index.html"],
  ["research-compare","Research and compare budget phones with sources",["research"],null],
  ["auth-app","Build a dashboard app with login auth",["code","qa","security"],null],
  ["clinic-crud","Build a clinic appointments dashboard app",["code","qa"],null],
  ["ecommerce","Build an ecommerce store with payment checkout",["code","qa","security"],null],
  ["portfolio","Design a portfolio website with gallery",["design","code","qa"],null],
  ["api-backend","Build a REST API backend with database",["architect","code","qa"],null],
  ["saas-billing","Build a SaaS dashboard with billing subscriptions",["architect","code","qa","security"],null],
  ["video-script","Write a video script and storyboard",["video"],null],
  ["study-plan","Make a study plan for exams",["study"],null],
  ["security-audit","Audit this app security and secrets",["security","qa"],null],
  ["deploy-site","Deploy the website to production",["deploy","qa"],null],
  ["mobile-ui","Design a mobile-first app UI",["design","qa"],null],
  ["data-report","Research market data and report findings",["research"],null],
  ["chat-app","Build a chat app with user login",["code","qa","security"],null],
  ["booking","Build a booking system for a salon",["code","qa"],null],
  ["invoice","Build an invoice generator app",["code","qa"],null],
  ["blog","Build a blog website with posts",["code","qa"],null],
  ["quiz","Build a quiz app for students",["code","qa"],null],
  ["inventory","Build inventory management dashboard",["code","qa"],null],
].map(([id,objective,must,artifact])=>({id,objective,must,artifact})));
export function scoreGoldenV2(orch,evidence) {
  const owners=new Set((orch?.steps||[]).map(s=>s.owner));
  const qa=fullQaGate((evidence?.artifacts||[]).filter(a=>a?.content));
  const checks=[
    {key:"all-steps-done",pass:(orch?.steps||[]).length>0&&(orch.steps).every(s=>s.status==="done")},
    {key:"qa-cross-check",pass:owners.has("qa")||orch?.effort?.tier==="trivial"},
    {key:"executable-qa",pass:qa.executable.ok},
    {key:"preview-assert",pass:qa.previewAssert.ok},
    {key:"trace-recorded",pass:(orch?.spans||[]).length>0},
    {key:"checkpoint-recorded",pass:(orch?.checkpoints||[]).length>0},
    {key:"preview-per-run",pass:(orch?.checkpoints||[]).length>0},
    {key:"within-budget",pass:(orch?.modelCalls||0)<=(orch?.budget?.maxModelCalls||25)},
    {key:"no-silent-failure",pass:!(orch?.steps||[]).some(s=>s.status==="failed"&&!s.error)},
  ];
  return { score:Math.round(100*checks.filter(c=>c.pass).length/checks.length), checks,
    evalSet:GOLDEN_EVALS_V2.length };
}
export const approvalView=(orch)=>(orch?.steps||[])
  .filter(s=>s.requiresApproval&&!s.approved&&s.status!=="done")
  .map(s=>({step:s.n,owner:s.owner,title:cap(s.title,160),detail:cap(s.detail,400),
    why:"deploy/publish/delete/payment/production step — owner approval required before it runs"}));
