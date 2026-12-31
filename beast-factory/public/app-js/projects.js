// WAIS Studio — client projects: pipeline, push gate, repo/PR panel.
import { $, esc, safeUrl, state } from "./state.js";
import { act, api, toast } from "./api.js";
import { load } from "./load.js";
import { agentName, requeueAndRun, retryCountdown, retryWaitMs } from "./missions.js";
import { actionKey, clearActionKey } from "./preview.js";

// ---- Client projects --------------------------------------------------------
const crDrafts = {}; // change-request drafts survive the poll re-render
const PROJECT_STAGES = ["intake", "spec", "spec-approval", "build", "qa", "deploy-approval", "handover", "maintenance"];
// Mirror of the server push gate (qa+security+video+deploy verified +
// deploy approval) so the button can say exactly what is missing.
function pushMissingFor(ms, deployApproved, opts = {}) {
  const missing = [];
  if (!opts.specApproved) missing.push("spec approval");
  const codeMs = ms.filter((m) => m.factory === "code");
  if (!codeMs.some((m) => m.status === "done"))
    missing.push(`Code not verified${codeMs.length ? ` (${codeMs.map((m) => m.status).join(", ")})` : " (no mission)"}`);
  else if (!opts.hasCodeBody) missing.push("code artifact body missing (summary-only — regenerate the real file)");
  for (const factory of ["qa", "security", "video", "deploy"]) {
    const fms = ms.filter((m) => m.factory === factory);
    if (!fms.some((m) => m.status === "done"))
      missing.push(`${agentName(factory)} not verified${fms.length ? ` (${fms.map((m) => m.status).join(", ")})` : " (no mission)"}`);
  }
  if (!deployApproved) missing.push("deploy approval");
  return missing;
}
function handoverDraftLabel(p, done, total) {
  const draft = PROJECT_STAGES.indexOf(p.stage) < PROJECT_STAGES.indexOf("handover");
  return draft ? `DRAFT · ${done}/${total} done` : null;
}
// Repo-wide edit + PR review panel (static modal: poll re-renders of
// #projects can never wipe typed edits). Preview first; apply/post are
// explicit approved actions. Results via textContent only.
let repoProjectId = null;
function openRepoPanel(projectId) {
  const p = (state.projects || []).find((x) => x.id === projectId);
  if (!p?.github?.url) { toast("Push to GitHub first — repo edit unlocks after.", true); return; }
  repoProjectId = projectId;
  $("#repoTitle").textContent = `Repo & PR review — ${p.name}`;
  $("#repoMeta").textContent = `${p.github.owner}/${p.github.repo} · branch ${p.github.branch} · commit ${String(p.github.commitSha || "").slice(0, 12)}${p.github.pr ? ` · PR #${p.github.pr.number}` : " · no PR yet"}. Preview commits nothing; Apply/Post need your tap and are recorded as approved.`;
  $("#repoOut").textContent = "";
  $("#repoPanel").classList.remove("hidden");
  $("#repoPath").focus();
}
function closeRepoPanel() { $("#repoPanel").classList.add("hidden"); repoProjectId = null; }
$("#repoClose").onclick = closeRepoPanel;
$("#repoPanel").addEventListener("click", (e) => { if (e.target.id === "repoPanel") closeRepoPanel(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#repoPanel").classList.contains("hidden")) closeRepoPanel(); });
const repoEdits = () => [{ path: $("#repoPath").value.trim(), find: $("#repoFind").value, replace: $("#repoReplace").value }];
$("#repoPreviewEdit").onclick = (e) => act(async () => {
  const r = await api(`/api/projects/${repoProjectId}/repo-edit`, { method: "POST", body: JSON.stringify({ edits: repoEdits(), dryRun: true }) });
  $("#repoOut").textContent = JSON.stringify(r, null, 2); toast("Edit preview ready — nothing committed.");
}, null, e.currentTarget);
$("#repoApplyEdit").onclick = (e) => act(async () => {
  const r = await api(`/api/projects/${repoProjectId}/repo-edit`, { method: "POST", body: JSON.stringify({ edits: repoEdits(), approved: true }) });
  $("#repoOut").textContent = JSON.stringify(r, null, 2); await load();
  toast(`Edit committed ${String(r.commitSha || "").slice(0, 12)}${r.pr ? ` · PR #${r.pr.number}` : ""}`);
}, null, e.currentTarget);
$("#repoPreviewReview").onclick = (e) => act(async () => {
  const r = await api(`/api/projects/${repoProjectId}/pr-review`);
  $("#repoOut").textContent = r.body || JSON.stringify(r, null, 2);
  toast(`Review verdict ${r.verdict} — ${r.blockers} blocker(s), nothing posted.`, r.blockers > 0);
}, null, e.currentTarget);
$("#repoPostReview").onclick = (e) => act(async () => {
  const r = await api(`/api/projects/${repoProjectId}/pr-review`, { method: "POST", body: JSON.stringify({ submit: true, approved: true }) });
  $("#repoOut").textContent = r.body || JSON.stringify(r, null, 2);
  toast(`Review posted: ${r.verdict} on PR #${r.pr?.number}`);
}, null, e.currentTarget);

function renderProjects() {
  const el = $("#projects"); if (!el) return;
  el.querySelectorAll("[id^='cr-']").forEach((input) => { if (input.value) crDrafts[input.id.slice(3)] = { detail: input.value, kind: document.querySelector(`#crk-${CSS.escape(input.id.slice(3))}`)?.value || "bug" }; });
  if (!state.projects?.length) { el.innerHTML = '<p class="muted">No client projects yet — create the first one above.</p>'; return; }
  el.innerHTML = state.projects.map((p) => {
    const client = state.clients.find((c) => c.id === p.clientId);
    const allMs = state.missions.filter((m) => m.projectId === p.id);
    const ms = allMs.filter((m) => m.status !== "superseded");
    const supersededCount = allMs.length - ms.length;
    const done = ms.filter((m) => m.status === "done").length;
    const approved = (gate) => state.approvals?.some((a) => a.projectId === p.id && a.gate === gate);
    const deployApproved = approved("deploy");
    const ghConfigured = Boolean(state.settings?.githubConfigured);
    const blockedMs = ms.filter((m) => ["blocked", "failed"].includes(m.status) && (m.recoveryEligible || m.workerRepairEligible || m.workerBlocker || (m.requestCount || 0) < 2 || retryWaitMs(m.nextRetryAt)));
    const codeIds = new Set(ms.filter((m) => m.factory === "code" && m.status === "done").map((m) => m.id));
    const hasCodeBody = (state.artifacts || []).some((a) => a.hasContent && codeIds.has(a.missionId));
    const pushMissing = pushMissingFor(ms, deployApproved, { specApproved: approved("spec"), hasCodeBody });
    const pushReady = pushMissing.length === 0;
    const draftLabel = handoverDraftLabel(p, done, ms.length);
    const stageIdx = Math.max(0, PROJECT_STAGES.indexOf(p.stage));
    const STAGE_LABELS = { intake: "Intake", spec: "Spec", "spec-approval": "Approve spec", build: "Build", qa: "QA check", "deploy-approval": "Approve deploy", handover: "Handover", maintenance: "Maintenance" };
    const stepper = `<div class="pipeline-stepper" aria-label="Pipeline stage ${esc(STAGE_LABELS[p.stage] || p.stage)}">${PROJECT_STAGES.map((st, i) =>
      `<div class="pipe-step ${i < stageIdx ? "done" : i === stageIdx ? "current" : ""}"><div class="pipe-node" aria-hidden="true">${i < stageIdx ? "✓" : i + 1}</div>${esc(STAGE_LABELS[st] || st)}</div>`).join("")}</div>`;
    return `<div class="mission tilt-card"><strong>${esc(p.name)}</strong> <span class="badge">${esc(p.stage)}</span>${stepper}
      <small>${esc(client?.name || "")}${client?.business ? " · " + esc(client.business) : ""} · features: ${esc((p.intake?.features || []).join(", ") || "—")} · tasks ${done}/${ms.length} done${supersededCount ? ` · ${supersededCount} superseded duplicate(s) (recorded, not counted)` : ""} · spec ${approved("spec") ? "approved ✓" : "not approved"} · deploy ${approved("deploy") ? "approved ✓" : "not approved"}</small>
      <div class="acts">
        <button data-pipe="${p.id}" class="primary small">▶ Run pipeline</button>
        ${approved("spec") ? "" : `<button data-gate="${p.id}:spec">✓ Approve spec</button>`}
        ${approved("deploy") ? "" : `<button data-gate="${p.id}:deploy">✓ Approve deploy</button>`}
        <button data-github-push="${p.id}" class="primary small" ${pushReady ? "" : `disabled title="Push locked — missing: ${esc(pushMissing.join("; "))}"`}>⬆ Push to GitHub${pushReady && !ghConfigured ? " (dry-run preview)" : ""}</button>
        <button data-repo-panel="${esc(p.id)}" ${p.github?.url && ghConfigured ? "" : `disabled title="${p.github?.url ? "GitHub not configured on server" : "Push to GitHub first — repo edit unlocks after"}"`}>${p.github?.pr ? "Repo & PR review" : "Edit repo"}</button>
        <button data-report="${p.id}">Progress report</button>
        <button data-handover="${p.id}" ${draftLabel ? `title="Not final — project stage is ${esc(p.stage)}"` : ""}>Handover bundle${draftLabel ? ` (${draftLabel})` : ""}</button>
      </div>
      ${pushReady ? (ghConfigured ? '<small>GitHub configured ✓ — push auto-creates a private repo.</small>' : '<small>GitHub not configured — push is a dry-run preview, nothing is pushed.</small>') : `<small class="push-missing">Push locked — missing: ${esc(pushMissing.join("; "))}.</small>`}
      ${p.github?.url ? `<div class="ev">GitHub: <a href="${safeUrl(p.github.url)}" target="_blank" rel="noopener">${esc(p.github.owner || "")}/${esc(p.github.repo || "")}</a> · branch ${esc(p.github.branch || "")} · commit ${esc(String(p.github.commitSha || "").slice(0, 12))}${p.github.pr ? ` · <a href="${safeUrl(p.github.pr.url)}" target="_blank" rel="noopener">PR #${esc(p.github.pr.number)} (${esc(p.github.pr.state || "open")})</a>` : ""}</div>` : ""}
      ${p.github?.prError ? `<div class="err">PR could not be created: ${esc(p.github.prError)} — the repo/branch is pushed; create the PR manually on GitHub.</div>` : ""}
      ${blockedMs.map((m) => { const wait = retryWaitMs(m.nextRetryAt);
        const ctl = m.workerBlocker?.kind === "human-decision"
          ? `<br><span class="decision-needed">Decision needed: ${esc(m.workerBlocker.decision)} — use the ${esc(m.workerBlocker.control)}</span>`
          : m.workerRepairEligible && m.workerBlocker?.kind === "repair"
            ? ` <button data-worker-repair-project="${m.id}" class="primary small">Repair &amp; requeue (${m.workerRepairCount || 0}/${m.workerRepairCap || 2})</button>`
            : ` <button data-recover-project="${m.id}" class="primary small" ${wait ? `disabled title="Provider backoff — ${esc(retryCountdown(m.nextRetryAt))}"` : ""}>${wait ? `Retry at ${new Date(m.nextRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Recover &amp; run"}</button>`;
        return `<div class="ev">⚠ ${esc(agentName(m.factory))} blocked: ${esc(String(m.blockedReason || "").slice(0, 160))}${wait ? `<br><span class="retry-line">waiting: provider retry at ${esc(m.nextRetryAt)} · retry ${m.providerRetryCount || 0}/${m.providerRetryCap || 6} · ${esc(retryCountdown(m.nextRetryAt))}</span>` : ""}${ctl}</div>`; }).join("")}
      <div class="voice-row"><input id="cr-${p.id}" placeholder="Change request — bug or new feature detail" aria-label="Change request detail" value="${esc(crDrafts[p.id]?.detail || "")}">
      <select id="crk-${p.id}" aria-label="Change request kind">${["bug", "feature", "improvement"].map((k) => `<option value="${k}" ${crDrafts[p.id]?.kind === k ? "selected" : ""}>${k}</option>`).join("")}</select>
      <button data-cr="${p.id}">+ Change request</button></div>
    </div>`;
  }).join("");
  el.querySelectorAll("[id^='cr-']").forEach((input) => input.oninput = () => { crDrafts[input.id.slice(3)] = { detail: input.value, kind: document.querySelector(`#crk-${CSS.escape(input.id.slice(3))}`)?.value || "bug" }; });
  const out = (obj, title = "Project output") => {
    const wrap = $("#projectOutWrap"); wrap.classList.remove("hidden");
    $("#projectOutTitle").textContent = title;
    $("#projectOutSummary").textContent = obj?.label || obj?.nextAction || obj?.summary || obj?.stage
      ? [obj.label, obj.stage && `Stage: ${obj.stage}`, obj.summary, obj.nextAction && `Next: ${obj.nextAction}`].filter(Boolean).join(" · ")
      : "Details are in the Raw JSON below — tap ✕ Close to hide.";
    $("#projectOut").textContent = JSON.stringify(obj, null, 1);
    wrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  el.querySelectorAll("[data-pipe]").forEach((b) => b.onclick = () => act(async () => {
    toast("Pipeline step — one mission, then your verify…");
    const r = await api(`/api/projects/${b.dataset.pipe}/run-pipeline`, { method: "POST", body: JSON.stringify({ step: true }) });
    await load(); out(r, "Pipeline step"); toast(r.nextAction || r.steps?.[r.steps.length - 1] || "Pipeline step done.");
  }));
  el.querySelectorAll("[data-gate]").forEach((b) => b.onclick = () => act(async () => {
    const [pid, gate] = b.dataset.gate.split(":");
    await api(`/api/projects/${pid}/approve`, { method: "POST", body: JSON.stringify({ gate }) }); await load();
  }, "Gate approved. Run pipeline to continue."));
  el.querySelectorAll("[data-github-push]").forEach((b) => b.onclick = () => act(async () => {
    const scope = `github-push:${b.dataset.githubPush}`;
    const r = await api(`/api/projects/${b.dataset.githubPush}/github-push`, { method: "POST", body: JSON.stringify({ idempotencyKey: actionKey(scope) }) });
    clearActionKey(scope);
    await load(); out(r, r.dryRun ? "GitHub push — dry-run preview" : "GitHub push — done");
    toast(r.dryRun ? (r.note || "Dry-run preview — nothing pushed.") : `Pushed to ${r.owner}/${r.repo} · commit ${String(r.commitSha || "").slice(0, 12)}${r.pr ? ` · PR #${r.pr.number} (${r.pr.state || "open"})` : r.prError ? ` · PR failed: ${r.prError}` : ""}`, Boolean(r.prError));
  }, null, b));
  el.querySelectorAll("[data-repo-panel]").forEach((b) => b.onclick = () => openRepoPanel(b.dataset.repoPanel));
  el.querySelectorAll("[data-recover-project]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.recoverProject, { modelId: "flash-lite-3-5" }), null, b));
  el.querySelectorAll("[data-worker-repair-project]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.workerRepairProject, { workerRepair: true }), null, b));
  el.querySelectorAll("[data-report]").forEach((b) => b.onclick = () => act(async () => out(await api(`/api/projects/${b.dataset.report}/report`), "Progress report"), null, b));
  el.querySelectorAll("[data-handover]").forEach((b) => b.onclick = () => act(async () => { const r = await api(`/api/projects/${b.dataset.handover}/handover`); out(r, r.draft ? `Handover bundle — ${r.label || "DRAFT"}` : "Handover bundle"); }, null, b));
  el.querySelectorAll("[data-cr]").forEach((b) => b.onclick = () => act(async () => {
    const detail = document.querySelector(`#cr-${CSS.escape(b.dataset.cr)}`).value.trim();
    if (!detail) { toast("Write the change request detail first.", true); return; }
    const kind = document.querySelector(`#crk-${CSS.escape(b.dataset.cr)}`).value;
    await api(`/api/projects/${b.dataset.cr}/change-requests`, { method: "POST", body: JSON.stringify({ kind, detail }) });
    delete crDrafts[b.dataset.cr]; document.querySelector(`#cr-${CSS.escape(b.dataset.cr)}`).value = ""; await load(); toast("Change request added — work + regression QA missions queued.");
  }));
}
$("#projectForm").onsubmit = (e) => {
  e.preventDefault();
  act(async () => {
    await api("/api/projects", { method: "POST", body: JSON.stringify({
      clientName: $("#clientName").value, business: $("#clientBusiness").value,
      projectName: $("#projectName").value, intake: { features: $("#projectFeatures").value } }) });
    e.target.reset(); await load(); toast("Client project created — Run pipeline to start the spec mission.");
  });
};

const projectOutCloseBtn = $("#projectOutClose");
if (projectOutCloseBtn) projectOutCloseBtn.onclick = () => $("#projectOutWrap")?.classList.add("hidden");


export { renderProjects };
