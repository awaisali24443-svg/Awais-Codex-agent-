// WAIS Studio — board render (active panel only) + board filter wiring.
import { $, canonicalizeHash, current, esc, expandable, setCurrentFactory, state, wireExpanders } from
  "./state.js";
import { act, api, toast } from "./api.js";
import { updateStatusLine } from "./chrome.js";
import { draftFactory, localSubmissions, removeSubmission, restoreDraft, submissionCardsHtml, submitObjective
  } from "./composer.js";
import { load } from "./load.js";
import { boardCounts, boardMissions, columnEmptyHtml, missionActs, missionEvidenceLine,
  missionRetryLine, missionRunLabel, missionStaleLine, missionStatusLine, missionTimeline,
  requeueAndRun, runMissionById, statusBadgeClass } from "./missions.js";
import { activeTab, applySectionContext } from "./nav.js";
import { actionKey, claimPreviewGen, clearActionKey, deployWithApproval, downloadArtifact, fetchArtifactBody,
  inlineArtifacts, missionArtifacts, openPreview, previewGen } from "./preview.js";
import { renderProjects } from "./projects.js";
import { renderAgentKeys, renderWaSettings } from "./settings.js";
import { renderVoiceSettings, speak, toggleVoiceNote } from "./voice.js";

// Preserve open <details>/expanded cards across the poll re-render.
// Keyed by stable data-details-key, NOT index: poll re-renders insert
// thinking/timeline <details>, index restore opened the wrong one and
// "Full result" appeared dead (closed itself every poll).
function captureOpen(root) {
  if (!root) return [];
  return [...root.querySelectorAll("details[data-details-key]")].filter((d) => d.open).map((d) => d.dataset.detailsKey);
}
function restoreOpen(root, openKeys) {
  if (!root) return;
  const want = new Set(openKeys || []);
  root.querySelectorAll("details[data-details-key]").forEach((d) => { if (want.has(d.dataset.detailsKey)) d.open = true; });
}
let lastRenderedFactory = null;
function render() {
  setCurrentFactory("main-office");
  if (draftFactory !== current) restoreDraft(current);
  lastRenderedFactory = current;
  canonicalizeHash(current);
  document.title = "WAIS Studio";
  applySectionContext(); // heading/subtitle/chips match the open section
  const kb = $("#keyBadge");
  kb.textContent = state.settings.mock ? "Demo mode" : state.settings.keyConfigured ? "Ready" : "Setup needed";
  kb.className = "badge " + (state.settings.keyConfigured || state.settings.mock ? "ok" : "warn");
  const banner = $("#ephemeralBanner");
  banner.classList.toggle("hidden", !state.server?.storeEphemeral);
  if (state.server?.storageDegraded) banner.textContent = "⚠ Postgres temporarily unavailable — WAIS Studio is serving fallback storage. New model work pauses before quota spend and resumes automatically; a server restart before recovery can lose recent changes.";
  else if (state.server?.storeEphemeral) banner.textContent = "⚠ Ephemeral storage: chats, settings and usage on this deployment reset when the server cold-starts. Set DATABASE_URL (Postgres) in server env to make data persistent. The API key in server env survives.";
  // Only the active panel is built: hidden Projects/Settings (and the
  // board while in them) were rebuilt + rewired on every thinking poll.
  if (activeTab === "work") {
  const cols = [["running", "Working"], ["verify", "Verify"], ["queued", "Queued"], ["done", "Done"]];
  const boardOpen = captureOpen($("#board"));
  const bfActive = Boolean(($("#boardFilter")?.value || "").trim());
  const visibleTotal = cols.reduce((n, [s]) => n + boardMissions(s).length, 0);
  if (!visibleTotal && !localSubmissions.length) {
    $("#board").innerHTML = bfActive
      ? '<div class="col"><p class="muted" role="status">No tasks match your search. Clear the search above to see all tasks.</p></div>'
      : '<div class="col"><p class="muted" role="status">No tasks yet — write your first task above and tap Send. Results, approvals and artifacts will appear here.</p></div>';
  } else $("#board").innerHTML = cols.map(([s, label]) => {
    const all = boardMissions(s);
    const ms = [...all].reverse().slice(0, 20); // newest first, board stays usable
    return `<div class="col"><h3>${label} (${all.length})</h3>${s === "running" ? submissionCardsHtml() : ""}${ms.map((m) => `<div class="mission tilt-card" data-status="${esc(m.status)}"><div class="m-title"><strong>${esc(m.title)}</strong> <span class="badge ${statusBadgeClass(m.status)}">${esc(m.status)}</span></div><div class="model-line">${esc(missionRunLabel(m))}</div>${expandable(m.objective, "objective")}${m.blockedReason ? expandable(m.blockedReason, "err") : ""}${missionStatusLine(m)}${missionStaleLine(m)}${missionRetryLine(m)}${m.evidence ? expandable(m.evidence.summary, "ev") : ""}${missionEvidenceLine(m)}${missionTimeline(m)}${missionArtifacts(m)}${m.evidence ? `<details data-details-key="${esc(m.id)}:full"><summary>Full result</summary>${(m.evidence.evidence || []).length ? `<p><strong>Evidence:</strong><br>${m.evidence.evidence.map(esc).join("<br>")}</p>` : ""}${(m.evidence.risks || []).length ? `<p><strong>Risks:</strong><br>${m.evidence.risks.map(esc).join("<br>")}</p>` : ""}${m.evidence.next ? `<p><strong>Next:</strong> ${esc(m.evidence.next)}</p>` : ""}</details>` : ""}${m.antigravity && m.status === "running" ? `<div class="model-line">◆ Working in the sandbox — polling automatically, no extra request spent.</div>` : ""}<div class="acts">${missionActs(m)}</div>${(m.voiceNotes || []).map((n) => `<div class="voice-note">Voice note · ${esc(n.at.slice(0, 16).replace("T", " "))}${n.transcript ? ` — “${esc(n.transcript)}”` : ""}${n.hasAudio ? ` <button data-play="${m.id}:${n.id}">Play</button><span id="audio-${n.id}"></span>` : ""}</div>`).join("")}</div>`).join("") || columnEmptyHtml(s, boardCounts(), bfActive)}${all.length > 20 ? `<p class="muted">Showing newest 20 of ${all.length}.</p>` : ""}</div>`;
  }).join("");
  const mn = $("#missionsNote");
  if (mn) {
    const total = state.missionsTotal ?? state.missions.length;
    mn.classList.toggle("hidden", total <= state.missions.length);
    if (total > state.missions.length) mn.textContent = `Showing latest ${state.missions.length} of ${total} tasks.`;
  }
  document.querySelectorAll("[data-sub-retry]").forEach((b) => b.onclick = () => submitObjective(localSubmissions.find((r) => r.id === b.dataset.subRetry)));
  document.querySelectorAll("[data-sub-dismiss]").forEach((b) => b.onclick = () => removeSubmission(b.dataset.subDismiss));
  document.querySelectorAll("[data-run]").forEach((b) => b.onclick = () => act(() => runMissionById(b.dataset.run), null, b));
  document.querySelectorAll("[data-read]").forEach((b) => b.onclick = () => { const m = state.missions.find((x) => x.id === b.dataset.read); speak(`${m.title}. ${m.evidence?.summary || ""} ${(m.evidence?.evidence || []).join(". ")}`); });
  document.querySelectorAll("[data-note]").forEach((b) => b.onclick = () => toggleVoiceNote(b.dataset.note, b));
  document.querySelectorAll("[data-play]").forEach((b) => b.onclick = () => act(async () => { const [mid, nid] = b.dataset.play.split(":"); const r = await api(`/api/missions/${mid}/voice-notes/${nid}`); const slot = document.querySelector(`#audio-${CSS.escape(nid)}`); if (!slot) return; slot.innerHTML = ""; if (r.note.dataUrl && /^data:audio\//.test(r.note.dataUrl)) { const a = document.createElement("audio"); a.controls = true; a.autoplay = true; a.src = r.note.dataUrl; slot.appendChild(a); } else slot.textContent = " (audio no longer stored)"; }));
  document.querySelectorAll("[data-verify]").forEach((b) => b.onclick = () => act(async () => { await api(`/api/missions/${b.dataset.verify}/verify`, { method: "POST", body: JSON.stringify({ pass: true, notes: "verified" }) }); await load(); }, "Done — verified and closed."));
  document.querySelectorAll("[data-reject]").forEach((b) => b.onclick = () => {
    // Inline repair-note input (no window.prompt).
    const acts = b.parentElement;
    if (acts.querySelector(".repair-note")) { acts.querySelector(".repair-note").focus(); return; }
    const input = document.createElement("input");
    input.className = "repair-note"; input.placeholder = "What is wrong? Goes into the one repair request";
    input.setAttribute("aria-label", "Repair note");
    const go = document.createElement("button"); go.textContent = "Send back"; go.className = "primary small";
    go.onclick = () => act(async () => {
      await api(`/api/missions/${b.dataset.reject}/verify`, { method: "POST", body: JSON.stringify({ pass: false, notes: input.value.trim() || "Sent back" }) });
      await load();
    }, "Sent back for the repair round.");
    acts.append(input, go); input.focus();
  });
  document.querySelectorAll("[data-orch-approve],[data-orch-reject]").forEach((b) => b.onclick = () => act(async () => {
    const raw = b.dataset.orchApprove || b.dataset.orchReject; const [mid, step] = raw.split(":");
    const decision = b.dataset.orchApprove ? "approve" : "reject";
    await api(`/api/missions/${mid}/orchestration/approve`, { method: "POST", body: JSON.stringify({ step: Number(step), decision }) });
    await load();
    const mm = state.missions.find((x) => x.id === mid);
    toast(decision === "reject" ? "Rejected — step blocked with reason."
      : mm?.status === "blocked" ? "Approved — tap Resume team on the card to continue."
      : "Approved — the team continues on the next run/poll.");
  }, null, b));
  document.querySelectorAll("[data-requeue]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.requeue), null, b));
  document.querySelectorAll("[data-recover]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.recover, { modelId: "flash-lite-3-5" }), null, b));
  document.querySelectorAll("[data-worker-repair]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.workerRepair, { workerRepair: true }), null, b));
  document.querySelectorAll("[data-poll]").forEach((b) => b.onclick = () => act(async () => {
    const r = await api(`/api/missions/${b.dataset.poll}/poll`, { method: "POST", body: "{}" }); await load();
    toast(r.ok ? "Finished — in the Verify column." : r.reason === "antigravity_running" ? "Sandbox still working — auto-polling continues, no extra request spent." : `Poll: ${r.detail || r.reason}`, !r.ok && r.reason !== "antigravity_running");
  }));
  document.querySelectorAll("[data-files]").forEach((b) => b.onclick = () => act(async () => {
    const r = await fetch(`/api/missions/${b.dataset.files}/files`);
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `files download failed (${r.status})`); }
    const blob = await r.blob(); const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = `beast-${b.dataset.files.slice(0, 8)}-sandbox-files.tar`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000); toast("Sandbox files downloaded.");
  }));
  document.querySelectorAll("[data-art-preview]").forEach((b) => b.onclick = () => act(async () => {
    const a = (state.artifacts || []).find((x) => x.id === b.dataset.artPreview);
    const gen = claimPreviewGen(); // claim before fetching: a later open/close wins
    openPreview(a?.name || "Artifact", await fetchArtifactBody(b.dataset.artPreview), b.dataset.artPreview, gen);
  }, null, b));
  document.querySelectorAll("[data-art-download]").forEach((b) => b.onclick = () => act(async () => {
    const a = (state.artifacts || []).find((x) => x.id === b.dataset.artDownload);
    downloadArtifact(a?.name || "artifact", await fetchArtifactBody(b.dataset.artDownload));
  }, null, b));
  document.querySelectorAll("[data-art-bundle]").forEach((b) => b.onclick = () => act(async () => {
    const r = await fetch(`/api/artifacts/${encodeURIComponent(b.dataset.artBundle)}/bundle`);
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `bundle failed (${r.status})`); }
    const blob = await r.blob(); const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = "wais-export.zip"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000); toast("ZIP bundle downloaded.");
  }, null, b));
  document.querySelectorAll("[data-art-deploy]").forEach((b) => b.onclick = () => act(async () => {
    const a = (state.artifacts || []).find((x) => x.id === b.dataset.artDeploy);
    const gen = claimPreviewGen();
    await openPreview(a?.name || "Artifact", await fetchArtifactBody(b.dataset.artDeploy), b.dataset.artDeploy, gen);
    if (gen === previewGen) deployWithApproval(b.dataset.artDeploy); // not if superseded meanwhile
  }, null, b));
  document.querySelectorAll("[data-art-regen]").forEach((b) => b.onclick = () => act(async () => {
    const scope = `regenerate:${b.dataset.artRegen}`;
    const r = await api(`/api/artifacts/${encodeURIComponent(b.dataset.artRegen)}/regenerate`, { method: "POST", body: JSON.stringify({ idempotencyKey: actionKey(scope) }) });
    clearActionKey(scope);
    await load(); toast("Regenerating the real file — new task card created.");
    if (r.mission?.id) await runMissionById(r.mission.id);
  }, null, b));
  document.querySelectorAll("[data-mission-report]").forEach((b) => b.onclick = () => {
    window.open(`/api/missions/${encodeURIComponent(b.dataset.missionReport)}/report?format=md`, "_blank", "noopener");
  });
  document.querySelectorAll("[data-art-preview-inline]").forEach((b) => b.onclick = () => {
    const a = inlineArtifacts.get(b.dataset.artPreviewInline); if (a) openPreview(a.name, a.body);
  });
  document.querySelectorAll("[data-art-download-inline]").forEach((b) => b.onclick = () => {
    const a = inlineArtifacts.get(b.dataset.artDownloadInline); if (a) downloadArtifact(a.name, a.body);
  });
  restoreOpen($("#board"), boardOpen);
  wireExpanders($("#board"));
  } // end work panel
  if (activeTab === "setup") {
    const gk = $("#globalKeyState");
    if (gk) gk.textContent = state.settings.keyConfigured
      ? `Configured (${state.settings.keySource}) ${state.settings.globalKeyHint || ""}. The global key is the fallback for every agent.`
      : "Not configured yet. Paste the Gemini key here (needs BEAST_VAULT_SECRET on server) or set GEMINI_API_KEY in server env.";
    renderAgentKeys();
    renderWaSettings();
  }
  if (activeTab === "projects") renderProjects();
  renderVoiceSettings();
  updateStatusLine();
}
const boardFilterEl = $("#boardFilter");
// Debounced: every keystroke rebuilt the whole board (80 cards) on a
// low-end phone. The input lives outside #board, so focus/caret survive.
let boardFilterTimer = null;
if (boardFilterEl) boardFilterEl.oninput = () => { clearTimeout(boardFilterTimer); boardFilterTimer = setTimeout(() => { if (state) render(); }, 150); };
const boardClearBtn = $("#boardFilterClear"); if (boardClearBtn) boardClearBtn.onclick = () => { clearTimeout(boardFilterTimer); boardFilterEl.value = ""; if (state) render(); boardFilterEl.focus(); };

export { render };
