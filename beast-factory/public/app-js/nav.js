// Awais Codex — section nav (Studio/Projects/Settings) + legacy hash routing.
import { $, canonicalizeHash, current, setCurrentFactory, state } from "./state.js";
import { restoreDraft, saveDraft } from "./composer.js";
import { render } from "./render.js";

function goFactory(slug) {
  setActiveTab("work"); // any legacy specialist link opens Studio
  setCurrentFactory(slug); canonicalizeHash(current); if (state) render();
}
window.addEventListener("hashchange", () => {
  const slug = "main-office"; // legacy #/factory/* -> Studio
  setCurrentFactory(slug);
  canonicalizeHash(slug);
  setActiveTab("work");
  if (state) render();
});
setCurrentFactory("main-office");
canonicalizeHash(current); // initial load: bare "/" -> #/factory/main-office
let activeTab = "work";
let draftRestored = false; // boot guard: textarea starts empty, so saving before the first restore would delete the stored draft
// Hero heading/subtitle/chips follow the open section.
const SECTION_CONTEXT = {
  work: { heading: "What should Awais Codex do?", tagline: "Write your task — Awais Codex completes it.", chips: true },
  projects: { heading: "Client projects", tagline: "Every client project, from intake to handover.", chips: false },
  setup: { heading: "Settings", tagline: "API keys for Awais Codex and each agent — stored encrypted.", chips: false },
};
function greeting() {
  const h = Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hour12: false, timeZone: "Asia/Karachi" }).format(new Date()));
  return h < 5 ? "Good night" : h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : h < 21 ? "Good evening" : "Good night";
}
function applySectionContext() {
  const ctx = SECTION_CONTEXT[activeTab] || SECTION_CONTEXT.work;
  const h = $("#factoryName"); if (h) h.textContent = activeTab === "work" ? `${greeting()}, Awais — what should Awais Codex do?` : ctx.heading;
  const t = $("#heroTagline"); if (t) t.textContent = ctx.tagline;
  const chips = $("#starterRow"); if (chips) chips.classList.toggle("hidden", !ctx.chips);
}
function setActiveTab(tab) {
  if (draftRestored) saveDraft(); // composer draft survives navigation; never save (and delete) before first restore
  activeTab = ["work", "projects", "setup"].includes(tab) ? tab : "work";
  document.querySelectorAll("[data-panel]").forEach((el) => el.classList.toggle("hidden", el.dataset.panel !== activeTab));
  document.querySelectorAll("#mobileNav [data-tab]").forEach((b) => {
    b.setAttribute("aria-selected", String(b.dataset.tab === activeTab));
    b.classList.toggle("active", b.dataset.tab === activeTab);
  });
  applySectionContext();
  if (activeTab === "work") { restoreDraft(current); draftRestored = true; }
  // render() now builds only the active panel (hidden panels were rebuilt
  // on every 2s thinking poll); switching must paint the newly shown one.
  if (state) render();
}
document.querySelectorAll("#mobileNav [data-tab]").forEach((b) => b.onclick = () => setActiveTab(b.dataset.tab));
const closeDrawer = () => {}; // no drawer on the clean front; legacy calls stay safe
setActiveTab("work");

export { activeTab, applySectionContext, closeDrawer, goFactory, setActiveTab };
