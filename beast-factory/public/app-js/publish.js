// Publish / unpublish / edit-by-prompt UI (Lovable core flow).
// Injects its controls into the preview modal + artifact rows via
// delegation, so no other module needs publish markup. One click
// Publish -> shareable stable link (copy button); Edit prompt ->
// new version mission, old version stays in the version history.
import { $, esc, safeUrl } from "./state.js";
import { act, api, toast } from "./api.js";

let current = null; // {id, publish} artifact shown in the modal
const key = (scope) => `${scope}:${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

function box() {
  let el = $("#previewPublishBox");
  if (!el) {
    el = document.createElement("div");
    el.id = "previewPublishBox"; el.className = "preview-deploy";
    $("#previewDeployBox")?.after(el);
  }
  return el;
}
export function renderPublish(id, publish) {
  current = id ? { id, publish: publish || { published: false } } : null;
  const el = box(); if (!el) return;
  if (!id) { el.innerHTML = ""; return; }
  const p = current.publish;
  el.innerHTML = p.published
    ? `<strong>🌐 Published v${esc(p.version || "")}</strong> — anyone with this link can open it:<br>
       <a href="${safeUrl(p.stableUrl)}" target="_blank" rel="noopener">${esc(p.stableUrl)}</a>
       <button type="button" id="pubCopy" class="small-btn">Copy link</button>
       <button type="button" id="pubUnpublish" class="small-btn">Unpublish</button>`
    : `<button type="button" id="pubPublish" class="small-btn primary">🌐 Publish — get shareable link</button>
       <small>Publishing makes this version public at a stable link. Unpublished work stays login-gated.</small>`;
  el.innerHTML += `<div class="records-row"><button type="button" id="pubRecords" class="small-btn">📥 Records (orders / appointments / messages)</button><div id="pubRecordsList"></div></div>`;
  el.innerHTML += `<div class="edit-row"><input id="pubEditPrompt" type="text" maxlength="2000"
      placeholder="Edit by prompt — e.g. make the hero green, add prices in PKR" aria-label="Edit prompt">
    <button type="button" id="pubEdit" class="small-btn">✏️ Edit → new version</button></div>`;
  const post = (sub, bodyObj, done) => act(async () => {
    const r = await api(`/api/artifacts/${encodeURIComponent(id)}/${sub}`,
      { method: "POST", body: JSON.stringify({ idempotencyKey: key(`${sub}:${id}`), ...bodyObj }) });
    done(r);
  });
  $("#pubPublish") && ($("#pubPublish").onclick = () =>
    post("publish", {}, (r) => { renderPublish(id, r.publish); toast("Published — shareable link ready."); }));
  $("#pubUnpublish") && ($("#pubUnpublish").onclick = () =>
    post("unpublish", {}, (r) => { renderPublish(id, r.publish); toast("Unpublished — link is login-gated again."); }));
  $("#pubCopy") && ($("#pubCopy").onclick = async () => {
    try { await navigator.clipboard.writeText(p.stableUrl); toast("✓ Link copied."); }
    catch { toast(p.stableUrl); }
  });
  // Owner records dashboard (login-gated API): full fields incl.
  // phone/email, status cycle new->seen->done, delete. All escaped.
  const loadRecords = () => act(async () => {
    const r = await api(`/api/artifacts/${encodeURIComponent(id)}/records`);
    const list = $("#pubRecordsList"); if (!list) return;
    if (!r.records.length) { list.innerHTML = "<small>Abhi koi record nahi — published page ke form se jo aayega, yahan dikhega.</small>"; return; }
    list.innerHTML = r.records.map((rec) => `<div class="record-row">
      <strong>${esc(rec.collection)}</strong> · ${esc(rec.status)} · ${esc(String(rec.createdAt || "").slice(0, 16).replace("T", " "))}
      <br>${Object.entries(rec.data || {}).map(([k, v]) => `${esc(k)}: ${esc(v)}`).join(" · ")}
      <button type="button" class="small-btn" data-rec-status="${esc(rec.id)}" data-next="${rec.status === "new" ? "seen" : "done"}">${rec.status === "new" ? "Seen" : "Done"}</button>
      <button type="button" class="small-btn" data-rec-del="${esc(rec.id)}">Delete</button></div>`).join("");
    list.querySelectorAll("[data-rec-del]").forEach((b) => b.onclick = () => act(async () => {
      await api(`/api/artifacts/${encodeURIComponent(id)}/records/${encodeURIComponent(b.dataset.recDel)}`, { method: "DELETE" });
      toast("Record delete ho gaya."); loadRecords();
    }));
    list.querySelectorAll("[data-rec-status]").forEach((b) => b.onclick = () => act(async () => {
      await api(`/api/artifacts/${encodeURIComponent(id)}/records/${encodeURIComponent(b.dataset.recStatus)}`,
        { method: "PATCH", body: JSON.stringify({ status: b.dataset.next }) });
      loadRecords();
    }));
  });
  $("#pubRecords").onclick = loadRecords;
  $("#pubEdit").onclick = () => {
    const prompt = $("#pubEditPrompt").value.trim();
    if (!prompt) return toast("Pehle batao kya change karna hai — edit prompt likho.");
    post("edit", { prompt }, () => toast("Edit mission started — naya version history mein aayega, purana mehfooz rahega."));
  };
}
// Artifact-row Publish button (one click, no modal needed).
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-art-publish]");
  if (!b) return;
  const id = b.dataset.artPublish;
  act(async () => {
    const r = await api(`/api/artifacts/${encodeURIComponent(id)}/publish`,
      { method: "POST", body: JSON.stringify({ idempotencyKey: key(`publish:${id}`) }) });
    toast(`Published: ${r.publish.stableUrl}`);
    if (current?.id === id) renderPublish(id, r.publish);
  }, null, b);
});
