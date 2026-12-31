// Better round (2026-12-30 Awais: "or bhi better banao").
// Preview assert gate (deterministic app-testing without a browser:
// structure/interaction/a11y assertions a real user would hit first),
// preview-per-run records, expanded golden evals. Honest: this is NOT a
// real browser run — no JS execution, no layout; labelled as such.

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
    const anchors=links.filter(h=>h.startsWith("#")&&h.length>1).map(h=>h.slice(1));
    check("anchor-targets",anchors.every(id=>ids.includes(id)),"in-page link points to a missing section id — tap does nothing");
    check("meta-description",/<meta[^>]+name=["']description["'][^>]+content=["'][^"']{10,}["']/i.test(body),"no meta description — search/share preview weak");
    check("no-placeholder",!/\blorem ipsum\b|TODO:|placeholder text/i.test(body),"placeholder/lorem text left in page");
  }
  return { ok:!findings.some(f=>f.severity==="blocker"), browserRun:false,
    note:"deterministic preview assertions, not a real browser run",
    asserts, passed:asserts.filter(x=>x.pass).length, total:asserts.length, findings };
}
