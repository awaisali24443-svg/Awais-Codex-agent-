import { test } from "node:test";
import assert from "node:assert/strict";
import { COPY_SYSTEMS, copyForCategory, lintCopy, formatCopyGuidance, selectDesign, formatDesignGuidance } from "../modules/templates/backend.js";

test("copy systems cover all select categories with headline/cta/proof/faq", () => {
  for (const c of ["restaurant-cafe","bakery","clinic","salon","fitness","ecommerce","real-estate","education","legal","agency","home-services","dashboard-crud","booking","landing-saas"]) {
    const s = COPY_SYSTEMS[c]; assert.ok(s, c);
    assert.ok(s.headlines.length >= 2 && s.cta.primary && s.proof.length, c);
  }
  assert.equal(copyForCategory("unknown"), COPY_SYSTEMS["landing-saas"]);
  assert.match(formatCopyGuidance("clinic"), /NO FAKE CLAIMS/);
  assert.match(formatCopyGuidance("clinic"), /Book appointment/);
  assert.doesNotMatch(formatCopyGuidance("dashboard-crud"), /FAQ \(answer/);
});
test("lintCopy catches fake claims, allows supplied facts, clean copy passes", () => {
  assert.ok(lintCopy("The #1 best in town cafe, 5 star rating, 500+ happy customers!").length >= 3);
  assert.ok(lintCopy("Guaranteed cure, award-winning, limited time hurry").length >= 3);
  assert.equal(lintCopy("Fresh naan in Peshawar, open 8am-10pm, call to order").length, 0);
  assert.equal(lintCopy("10 years experience", ["10 years experience"]).length, 0);
});
test("wiring selectDesign copy + guidance", () => {
  const cafe = selectDesign("Noor Coffee cafe menu");
  assert.equal(cafe.copy.cta.primary, "Call to order");
  assert.match(formatDesignGuidance(cafe), /COPYWRITING SYSTEM \(restaurant-cafe\)/);
  assert.match(formatDesignGuidance(selectDesign("dental clinic")), /Banned for this vertical/);
});
