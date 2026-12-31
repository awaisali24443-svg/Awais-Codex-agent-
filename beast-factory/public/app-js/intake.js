// Awais Codex — guided business intake checklist (P0 UI research):
// real photos/menu/hours/reviews/logo/reference are the top UI-quality
// lever. Panel sits under the composer; "Add intake to task" appends a
// structured block to the objective so generation uses real facts
// verbatim instead of inventing them. Mirrors modules/templates/intake.js.
import { $, esc } from "./state.js";

const ITEMS = [
  ["photos", "5+ real photos", "Storefront, interior, owner or team, hero product, menu board"],
  ["menu", "Menu or services with prices", "Exact names and prices (for a clinic: services and fees)"],
  ["hours", "Opening hours and address", "Hours for each day, plus area or a nearby landmark"],
  ["phone", "Phone and WhatsApp number", "The number customers call or message"],
  ["reviews", "Real reviews", "Screenshot or link, rating, and source — never invented"],
  ["brand", "Logo and brand colors", "Your logo, or a photo of your signage"],
  ["reference", "One reference site you love", "Link or screenshot — the feel you want, not a copy"],
];
const KEY = "waisIntakeChecked";
const checked = () => { try { return new Set(JSON.parse(localStorage.getItem(KEY) || "[]")); } catch { return new Set(); } };

function mount() {
  const form = $("#missionForm"), objective = $("#missionObjective");
  if (!form || !objective || $("#intakePanel")) return;
  const done = checked();
  const panel = document.createElement("details");
  panel.id = "intakePanel"; panel.className = "advanced intake-panel";
  panel.innerHTML = `<summary>Business website? Add real details <span class="badge">${done.size}/${ITEMS.length} ready</span></summary>
    <p class="muted">Real photos, prices, hours, and reviews make the result feel like your business. Tick what you have, then add the details to your task and fill them in.</p>
    <div role="group" aria-label="Business details checklist">
    ${ITEMS.map(([id, label, hint]) => `<label class="intake-item"><input type="checkbox" data-intake="${id}"${done.has(id) ? " checked" : ""}> <span><strong>${esc(label)}</strong><br><span class="muted">${esc(hint)}</span></span></label>`).join("")}
    </div>
    <button type="button" class="primary small" id="intakeAddBtn">Add details to my task</button>`;
  form.appendChild(panel);
  panel.addEventListener("change", (e) => {
    const box = e.target.closest("[data-intake]"); if (!box) return;
    const set = checked(); box.checked ? set.add(box.dataset.intake) : set.delete(box.dataset.intake);
    try { localStorage.setItem(KEY, JSON.stringify([...set])); } catch {}
    panel.querySelector("summary").innerHTML = `Business website? Add real details <span class="badge">${set.size}/${ITEMS.length} ready</span>`;
  });
  panel.querySelector("#intakeAddBtn").addEventListener("click", () => {
    if (objective.value.includes("Business intake")) { objective.focus(); return; }
    const block = ["", "— Business intake (fill what you have) —",
      ...ITEMS.map(([, label]) => `${label}: `)].join("\n");
    objective.value = (objective.value.trim() ? objective.value.trimEnd() + "\n" : "") + block;
    objective.dispatchEvent(new Event("input", { bubbles: true }));
    objective.focus();
  });
}
mount();
export { ITEMS as INTAKE_ITEMS };
