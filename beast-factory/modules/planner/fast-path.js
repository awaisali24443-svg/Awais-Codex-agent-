// Simple one-page fast path (speed slice): a single-page business site
// (landing/menu/services/contact/order form) does not need separate
// design + polish model calls — Code builds it designed, in one pass,
// then QA verifies. Anything with real app logic stays on the full plan.
import { isBuildRequest } from "./prompt.js";

const COMPLEX = /\b(dashboard|saas|e-?commerce|shop|store|login|log ?in|auth\w*|payment|checkout|database|multi-?page|cms|admin|api|real-?time|chat|game|crud|inventory|user accounts?|booking system|appointment system)\b/i;
const ONE_PAGE = /\b(one-?page|landing page|website|web ?site|web ?page|homepage|site)\b/i;

export function isSimpleOnePageBuild(objective = "") {
  const t = String(objective || "");
  if (COMPLEX.test(t)) return false;
  return ONE_PAGE.test(t) && (isBuildRequest(t) || /\b(build|create|make|design|develop)\b/i.test(t));
}
