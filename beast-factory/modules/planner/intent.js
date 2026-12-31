// Intent router + fuzzy brief (split from backend.js; backend.js re-exports).
import { isBuildRequest } from "./prompt.js";
import { leadFactoryFor } from "./validate.js";
// ---- intent router + fuzzy brief handling (sprint P4) ---------------------
// build -> Code, research -> Research, planning -> PRD (architect),
// design/video/study/security/deploy/qa by keyword, else Main Office.
export function classifyIntent(objective) {
  const t = String(objective || "");
  if (isBuildRequest(t)) return { intent: "build", lead: "code", deliverable: "working artifact (real file bodies)" };
  if (/\b(prd|product requirements|spec document|roadmap|plan for|planning)\b/i.test(t))
    return { intent: "planning", lead: "architect", deliverable: "PRD / plan document" };
  if (/\b(research|compare|comparison|investigate|find out|sources?|which is better|market)\b/i.test(t))
    return { intent: "research", lead: "research", deliverable: "sourced research report" };
  const lead = leadFactoryFor(t, [], null);
  return { intent: lead === "main-office" ? "general" : lead, lead,
    deliverable: lead === "main-office" ? "completed task with evidence" : `${lead} deliverable` };
}
// Fuzzy brief: at most 3 clarifying questions, then proceed on stated
// assumptions — never block forever on questions.
export function clarifyBrief(objective) {
  const t = String(objective || "").trim();
  const questions = [], assumptions = [];
  if (t.length < 40) { questions.push("What exactly should the final result be?"); assumptions.push("Deliver the most direct interpretation of the brief."); }
  if (isBuildRequest(t) && !/\b(for|audience|users?|customers?|client)\b/i.test(t)) {
    questions.push("Who is it for?"); assumptions.push("Built for a general user, mobile-first."); }
  if (!/\b(urdu|english|language)\b/i.test(t) && /\b(website|app|page|content|post)\b/i.test(t)) {
    questions.push("Which language: Urdu, English, or both?"); assumptions.push("English UI unless the brief implies otherwise."); }
  if (!/\b(budget|price|free|paid|rs\.?|pkr|\$)\b/i.test(t) && /\b(shop|store|sell|buy|business)\b/i.test(t)) {
    questions.push("Any budget or price limits?"); assumptions.push("Free/low-cost route, prices marked demo until confirmed."); }
  return { fuzzy: questions.length > 0, questions: questions.slice(0, 3), assumptions: assumptions.slice(0, 3),
    proceed: true, note: "Max 3 questions; work proceeds on the stated assumptions if unanswered." };
}
export const STANDARD_BRIEFS = Object.freeze([
  { name: "landing-page", objective: "Build a landing page website for a tailoring shop with services, prices and WhatsApp order button" },
  { name: "research-compare", objective: "Research and compare the best budget phones in Pakistan with sources" },
  { name: "prd", objective: "Write a PRD and roadmap plan for a clinic appointment app" },
  { name: "fuzzy-build", objective: "Make an app" },
  { name: "design-poster", objective: "Design a poster layout for a school expo" },
]);
