// Publish / unpublish / edit-by-prompt UI (Lovable core flow).
// Injects its controls into the preview modal + artifact rows via
// delegation, so no other module needs publish markup. One click
// Publish -> shareable stable link (copy button); Edit prompt ->
// new version mission, old version stays in the version history.
//
// Race guard (H8/M17): every render bumps renderGen and captures it in
// its closures. An async completion (records/versions fetch, publish,
// restore, delete…) may only write to the modal while its captured
// {id, gen} is still current — a response for artifact A resolving
// after the user switched to B (or closed/reopened) is dropped, so
// B's modal never shows A's data or buttons wired to A. publish=null
// means "metadata not loaded yet": a neutral loading state with NO
// actions, never a premature "unpublished" Publish button. A mutation
// result (publish/unpublish/restore/row-publish) marks the render
// mutated, so a slower metadata reply fetched before the mutation
// cannot overwrite the fresher publish state.
import { $, esc, safeUrl } from "./state.js";
import { act, actionKey, api, clearActionKey, submitOnce, toast } from "./api.js";

let current = null; // {id, publish|null(loading), gen, mutated} shown in the modal
let renderGen = 0;
let recordsSeq = 0, versionsSeq = 0; // per-list request sequence: latest click wins
const isCurrent = (id, gen) => current?.id === id && current.gen === gen;
// Idempotency keys: single pending-key store in api.js (actionKey
// reused while pending/failed, clearActionKey only on success).
const hash = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };

function box() {
  let el = $("#previewPublishBox");
  if (!el) {
    el = document.createElement("div");
    el.id = "previewPublishBox"; el.className = "preview-deploy";
    $("#previewDeployBox")?.after(el);
  }
  return el;
}
// A newer version now exists (variant/editor apply): the publish box
// still describes the OLD artifact id, so strip its actions instead of
// letting Publish publish the stale version. No-op if another artifact
// is showing by the time the apply resolves.
export function invalidatePublish(id, msg) {
  if (current?.id !== id) return;
  current = { id, publish: null, gen: ++renderGen, mutated: true };
  const el = box(); if (el) el.innerHTML = `<p class="muted" role="status">${esc(msg)}</p>`;
}
export function renderPublish(id, publish, opts = {}) {
  // Stale metadata must not overwrite a mutation result for this modal.
  if (opts.metadata && current?.id === id && current.mutated) return;
  const gen = ++renderGen;
  current = id ? { id, publish: publish ?? null, gen, mutated: Boolean(opts.mutation) } : null;
  const el = box(); if (!el) return;
  if (!id) { el.innerHTML = ""; return; }
  if (publish == null) { // loading / metadata error: no actions to mis-click
    el.innerHTML = `<p class="muted" role="status">${opts.error
      ? "Couldn't load publish status — close and reopen the preview to retry."
      : "Checking publish status…"}</p>`;
    return;
  }
  const p = publish;
  el.innerHTML = p.published === true
    ? `<span class="badge ok">Published · v${esc(p.version || "")}</span>
       <p class="muted">Anyone with this link can open it — no login needed.</p>
       <a href="${safeUrl(p.stableUrl)}" target="_blank" rel="noopener">${esc(p.stableUrl)} ↗</a>
       <div class="voice-row"><button type="button" id="pubCopy" class="primary small">Copy link</button>
       <button type="button" id="pubUnpublish" class="small-btn">Unpublish</button></div>`
    : `<div class="voice-row"><button type="button" id="pubPublish" class="primary small">Publish — get a shareable link</button></div>
       <p class="muted">Publishing makes this version public at a stable link. Private — publish to get a shareable link. Until then, it stays behind your login.</p>`;
  el.innerHTML += `<div class="versions-row"><button type="button" id="pubVersions" class="small-btn" aria-controls="pubVersionsList">Version history &amp; restore</button><div id="pubVersionsList"></div></div>`;
  el.innerHTML += `<div class="records-row"><button type="button" id="pubRecords" class="small-btn" aria-controls="pubRecordsList">Records — orders, appointments, messages</button><div id="pubRecordsList"></div></div>`;
  el.innerHTML += `<div class="edit-row pw-row"><input id="pubEditPrompt" type="text" maxlength="2000"
      placeholder="Describe an edit — e.g. make the hero green, add prices in PKR" aria-label="Describe an edit">
    <button type="button" id="pubEdit" class="small-btn">Edit as new version</button></div>
    <p class="muted">Edits create a new version. The current one stays in version history.</p>`;
  // submitOnce guard scope is coarser than the key scope: one edit per
  // artifact in flight even if the prompt is changed mid-flight, and
  // publish/unpublish/restore/row-publish mutually exclude (H13).
  const post = (sub, bodyObj, done, btn) => act(() => submitOnce(
    sub === "edit" ? `edit:${id}` : `publish-state:${id}`, async () => {
    const scope = sub === "edit" ? `edit:${id}:${hash(bodyObj.prompt || "")}` : `${sub}:${id}`;
    const r = await api(`/api/artifacts/${encodeURIComponent(id)}/${sub}`,
      { method: "POST", body: JSON.stringify({ idempotencyKey: actionKey(scope), ...bodyObj }) });
    clearActionKey(scope); // success only: failure keeps the key for deduped retry
    done(r); // done() guards its own modal writes with isCurrent(id, gen)
  }), null, btn);
  const pubBtn = $("#pubPublish");
  if (pubBtn) pubBtn.onclick = (e) => {
    if (!confirm("Publish this version? Anyone with the link can open it — no login needed.")) return;
    post("publish", {}, (r) => { if (isCurrent(id, gen)) renderPublish(id, r.publish, { mutation: true }); toast("Published — shareable link ready."); }, e.currentTarget); };
  const unpubBtn = $("#pubUnpublish");
  if (unpubBtn) unpubBtn.onclick = (e) => {
    if (!confirm("Unpublish? The shareable link stops working for visitors.")) return;
    post("unpublish", {}, (r) => { if (isCurrent(id, gen)) renderPublish(id, r.publish, { mutation: true }); toast("Unpublished — link is login-gated again."); }, e.currentTarget); };
  const copyBtn = $("#pubCopy");
  if (copyBtn) copyBtn.onclick = async () => {
    try { await navigator.clipboard.writeText(p.stableUrl); toast("Link copied."); }
    catch { toast(p.stableUrl); }
  };
  // Owner records dashboard (login-gated API): full fields incl.
  // phone/email, status cycle new->seen->done, delete. All escaped.
  const loadRecords = () => {
    if (!isCurrent(id, gen)) return; // stale closure (e.g. delete finishing after a switch)
    const seq = ++recordsSeq;
    return act(async () => {
      const r = await api(`/api/artifacts/${encodeURIComponent(id)}/records`);
      if (!isCurrent(id, gen) || seq !== recordsSeq) return; // switched/re-clicked: drop A's records
      const list = $("#pubRecordsList"); if (!list) return;
      if (!r.records?.length) { list.innerHTML = '<p class="muted" role="status">No records yet. Submissions from the published page\'s form will appear here.</p>'; return; }
      list.innerHTML = r.records.map((rec) => `<div class="record-row">
      <strong>${esc(rec.collection)}</strong> <span class="badge ${rec.status === "new" ? "warn" : rec.status === "done" ? "ok" : ""}">${esc(rec.status)}</span> <small>${esc(String(rec.createdAt || "").slice(0, 16).replace("T", " "))}</small>
      <br>${Object.entries(rec.data || {}).map(([k, v]) => `${esc(k)}: ${esc(v)}`).join(" · ")}
      <div class="voice-row"><button type="button" class="small-btn" data-rec-status="${esc(rec.id)}" data-next="${rec.status === "new" ? "seen" : "done"}">Mark ${rec.status === "new" ? "seen" : "done"}</button>
      <button type="button" class="small-btn" data-rec-del="${esc(rec.id)}">Delete</button></div></div>`).join("");
      list.querySelectorAll("[data-rec-del]").forEach((b) => b.onclick = () => {
        if (!confirm("Delete this record permanently?")) return;
        act(() => submitOnce(`record:${id}:${b.dataset.recDel}`, async () => {
        await api(`/api/artifacts/${encodeURIComponent(id)}/records/${encodeURIComponent(b.dataset.recDel)}`, { method: "DELETE" });
        toast("Record deleted."); loadRecords(); // loadRecords self-guards if switched meanwhile
        }), null, b); });
      list.querySelectorAll("[data-rec-status]").forEach((b) => b.onclick = () => act(() => submitOnce(`record:${id}:${b.dataset.recStatus}`, async () => {
        await api(`/api/artifacts/${encodeURIComponent(id)}/records/${encodeURIComponent(b.dataset.recStatus)}`,
          { method: "PATCH", body: JSON.stringify({ status: b.dataset.next }) });
        loadRecords();
      }), null, b));
    });
  };
  // Version list: published + current markers, preview, restore
  // (restore re-publishes that version; newer ones stay in history).
  const loadVersions = () => {
    if (!isCurrent(id, gen)) return;
    const seq = ++versionsSeq;
    return act(async () => {
      const r = await api(`/api/artifacts/${encodeURIComponent(id)}/versions`);
      if (!isCurrent(id, gen) || seq !== versionsSeq) return; // switched/re-clicked: drop A's versions
      const list = $("#pubVersionsList"); if (!list) return;
      if (!r.versions?.length) { list.innerHTML = '<p class="muted" role="status">No version history yet.</p>'; return; }
      list.innerHTML = [...r.versions].reverse().map((v) => `<div class="version-row">
      <strong>v${esc(v.version)}</strong>${v.isPublished ? ' <span class="badge ok">Published</span>' : ""}${v.isCurrent ? ' <span class="badge">Current</span>' : ""}
      <small>· ${esc(v.size || "")} · ${esc(String(v.createdAt || "").slice(0, 16).replace("T", " "))}</small>
      <br><small>${esc(v.summary || v.diff || "")}</small>
      <div class="voice-row">${v.previewPath ? `<a class="btn-link" href="${safeUrl(v.previewPath)}" target="_blank" rel="noopener">Preview v${esc(v.version)} ↗</a>` : ""}
      ${v.isPublished ? "" : `<button type="button" class="small-btn" data-restore="${esc(v.id)}" data-ver="${esc(v.version)}" ${v.summaryOnly ? 'disabled title="Summary-only version — no file body to restore"' : ""}>Restore v${esc(v.version)}</button>`}</div>
      </div>`).join("");
      list.querySelectorAll("[data-restore]").forEach((b) => b.onclick = () => {
        if (!isCurrent(id, gen)) return;
        if (!confirm(`Restore v${b.dataset.ver}? The shareable link will serve this version. Newer versions stay safe in history.`)) return;
        act(() => submitOnce(`publish-state:${id}`, async () => {
          const scope = `restore:${id}:${b.dataset.restore}`;
          const rr = await api(`/api/artifacts/${encodeURIComponent(id)}/restore`,
            { method: "POST", body: JSON.stringify({ idempotencyKey: actionKey(scope), versionArtifactId: b.dataset.restore }) });
          clearActionKey(scope);
          toast(`v${b.dataset.ver} restored — the published link now serves it.`);
          if (isCurrent(id, gen)) renderPublish(id, rr.publish, { mutation: true });
        }), null, b);
      });
    });
  };
  const versionsBtn = $("#pubVersions"); if (versionsBtn) versionsBtn.onclick = loadVersions;
  const recordsBtn = $("#pubRecords"); if (recordsBtn) recordsBtn.onclick = loadRecords;
  const editBtn = $("#pubEdit");
  if (editBtn) editBtn.onclick = (e) => {
    const prompt = $("#pubEditPrompt")?.value.trim();
    if (!prompt) return toast("Describe the edit first, then tap Edit.");
    post("edit", { prompt }, () => toast("Edit started — the new version will appear in history; this one stays safe."), e.currentTarget);
  };
}
// Artifact-row Publish button (one click, no modal needed).
document.addEventListener("click", (e) => {
  const b = e.target.closest?.("[data-art-publish]");
  if (!b) return;
  const id = b.dataset.artPublish;
  if (!confirm("Publish this file? Anyone with the link can open it — no login needed.")) return;
  const genAtClick = current?.id === id ? current.gen : -1;
  act(() => submitOnce(`publish-state:${id}`, async () => {
    const scope = `publish:${id}`;
    const r = await api(`/api/artifacts/${encodeURIComponent(id)}/publish`,
      { method: "POST", body: JSON.stringify({ idempotencyKey: actionKey(scope) }) });
    clearActionKey(scope);
    toast(`Published: ${r.publish.stableUrl}`);
    // Update the modal only if it still shows this artifact in the same
    // render, or is still waiting on metadata for it (mutation wins
    // over the in-flight metadata reply). A modal that moved on to
    // another artifact/render is never written into.
    if (current?.id === id && (current.gen === genAtClick || current.publish === null))
      renderPublish(id, r.publish, { mutation: true });
  }), null, b);
});
