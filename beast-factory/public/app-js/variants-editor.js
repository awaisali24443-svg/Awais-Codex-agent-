// 3-variant picker + deterministic editor UI (P1). Injected under the
// publish box in the preview modal. Applying anything saves a new
// version instantly — no model call, no credits.
import { $, esc } from "./state.js";
import { act, api, toast } from "./api.js";

export function renderVariantsEditor(id) {
  let el = $("#previewVariantsBox");
  if (!el) { el = document.createElement("div"); el.id = "previewVariantsBox"; el.className = "preview-deploy"; $("#previewPublishBox")?.after(el); }
  if (!id) { el.innerHTML = ""; return; }
  el.innerHTML = `<button type="button" id="veLoad" class="small-btn">🎨 3 design variants + editor (free, instant)</button><div id="veBody"></div>`;
  $("#veLoad").onclick = () => act(async () => {
    const r = await api(`/api/artifacts/${encodeURIComponent(id)}/variants`);
    const apply = (payload, label) => act(async () => {
      await api(`/api/artifacts/${encodeURIComponent(id)}/editor`, { method: "POST", body: JSON.stringify(payload) });
      toast(`✓ ${label} saved as new version — reopen preview to see it.`);
    });
    $("#veBody").innerHTML =
      r.variants.map((v) => `<div class="record-row"><span style="display:inline-block;width:14px;height:14px;border-radius:4px;background:${esc(v.palette.accent)}"></span>
        <strong>${esc(v.name)}</strong> <small>${esc(v.note)} · ${esc(v.font)} · ${esc(v.density)}</small>
        <button type="button" class="small-btn" data-variant="${esc(v.id)}">Use this</button></div>`).join("") +
      `<div class="edit-row"><label>Font <select id="veFont"><option>sans</option><option>serif</option><option>mono-labels</option></select></label>
       <label>Density <select id="veDensity"><option>comfortable</option><option>compact</option><option>spacious</option></select></label>
       <label>Accent <input id="veAccent" type="color" value="#2563eb"></label>
       <button type="button" id="veApply" class="small-btn">Apply editor → new version</button></div>` +
      (r.sections.length ? `<div><small>Hide sections:</small> ${r.sections.map((s) =>
        `<label><input type="checkbox" class="veOff" value="${esc(s)}"> ${esc(s)}</label>`).join(" ")}</div>` : "");
    el.querySelectorAll("[data-variant]").forEach((b) => b.onclick = () =>
      apply({ variantId: b.dataset.variant, sectionsOff: [...el.querySelectorAll(".veOff:checked")].map((c) => c.value) }, "Variant"));
    $("#veApply").onclick = () => apply({ font: $("#veFont").value, density: $("#veDensity").value,
      palette: { accent: $("#veAccent").value },
      sectionsOff: [...el.querySelectorAll(".veOff:checked")].map((c) => c.value) }, "Editor");
  });
}
