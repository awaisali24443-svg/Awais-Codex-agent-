// Awais Codex — result artifacts + preview modal (generation-token race guard).
import { $, esc, safeUrl, state } from "./state.js";
import { act, actionKey, api, clearActionKey, toast } from "./api.js";
import { previewSrcdoc } from "./preview-srcdoc.js";
import { renderPublish } from "./publish.js";
import { renderVariantsEditor } from "./variants-editor.js";

// Result artifacts: registry records (state.artifacts, body via
// /api/artifacts/:id/download) plus evidence artifact strings. HTML
// artifacts get an in-app sandboxed preview — no public preview URL.
function isHtmlArtifact(name, body) {
  return /\.html?$/i.test(String(name || "")) || /<!doctype html|<html[\s>]/i.test(String(body || "").slice(0, 2000));
}
function missionArtifacts(m) {
  // Orchestrated bodies were registered under CHILD missions (and older
  // roots carry object entries with no registry row): include children
  // + artifactRefs so preview/download exist on the root card.
  const childIds = new Set((state?.missions || []).filter((x) => x.parentMissionId === m.id || x.rootMissionId === m.id).map((x) => x.id));
  const refs = m.evidence?.artifactRefs || [];
  const refIds = new Set(refs.map((r) => r.id));
  const refOrder = new Map(refs.map((r, i) => [r.id, i]));
  // Result = the recorded primary deliverable. QA/security reports
  // and template-fallback pages never overwrite it in the UI, however
  // large or late — bytes/version alone crowned QA copies Result.
  const isReport = (x) => ["qa", "security"].includes(x.factory)
    || /(qa|security|test|verification)[-_ ]?report/i.test(x.name || "");
  const isTemplate = (x) => Boolean(x.templateFallback)
    || /template fallback/i.test(x.summary || "");
  const roleScore = (x) => (isReport(x) ? 0 : ["code", "design"].includes(x.factory) ? 3 : 1)
    - (isTemplate(x) ? 2 : 0);
  const seenNames = new Map();
  for (const a of state?.artifacts || [])
    if (a.missionId === m.id || childIds.has(a.missionId) || refIds.has(a.id)) {
      const cur = seenNames.get(a.name);
      const rank = (x) => roleScore(x) * 1e12 + (refIds.has(x.id) ? 1e9 : 0)
        + (x.version || 1) * 1e6 + (x.bytes || 0);
      if (!cur || rank(a) > rank(cur)) seenNames.set(a.name, a);
    }
  const registry = [...seenNames.values()].sort((a,b) => roleScore(b)-roleScore(a)
    || ((refOrder.get(a.id) ?? 999) - (refOrder.get(b.id) ?? 999))
    || (b.bytes||0)-(a.bytes||0));
  const names = new Set(registry.map((a) => a.name));
  const fmtB = (n) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`;
  const rows = registry.map((a, i) => `<div class="artifact-row${i === 0 ? " artifact-primary" : ""}"><span class="artifact-name">${i === 0 ? '<span class="primary-badge">Result</span> ' : ""}${esc(a.name)}${a.version ? ` <small>v${esc(a.version)}</small>` : ""} <small>${fmtB(a.bytes || 0)}</small>${a.truncated ? ` <span class="btn-reason warn">Truncated — the stored file is incomplete (${esc(a.originalChars || "?")} chars originally).</span>` : ""}</span>
    ${a.hasContent ? `<button type="button" data-art-preview="${esc(a.id)}" class="${i === 0 ? "primary small" : "small-btn"}">Preview</button><a class="btn-link" href="/preview/${esc(encodeURIComponent(a.id))}" target="_blank" rel="noopener" aria-label="Open ${esc(a.name)} in a new tab">Open ↗</a><button type="button" data-art-download="${esc(a.id)}" class="small-btn">Download</button><button type="button" data-art-bundle="${esc(a.id)}" class="small-btn">ZIP bundle</button><button type="button" data-art-publish="${esc(a.id)}" class="small-btn">Publish</button><button type="button" data-art-deploy="${esc(a.id)}" class="small-btn">Deploy</button>`
      : `<span class="btn-reason warn">Summary only — no file body is stored, so preview and download would be empty.</span><button type="button" data-art-regen="${esc(a.id)}" class="primary small">Regenerate real file</button>`}</div>`);
  if (registry.length) rows.push(`<div class="artifact-row"><button type="button" data-mission-report="${esc(m.id)}" class="small-btn">Run report — trace, cost, eval</button></div>`);
  for (const raw of m.evidence?.artifacts || []) {
    if (raw && typeof raw === "object") { // legacy orchestrated entry, never "[object Object]"
      if (names.has(raw.name)) continue;
      if (typeof raw.content === "string" && raw.content) {
        const key = `${m.id}:${rows.length}`;
        inlineArtifacts.set(key, { name: raw.name || "result.html", body: raw.content });
        rows.push(`<div class="artifact-row"><span class="artifact-name">${esc(raw.name || "result.html")}</span><button type="button" data-art-preview-inline="${esc(key)}" class="primary small">Preview</button><button type="button" data-art-download-inline="${esc(key)}" class="small-btn">Download</button></div>`);
      } else if (raw.name) rows.push(`<div class="artifact-row"><span class="artifact-name">${esc(raw.name)}${raw.summary ? ` — ${esc(raw.summary)}` : ""}</span></div>`);
      continue;
    }
    const text = String(raw);
    if (names.has(text) || [...names].some((n) => text.startsWith(n + " —"))) continue;
    if (isHtmlArtifact("", text)) {
      const key = `${m.id}:${rows.length}`;
      inlineArtifacts.set(key, { name: "result.html", body: text });
      rows.push(`<div class="artifact-row"><span class="artifact-name">result.html</span><button type="button" data-art-preview-inline="${esc(key)}" class="primary small">Preview</button><button type="button" data-art-download-inline="${esc(key)}" class="small-btn">Download</button></div>`);
    } else if (!/\.html?$/i.test(text)) {
      rows.push(`<div class="artifact-row"><span class="artifact-name">${esc(text)}</span></div>`);
    }
  }
  return rows.length ? `<div class="artifacts"><strong>Files</strong>${rows.join("")}</div>` : "";
}
const inlineArtifacts = new Map();
async function fetchArtifactBody(id) {
  const r = await fetch(`/api/artifacts/${encodeURIComponent(id)}/download`);
  if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `Artifact download failed (${r.status})`); }
  return r.text();
}
function downloadArtifact(name, body) {
  const safe = String(name || "artifact").replace(/[^\w.-]+/g, "_").slice(0, 80) || "artifact";
  const fileName = /\.[a-z0-9]+$/i.test(safe) ? safe : safe + ".txt";
  const blob = new Blob([body], { type: isHtmlArtifact(fileName, body) ? "text/html" : "text/plain" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = fileName;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(`✓ Downloaded ${fileName} (${body.length} bytes) — check your downloads.`);
  document.querySelectorAll("[data-art-download],#previewDownload").forEach((b)=>{const o=b.textContent;b.textContent="✓ Downloaded";setTimeout(()=>{if(b.isConnected)b.textContent=o;},3000);});
}
let previewArtifact = null; // {id, name, body, versions} currently in the modal
let previewOpener = null;
let previewGen = 0; // generation token: only the latest preview open may write to the modal
function claimPreviewGen() { return ++previewGen; } // claim before fetching a body: a later open/close wins
// Pending idempotency keys: single store in api.js (actionKey/
// clearActionKey) — no per-module map here.
async function openPreview(name, body, id = null, gen = ++previewGen) {
  if (gen !== previewGen) return; // superseded while its body was fetching
  previewArtifact = { id, name, body, versions: [] };
  const modal = $("#previewModal"); if (!modal) return;
  $("#previewTitle").textContent = name;
  const sel = $("#previewVersion"), note = $("#previewNote"), dep = $("#previewDeployBox");
  if (dep) { dep.classList.add("hidden"); dep.innerHTML = ""; }
  if (sel) sel.innerHTML = "";
  // Show modal IMMEDIATELY (was invisible until fetches finished)
  if (modal.classList.contains("hidden")) previewOpener = document.activeElement;
  modal.classList.remove("hidden");
  document.body.style.overflow = "hidden";
  if (note) note.textContent = id ? "Loading preview details…" : "Preview of the stored file.";
  // Optional publish/variants hooks run AFTER the modal is visible and
  // can never block it: a hook that is missing or throws (its box is
  // injected markup) must not stop the preview or its metadata fetch.
  // renderPublish(id, null) = neutral loading state (no Publish button
  // until metadata confirms the real publish state — M17).
  if (typeof renderPublish === "function") { try { renderPublish(id, null); } catch {} }
  if (typeof renderVariantsEditor === "function") { try { renderVariantsEditor(id); } catch {} }
  // Render the already-available body IMMEDIATELY; metadata (versions,
  // publish state, live link) fills in when it arrives and must never
  // blank or delay the preview (M17). Closure-local so openPreview
  // stays self-contained.
  const renderBodyAndButtons = (withBody = true) => {
    const frame = $("#previewFrame"), pre = $("#previewText");
    if (!withBody) { /* buttons only: never reload the frame under the user */ }
    else if (isHtmlArtifact(name, body)) {
      pre.classList.add("hidden"); frame.classList.remove("hidden");
      frame.removeAttribute("src"); frame.srcdoc = previewSrcdoc(body); // sandbox allow-scripts+popups, no same-origin; anchor guard keeps hash links in-frame (T2)
    } else {
      frame.classList.add("hidden"); frame.removeAttribute("srcdoc"); pre.classList.remove("hidden");
      pre.textContent = body;
    }
    // Dead buttons are disabled WITH the reason (title + visible line),
    // never silently doing nothing. Close is always enabled/reachable.
    const isHtml = isHtmlArtifact(name, body);
    const reasons = [];
    const setBtn = (sel, enabled, reason) => {
      const b = $(sel); if (!b) return;
      b.disabled = !enabled;
      b.title = enabled ? "" : reason;
      if (!enabled && reason) reasons.push(reason);
    };
    setBtn("#previewOpenFull", Boolean(id), "Open full is unavailable — this result is not saved as a file yet.");
    setBtn("#previewDeploy", Boolean(id && body), id ? "Deploy is unavailable — there is no file body to deploy." : "Deploy is unavailable — save this result as a file first.");
    setBtn("#previewDownload", Boolean(body), "Download is unavailable — no file body is stored.");
    setBtn("#previewDesktop", isHtml, "Desktop and mobile sizes apply to HTML previews only.");
    setBtn("#previewMobile", isHtml, "");
    setBtn("#previewVersion", Boolean(id && previewArtifact.versions.length), "No saved versions for this preview yet.");
    setBtn("#previewClose", true, "");
    const reasonEl = $("#previewReason");
    if (reasonEl) reasonEl.textContent = [...new Set(reasons)].join(" ");
  };
  renderBodyAndButtons();
  $("#previewClose")?.focus();
  if (id) {
    try {
      const r = await api(`/api/artifacts/${encodeURIComponent(id)}`);
      if (gen !== previewGen) return; // closed/reopened during fetch: stale reply must not overwrite the current preview
      previewArtifact.versions = r.artifact.versions || [];
      // {metadata:true}: dropped inside publish.js if a publish/
      // unpublish/restore already landed while this fetch was in
      // flight, so the older snapshot can't resurrect stale state.
      if (typeof renderPublish === "function") { try { renderPublish(id, r.artifact.publish || { published: false }, { metadata: true }); } catch {} }
      if (sel) sel.innerHTML = previewArtifact.versions.map((v) =>
        `<option value="${esc(v.id)}" ${v.id === id ? "selected" : ""}>v${esc(v.version)} · ${esc(v.size)} · ${esc(v.diff)}${v.isPublished ? " · published" : v.deployment?.liveUrl ? " · live" : ""}</option>`).join("");
      if (note) note.textContent = r.artifact.publish?.published === true
        ? `Preview · ${r.artifact.size} · Shareable link: ${location.origin}${r.artifact.stablePath || ""}`
        : `Preview · ${r.artifact.size} · Private — publish to get a shareable link. Until then, it stays behind your login.`;
      const live = (r.artifact.deployments || []).find((d) => d.liveUrl);
      // Don't clobber a deploy-approval prompt the user opened while
      // metadata was loading.
      if (live && dep && !$("#deployApprove")) { dep.classList.remove("hidden"); dep.innerHTML = `<span class="badge ok">Live · v${esc(live.version || "")}</span> <a href="${safeUrl(live.liveUrl)}" target="_blank" rel="noopener">${esc(live.liveUrl)} ↗</a>${live.stableUrl ? `<br><small>Stable link: <a href="${safeUrl(live.stableUrl)}" target="_blank" rel="noopener">${esc(live.stableUrl)} ↗</a></small>` : ""}`; }
      renderBodyAndButtons(false); // refresh version-select enablement/reasons only
    } catch {
      if (gen !== previewGen) return; /* body already rendered above */
      if (note) note.textContent = "Preview of the stored file.";
      if (typeof renderPublish === "function") { try { renderPublish(id, null, { error: true }); } catch {} }
    }
  }
}
function closePreview() {
  previewGen++; // invalidate any in-flight preview fetch continuation
  // Invalidate publish/variants generations too (and clear records from
  // the hidden DOM): their in-flight replies must not write into the
  // closed modal or resurrect into the next artifact's modal.
  if (typeof renderPublish === "function") { try { renderPublish(null); } catch {} }
  if (typeof renderVariantsEditor === "function") { try { renderVariantsEditor(null); } catch {} }
  const modal = $("#previewModal"); if (!modal) return;
  modal.classList.add("hidden"); document.body.style.overflow = "";
  const frame = $("#previewFrame"); if (frame) frame.removeAttribute("srcdoc");
  previewArtifact = null;
  if (previewOpener?.isConnected) previewOpener.focus(); previewOpener = null;
}
async function deployWithApproval(id) {
  const box = $("#previewDeployBox"), gen = previewGen;
  if (box) { box.classList.remove("hidden");
    box.innerHTML = `<strong>Deploy “${esc(previewArtifact?.id === id ? previewArtifact.name : id)}” to GitHub Pages?</strong> <span class="muted">This publishes the file at a public link.</span><div class="voice-row"><button type="button" id="deployApprove" class="primary small">Approve &amp; deploy</button><button type="button" id="deployCancel" class="small-btn">Cancel</button></div>`;
    $("#deployCancel").onclick = () => box.classList.add("hidden");
    $("#deployApprove").onclick = () => act(async () => {
      if (previewArtifact?.id !== id) { toast("Preview changed — deploy cancelled, nothing published.", true); return; }
      const scope = `deploy:${id}`;
      const r = await api(`/api/artifacts/${encodeURIComponent(id)}/deploy`, { method: "POST", body: JSON.stringify({ approved: true, idempotencyKey: actionKey(scope) }) });
      clearActionKey(scope);
      const d = r.deployment;
      if (gen === previewGen) box.innerHTML = d.liveUrl ? `<span class="badge ok">Live · v${esc(d.version || "")}</span> <a href="${safeUrl(d.liveUrl)}" target="_blank" rel="noopener">${esc(d.liveUrl)} ↗</a>${d.stableUrl ? `<br><small>Stable link: <a href="${safeUrl(d.stableUrl)}" target="_blank" rel="noopener">${esc(d.stableUrl)} ↗</a></small>` : ""}`
        : `${esc(d.status)} — ${esc(d.note || (d.logs || []).join(" · "))}`; // stale deploy result must not overwrite a switched preview; toast below still reports it
      toast(d.liveUrl ? "Deployed — live URL ready." : `Deploy: ${d.status}`);
    });
  }
}
// Logout/expiry: closePreview bumps previewGen, so an in-flight preview
// fetch cannot reopen the modal over the login screen.
document.addEventListener("wais:logout", () => closePreview());
const previewModalEl = $("#previewModal");
if (previewModalEl) {
  $("#previewClose").onclick = closePreview;
  $("#previewDownload").onclick = () => { if (previewArtifact) downloadArtifact(previewArtifact.name, previewArtifact.body); };
  $("#previewDesktop").onclick = () => $("#previewFrame").classList.remove("mobile");
  $("#previewMobile").onclick = () => $("#previewFrame").classList.add("mobile");
  $("#previewRefresh").onclick = (e) => act(async () => {
    if (!previewArtifact) return;
    const gen = ++previewGen, cur = previewArtifact;
    // Refresh must refetch the stored body, not re-render the stale copy.
    const body = previewArtifact.id ? await fetchArtifactBody(previewArtifact.id) : previewArtifact.body;
    if (gen !== previewGen) return; // closed/switched during refetch
    await openPreview(cur.name, body, cur.id, gen);
    toast("Preview refreshed.");
  }, null, e.currentTarget);
  $("#previewOpenFull").onclick = () => { if (previewArtifact?.id) window.open(`/preview/${encodeURIComponent(previewArtifact.id)}`, "_blank", "noopener"); };
  $("#previewDeploy").onclick = () => { if (previewArtifact?.id) deployWithApproval(previewArtifact.id); };
  $("#previewVersion").onchange = (e) => act(async () => {
    if (!previewArtifact) return;
    const v = previewArtifact.versions.find((x) => x.id === e.target.value);
    const gen = ++previewGen, name = previewArtifact.name;
    await openPreview(name, await fetchArtifactBody(e.target.value), e.target.value, gen);
    if (gen === previewGen && v) toast(`Version v${v.version} · ${v.size} · ${v.diff}`);
  });
  previewModalEl.addEventListener("click", (e) => { if (e.target === previewModalEl) closePreview(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !previewModalEl.classList.contains("hidden")) closePreview(); });
}

export { claimPreviewGen, deployWithApproval, downloadArtifact, fetchArtifactBody,
  inlineArtifacts, isHtmlArtifact, missionArtifacts, openPreview, previewGen };
