// 3-variant picker + deterministic editor UI (P1). Injected under the
// publish box in the preview modal. Applying anything saves a new
// version instantly — no model call, no credits.
//
// Race guard (H8): every render bumps variantsGen; the variants fetch
// and apply completions may only write to the modal while their
// captured {id, gen} is still current, and each Load click supersedes
// the previous one (loadSeq). A slow reply for artifact A can never
// render A's variants (with Use buttons wired to A) into B's modal.
import { $, esc } from "./state.js";
import { act, actionKey, api, clearActionKey, submitOnce, toast } from "./api.js";
import { invalidatePublish } from "./publish.js";

let variantsGen = 0;
let loadSeq = 0;
const safeAccent = (c) => /^#[0-9a-f]{3,8}$/i.test(String(c || "")) ? c : "#A3E635"; // esc() alone can't stop CSS declaration injection

export function renderVariantsEditor(id) {
  const gen = ++variantsGen;
  let el = $("#previewVariantsBox");
  if (!el) { el = document.createElement("div"); el.id = "previewVariantsBox"; el.className = "preview-deploy"; $("#previewPublishBox")?.after(el); }
  if (!id) { el.innerHTML = ""; return; }
  const isCurrent = () => gen === variantsGen;
  el.innerHTML = `<button type="button" id="veLoad" class="small-btn" aria-expanded="false" aria-controls="veBody">3 design variants + editor — free, instant</button><div id="veBody"></div>`;
  const loadBtn = $("#veLoad");
  if (loadBtn) loadBtn.onclick = (e) => {
    const seq = ++loadSeq;
    return act(async () => {
      const r = await api(`/api/artifacts/${encodeURIComponent(id)}/variants`);
      if (!isCurrent() || seq !== loadSeq) return; // switched/re-clicked: drop A's variants
      const body = $("#veBody"); if (!body) return;
      loadBtn.setAttribute("aria-expanded", "true");
      const apply = (payload, label, btn) => {
        if (!isCurrent()) return; // stale button from a superseded render
        return act(() => submitOnce(`editor:${id}`, async () => {
          // Single pending-key path (api.js): same payload retry reuses
          // the key (server /editor claim replays), changed payload is
          // a new logical action, success clears it.
          let h = 0; const ps = JSON.stringify(payload);
          for (let i = 0; i < ps.length; i++) h = (h * 31 + ps.charCodeAt(i)) | 0;
          const scope = `editor:${id}:${(h >>> 0).toString(36)}`;
          await api(`/api/artifacts/${encodeURIComponent(id)}/editor`,
            { method: "POST", body: JSON.stringify({ ...payload, idempotencyKey: actionKey(scope) }) });
          clearActionKey(scope); // success only: failure keeps key for deduped retry
          toast(`${label} saved as a new version — reopen the preview to see it.`);
          if (!isCurrent()) return; // switched meanwhile: never touch B's modal
          // The preview + publish box now describe the old version:
          // strip publish actions and the editor so nothing acts on it.
          invalidatePublish(id, "A new version was just saved — close and reopen the preview to publish or edit the latest version.");
          el.innerHTML = '<p class="muted" role="status">New version saved. Close and reopen the preview to see it.</p>';
        }), null, btn);
      };
      const sections = r.sections || [];
      body.innerHTML =
        `<p class="muted">Pick a variant, or tweak it yourself below. Every apply saves a new version instantly — no credits used.</p>
       <p class="brand-eyebrow">Design variants</p>` +
        (r.variants || []).map((v) => `<div class="artifact-row"><span aria-hidden="true" style="flex:none;width:16px;height:16px;border-radius:5px;border:1px solid var(--line);background:${safeAccent(v.palette?.accent)}"></span>
        <span class="artifact-name"><strong>${esc(v.name)}</strong><br><small class="muted">${esc(v.note)} · ${esc(v.font)} · ${esc(v.density)}</small></span>
        <button type="button" class="small-btn" data-variant="${esc(v.id)}" aria-label="Use the ${esc(v.name)} variant">Use this</button></div>`).join("") +
        `<p class="brand-eyebrow">Editor</p>
       <div class="voice-row"><label class="field-label" style="flex:1 1 130px;margin:0">Font <select id="veFont"><option value="sans">Sans</option><option value="serif">Serif</option><option value="mono-labels">Mono labels</option></select></label>
       <label class="field-label" style="flex:1 1 130px;margin:0">Density <select id="veDensity"><option value="comfortable">Comfortable</option><option value="compact">Compact</option><option value="spacious">Spacious</option></select></label>
       <label class="field-label" style="flex:1 1 110px;margin:0">Accent <input id="veAccent" type="color" value="#A3E635" aria-label="Accent colour"></label></div>
       <div class="voice-row"><button type="button" id="veApply" class="primary small">Apply editor — save new version</button></div>` +
        (sections.length ? `<p class="brand-eyebrow">Hide sections</p><div>${sections.map((s) =>
          `<label class="intake-item"><input type="checkbox" class="veOff" value="${esc(s)}"> <span>${esc(s)}</span></label>`).join("")}</div>` : "");
      el.querySelectorAll("[data-variant]").forEach((b) => b.onclick = () =>
        apply({ variantId: b.dataset.variant, sectionsOff: [...el.querySelectorAll(".veOff:checked")].map((c) => c.value) }, "Variant", b));
      const applyBtn = $("#veApply");
      if (applyBtn) applyBtn.onclick = (ev) => apply({ font: $("#veFont")?.value, density: $("#veDensity")?.value,
        palette: { accent: $("#veAccent")?.value },
        sectionsOff: [...el.querySelectorAll(".veOff:checked")].map((c) => c.value) }, "Editor", ev.currentTarget);
    }, null, e.currentTarget);
  };
}
