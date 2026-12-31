// P2 motion pack + reference extraction contract.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MOTION_PROFILES, motionProfileFor, motionTokens, motionCss, motionJs,
  formatMotionGuidance, detectReference, validateReferenceNotes,
  formatReferenceGuidance, selectDesign, formatDesignGuidance, intakeGuidance }
  from "../modules/templates/backend.js";

test("motion profiles: calm trust categories, premium briefs, standard default", () => {
  assert.deepEqual(Object.keys(MOTION_PROFILES), ["calm", "standard", "premium"]);
  for (const c of ["clinic", "legal", "dashboard-crud"])
    assert.equal(motionProfileFor(c, "premium cinematic 3d"), "calm", c);
  assert.equal(motionProfileFor("agency", "cinematic scroll site"), "premium");
  assert.equal(motionProfileFor("bakery", "bakery website"), "standard");
  assert.equal(motionTokens("calm").intro, 0);
  assert.ok(motionTokens("premium").reveal > motionTokens("standard").reveal);
  assert.equal(motionTokens("bogus"), MOTION_PROFILES.standard);
});

test("motion css/js: tokens, transform-only, reduced-motion static, guards", () => {
  const css = motionCss("premium");
  for (const v of ["--m-intro:1200ms", "--m-reveal:720ms", "--m-stagger:90ms", "--m-hover:220ms", "--m-scene:900ms"])
    assert.ok(css.includes(v), v);
  assert.match(css, /prefers-reduced-motion:reduce/);
  assert.match(css, /\[data-reveal\]\{opacity:1/);
  assert.doesNotMatch(css, /transition:[^}]*\b(width|height|top|left)\b/);
  const js = motionJs();
  assert.match(js, /IntersectionObserver/);
  assert.match(js, /prefers-reduced-motion/);
  assert.match(js, /saveData/);
  assert.match(js, /requestAnimationFrame/);
  assert.match(js, /passive:true/);
  new Function(js); // syntax valid
});

test("motion guidance wired into selectDesign output", () => {
  const sel = selectDesign("premium cinematic agency website");
  assert.equal(sel.motion, "premium");
  const g = formatDesignGuidance(sel);
  assert.match(g, /MOTION PACK \(premium\)/);
  assert.match(g, /transform\/opacity only/);
  const clinic = formatDesignGuidance(selectDesign("dental clinic website"));
  assert.match(clinic, /MOTION PACK \(calm\)/);
  assert.match(clinic, /no parallax/);
  assert.match(formatMotionGuidance("bakery", ""), /MOTION PACK \(standard\)/);
});

test("reference detection + notes validation/sanitization", () => {
  assert.equal(detectReference("bakery website").hasReference, false);
  const link = detectReference("feel like this site https://example.com/x");
  assert.deepEqual([link.hasReference, link.sourceType], [true, "link"]);
  assert.equal(detectReference("see attached screenshot").sourceType, "screenshot");
  const ok = validateReferenceNotes({ sourceType: "screenshot",
    palette: ["#CF0D33", "red", "#FFFAF0"], type: "condensed <b>display</b>",
    layout: "split hero", sections: ["hero", "menu"] });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.notes.palette, ["#CF0D33", "#FFFAF0"]);
  assert.doesNotMatch(ok.notes.type, /[<>]/);
  const bad = validateReferenceNotes({ palette: ["red"] });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.length >= 2);
});

test("reference guidance: notes only, no asset copy, intake wiring", () => {
  assert.equal(formatReferenceGuidance("plain bakery website"), "");
  const g = formatReferenceGuidance("reference screenshot attached",
    { sourceType: "screenshot", palette: ["#CF0D33"], layout: "poster hero", motion: "slow reveal" });
  assert.match(g, /REFERENCE EXTRACTION/);
  assert.match(g, /NEVER copy/);
  assert.match(g, /#CF0D33/);
  assert.match(g, /poster hero/);
  // Non-local task still gets reference contract via intake; local gets it once.
  assert.match(intakeGuidance("saas landing, feel like this site https://example.com"), /REFERENCE EXTRACTION/);
  const local = intakeGuidance("coffee cafe, reference screenshot attached");
  assert.equal(local.match(/REFERENCE EXTRACTION/g).length, 1);
  assert.match(formatReferenceGuidance("reference screenshot", { palette: ["red"] }), /notes rejected/);
});
