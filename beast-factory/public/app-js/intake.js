// WAIS Studio — guided business intake checklist (P0 UI research):
// real photos/menu/hours/reviews/logo/reference are the top UI-quality
// lever. Panel sits under the composer; "Add intake to task" appends a
// structured block to the objective so generation uses real facts
// verbatim instead of inventing them. Mirrors modules/templates/intake.js.
import { $, esc } from "./state.js";

const ITEMS = [
  ["photos", "5+ real photos", "storefront, interior, owner/team, hero product, menu board"],
  ["menu", "Menu / services with prices", "exact names + prices (clinic: services + fees)"],
  ["hours", "Opening hours + address", "per-day hours, area/landmark"],
  ["phone", "Phone + WhatsApp number", "number customers call/message"],
  ["reviews", "Real reviews", "screenshot/link + rating + source — never invented"],
  ["brand", "Logo + brand colors", "logo or signage photo"],
  ["reference", "One reference site you love", "link/screenshot — feel like this, not a copy"],
];
const KEY = "waisIntakeChecked";
const checked = () => { try { return new Set(JSON.parse(localStorage.getItem(KEY) || "[]")); } catch { return new Set(); } };

function mount() {
  const form = $("#missionForm"), objective = $("#missionObjective");
  if (!form || !objective || $("#intakePanel")) return;
  const done = checked();
  const panel = document.createElement("details");
  panel.id = "intakePanel"; panel.className = "advanced intake-panel";
  panel.innerHTML = `<summary>Business website? Add real data for best UI (${done.size}/${ITEMS.length} ready)</summary>
    <p class="muted">Real photos, prices, hours and reviews beat any design trick. Tick what you have, then add the intake block and fill it in.</p>
    ${ITEMS.map(([id, label, hint]) => `<label class="intake-item"><input type="checkbox" data-intake="${id}"${done.has(id) ? " checked" : ""}> <strong>${esc(label)}</strong> <span class="muted">— ${esc(hint)}</span></label>`).join("")}
    <button type="button" class="small-btn" id="intakeAddBtn">Add intake block to task</button>`;
  form.appendChild(panel);
  panel.addEventListener("change", (e) => {
    const box = e.target.closest("[data-intake]"); if (!box) return;
    const set = checked(); box.checked ? set.add(box.dataset.intake) : set.delete(box.dataset.intake);
    try { localStorage.setItem(KEY, JSON.stringify([...set])); } catch {}
    panel.querySelector("summary").textContent = `Business website? Add real data for best UI (${set.size}/${ITEMS.length} ready)`;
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
