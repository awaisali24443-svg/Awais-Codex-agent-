// Awais Codex — client projects: pipeline, push gate, repo/PR panel.
import { $, esc, safeUrl, state } from "./state.js";
import { act, actionKey, api, clearActionKey, toast } from "./api.js";
import { load } from "./load.js";
import { agentName, requeueAndRun, retryCountdown, retryWaitMs } from "./missions.js";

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
let repoPreviewSig = null, reviewPreviewFor = null; // fresh-preview proof; any edit/project change voids it
const repoSig = () => JSON.stringify([repoProjectId, repoEdits()]);
function openRepoPanel(projectId) {
  const p = (state.projects || []).find((x) => x.id === projectId);
  if (!p?.github?.url) { toast("Push to GitHub first — repo editing unlocks after that.", true); return; }
  repoProjectId = projectId; repoPreviewSig = null; reviewPreviewFor = null;
  for (const id of ["#repoPath", "#repoFind", "#repoReplace"]) $(id).value = ""; // no stale edit from another project
  $("#repoTitle").textContent = `Repo & PR review — ${p.name}`;
  $("#repoMeta").textContent = `${p.github.owner}/${p.github.repo} · branch ${p.github.branch} · commit ${String(p.github.commitSha || "").slice(0, 12)}${p.github.pr ? ` · PR #${p.github.pr.number}` : " · no PR yet"}. Preview commits nothing. Apply and Post need your tap and are recorded as approved.`;
  $("#repoOut").textContent = "";
  $("#repoPanel").classList.remove("hidden");
  $("#repoPath").focus();
}
function closeRepoPanel() {
  $("#repoPanel")?.classList.add("hidden");
  repoProjectId = null; repoPreviewSig = null; reviewPreviewFor = null;
  // Clear the edit text on close too, not just on open: a stale edit
  // must never sit in the panel waiting for the next project.
  for (const id of ["#repoPath", "#repoFind", "#repoReplace"]) { const el = $(id); if (el) el.value = ""; }
  const out = $("#repoOut"); if (out) out.textContent = "";
}
const repoCloseBtn = $("#repoClose"); if (repoCloseBtn) repoCloseBtn.onclick = closeRepoPanel;
$("#repoPanel")?.addEventListener("click", (e) => { if (e.target.id === "repoPanel") closeRepoPanel(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#repoPanel")?.classList.contains("hidden")) closeRepoPanel(); });
const repoEdits = () => [{ path: $("#repoPath").value.trim(), find: $("#repoFind").value, replace: $("#repoReplace").value }];
const repoPreviewEditBtn = $("#repoPreviewEdit");
if (repoPreviewEditBtn) repoPreviewEditBtn.onclick = (e) => act(async () => {
  const pid = repoProjectId, sig = repoSig();
  const r = await api(`/api/projects/${encodeURIComponent(pid)}/repo-edit`, { method: "POST", body: JSON.stringify({ edits: repoEdits(), dryRun: true }) });
  if (repoProjectId !== pid) return; // panel switched/closed meanwhile: stale preview arms nothing
  repoPreviewSig = sig;
  $("#repoOut").textContent = JSON.stringify(r, null, 2); toast("Preview ready — nothing committed yet.");
}, null, e.currentTarget);
const repoApplyEditBtn = $("#repoApplyEdit");
if (repoApplyEditBtn) repoApplyEditBtn.onclick = (e) => act(async () => {
  if (!repoProjectId || repoPreviewSig !== repoSig()) { toast("Preview this exact edit first — Apply never commits an unpreviewed or changed edit.", true); return; }
  const p = (state.projects || []).find((x) => x.id === repoProjectId);
  if (!confirm(`Commit this edit to ${p?.github?.owner}/${p?.github?.repo} (${repoEdits()[0].path})? This sends approved:true to the server.`)) return;
  const r = await api(`/api/projects/${encodeURIComponent(repoProjectId)}/repo-edit`, { method: "POST", body: JSON.stringify({ edits: repoEdits(), approved: true }) });
  repoPreviewSig = null;
  $("#repoOut").textContent = JSON.stringify(r, null, 2); await load();
  toast(`Edit committed ${String(r.commitSha || "").slice(0, 12)}${r.pr ? ` · PR #${r.pr.number}` : ""}`);
}, null, e.currentTarget);
const repoPreviewReviewBtn = $("#repoPreviewReview");
if (repoPreviewReviewBtn) repoPreviewReviewBtn.onclick = (e) => act(async () => {
  const pid = repoProjectId;
  const r = await api(`/api/projects/${encodeURIComponent(pid)}/pr-review`);
  // Capture-then-check: reading repoProjectId after the await armed
  // "Post review" for whichever project the panel had switched to,
  // without that project's review ever being previewed.
  if (repoProjectId !== pid) return;
  reviewPreviewFor = pid;
  $("#repoOut").textContent = r.body || JSON.stringify(r, null, 2);
  toast(`Review: ${r.verdict} — ${r.blockers} blocker(s). Nothing posted.`, r.blockers > 0);
}, null, e.currentTarget);
const repoPostReviewBtn = $("#repoPostReview");
if (repoPostReviewBtn) repoPostReviewBtn.onclick = (e) => act(async () => {
  if (!repoProjectId || reviewPreviewFor !== repoProjectId) { toast("Preview the review first — Post never submits an unseen review.", true); return; }
  const p = (state.projects || []).find((x) => x.id === repoProjectId);
  if (!confirm(`Post this review to ${p?.github?.owner}/${p?.github?.repo} PR #${p?.github?.pr?.number ?? "?"}?`)) return;
  const r = await api(`/api/projects/${encodeURIComponent(repoProjectId)}/pr-review`, { method: "POST", body: JSON.stringify({ submit: true, approved: true }) });
  reviewPreviewFor = null;
  $("#repoOut").textContent = r.body || JSON.stringify(r, null, 2);
  toast(`Review posted: ${r.verdict} on PR #${r.pr?.number}`);
}, null, e.currentTarget);

function renderProjects() {
  const el = $("#projects"); if (!el) return;
  // Capture cleared inputs too: only-if-value left the old draft in
  // crDrafts, so a cleared change request resurrected on re-render.
  el.querySelectorAll("[id^='cr-']").forEach((input) => {
    const pid = input.id.slice(3);
    if (input.value) crDrafts[pid] = { detail: input.value, kind: document.querySelector(`#crk-${CSS.escape(pid)}`)?.value || "bug" };
    else delete crDrafts[pid];
  });
  if (!state.projects?.length) { el.innerHTML = '<p class="muted" role="status"><strong>No client projects yet.</strong> Create your first project above — spec, build, QA and handover will track here.</p>'; return; }
  el.innerHTML = state.projects.map((p) => {
    const client = state.clients.find((c) => c.id === p.clientId);
    // Studio root links via rootMissionId (root itself stays a
    // personal board card, never stamped projectId).
    const allMs = state.missions.filter((m) => m.projectId === p.id
      || (p.kind === "studio" && m.id === p.rootMissionId));
    const ms = allMs.filter((m) => m.status !== "superseded");
    const supersededCount = allMs.length - ms.length;
    const done = ms.filter((m) => m.status === "done").length;
    const approved = (gate) => (state.approvals || []).some((a) => a.projectId === p.id && a.gate === gate && a.decision === "approved");
    // Mirror server approveGate: no premature gate approval.
    const specReady = ["spec", "spec-approval"].includes(p.stage)
      && ms.some((m) => m.factory === "architect" && m.status === "done");
    const deployReady = ["qa", "deploy-approval"].includes(p.stage);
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
      `<div class="pipe-step ${i < stageIdx ? "done" : i === stageIdx ? "current" : ""}"${i === stageIdx ? ' aria-current="step"' : ""}><div class="pipe-node" aria-hidden="true">${i < stageIdx ? "✓" : i + 1}</div>${esc(STAGE_LABELS[st] || st)}</div>`).join("")}</div>`;
    return `<div class="mission tilt-card"><div class="m-title"><strong>${esc(p.name)}</strong><span class="badge">${esc(STAGE_LABELS[p.stage] || p.stage)}</span></div>${stepper}
      <div class="model-line">${esc(client?.name || "")}${client?.business ? " · " + esc(client.business) : ""} · ${done}/${ms.length} tasks done${supersededCount ? ` · ${supersededCount} superseded duplicate(s) recorded, not counted` : ""}</div>
      <small>Features: ${esc((p.intake?.features || []).join(", ") || "—")} · Spec <span class="badge ${approved("spec") ? "ok" : "warn"}">${approved("spec") ? "Approved ✓" : "Not approved"}</span> · Deploy <span class="badge ${approved("deploy") ? "ok" : "warn"}">${approved("deploy") ? "Approved ✓" : "Not approved"}</span></small>
      <div class="acts">
        <button type="button" data-pipe="${esc(p.id)}" class="primary small">Run pipeline</button>
        ${approved("spec") ? "" : `<button type="button" data-gate="${esc(p.id)}:spec" ${specReady ? "" : `disabled title="Spec approval unlocks after the architect spec is verified done (stage: ${esc(p.stage)})"`}>Approve spec</button>`}
        ${approved("deploy") ? "" : `<button type="button" data-gate="${esc(p.id)}:deploy" ${deployReady ? "" : `disabled title="Deploy approval unlocks at the QA/deploy-approval stage (stage: ${esc(p.stage)})"`}>Approve deploy</button>`}
        <button type="button" data-github-push="${esc(p.id)}" class="${pushReady ? "primary small" : "small-btn"}" ${pushReady ? "" : `disabled title="Push locked — missing: ${esc(pushMissing.join("; "))}"`}>Push to GitHub${pushReady && !ghConfigured ? " (dry-run preview)" : ""}</button>
        <button type="button" data-repo-panel="${esc(p.id)}" ${p.github?.url && ghConfigured ? "" : `disabled title="${p.github?.url ? "GitHub is not configured on the server" : "Push to GitHub first — repo editing unlocks after that"}"`}>${p.github?.pr ? "Repo & PR review" : "Edit repo"}</button>
        <button type="button" data-report="${esc(p.id)}">Progress report</button>
        <button type="button" data-handover="${esc(p.id)}" ${draftLabel ? `title="Not final yet — current stage: ${esc(STAGE_LABELS[p.stage] || p.stage)}"` : ""}>Handover bundle${draftLabel ? ` (${esc(draftLabel)})` : ""}</button>
      </div>
      ${pushReady ? (ghConfigured ? '<small><span class="badge ok">Ready to push</span> GitHub is configured — pushing creates a private repo.</small>' : '<small><span class="badge warn">Dry run</span> GitHub is not configured, so this only previews the push. Nothing is sent.</small>') : `<small class="push-missing"><span class="badge warn">Push locked</span> Still needed: ${esc(pushMissing.join("; "))}.</small>`}
      ${p.github?.url ? `<div class="ev"><strong>GitHub</strong> · <a href="${safeUrl(p.github.url)}" target="_blank" rel="noopener">${esc(p.github.owner || "")}/${esc(p.github.repo || "")} ↗</a> · branch ${esc(p.github.branch || "")} · commit ${esc(String(p.github.commitSha || "").slice(0, 12))}${p.github.pr ? ` · <a href="${safeUrl(p.github.pr.url)}" target="_blank" rel="noopener">PR #${esc(p.github.pr.number)} (${esc(p.github.pr.state || "open")}) ↗</a>` : ""}</div>` : ""}
      ${p.github?.prError ? `<div class="err"><span class="badge bad">PR not created</span> ${esc(p.github.prError)} — the repo and branch are pushed. Create the PR manually on GitHub.</div>` : ""}
      ${blockedMs.map((m) => { const wait = retryWaitMs(m.nextRetryAt);
        const ctl = m.workerBlocker?.kind === "human-decision"
          ? `<br><span class="decision-needed">Your decision is needed: ${esc(m.workerBlocker.decision)} — use the ${esc(m.workerBlocker.control)}.</span>`
          : m.workerRepairEligible && m.workerBlocker?.kind === "repair"
            ? ` <button type="button" data-worker-repair-project="${esc(m.id)}" class="primary small">Repair &amp; requeue (${esc(m.workerRepairCount || 0)}/${esc(m.workerRepairCap || 2)})</button>`
            : ` <button type="button" data-recover-project="${esc(m.id)}" class="primary small" ${wait ? `disabled title="Provider backoff — ${esc(retryCountdown(m.nextRetryAt))}"` : ""}>${wait ? `Retry at ${new Date(m.nextRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "Recover &amp; run"}</button>`;
        return `<div class="ev"><span class="badge bad">Blocked</span> <strong>${esc(agentName(m.factory))}</strong> — ${esc(String(m.blockedReason || "").slice(0, 160))}${wait ? `<br><span class="retry-line">Waiting on the provider — retry at ${esc(m.nextRetryAt)} · attempt ${esc(m.providerRetryCount || 0)}/${esc(m.providerRetryCap || 6)} · ${esc(retryCountdown(m.nextRetryAt))}</span>` : ""}${ctl}</div>`; }).join("")}
      <div class="voice-row"><input id="cr-${esc(p.id)}" placeholder="Describe a change — a bug or a new feature" aria-label="Change request for ${esc(p.name)}" value="${esc(crDrafts[p.id]?.detail || "")}">
      <select id="crk-${esc(p.id)}" aria-label="Change request type for ${esc(p.name)}">${[["bug", "Bug"], ["feature", "Feature"], ["improvement", "Improvement"]].map(([k, label]) => `<option value="${esc(k)}" ${crDrafts[p.id]?.kind === k ? "selected" : ""}>${esc(label)}</option>`).join("")}</select>
      <button type="button" data-cr="${esc(p.id)}">Add change request</button></div>
    </div>`;
  }).join("");
  el.querySelectorAll("[id^='cr-']").forEach((input) => input.oninput = () => { crDrafts[input.id.slice(3)] = { detail: input.value, kind: document.querySelector(`#crk-${CSS.escape(input.id.slice(3))}`)?.value || "bug" }; });
  const out = (obj, title = "Project output") => {
    const wrap = $("#projectOutWrap"); wrap.classList.remove("hidden");
    $("#projectOutTitle").textContent = title;
    $("#projectOutSummary").textContent = obj?.label || obj?.nextAction || obj?.summary || obj?.stage
      ? [obj.label, obj.stage && `Stage: ${obj.stage}`, obj.summary, obj.nextAction && `Next: ${obj.nextAction}`].filter(Boolean).join(" · ")
      : "Details are in the raw JSON below. Use Close to hide this panel.";
    $("#projectOut").textContent = JSON.stringify(obj, null, 1);
    wrap.scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  el.querySelectorAll("[data-pipe]").forEach((b) => b.onclick = () => act(async () => {
    toast("Running one pipeline step — then it is yours to verify…");
    const r = await api(`/api/projects/${encodeURIComponent(b.dataset.pipe)}/run-pipeline`, { method: "POST", body: JSON.stringify({ step: true }) });
    await load(); out(r, "Pipeline step"); toast(r.nextAction || r.steps?.[r.steps.length - 1] || "Pipeline step done.");
  }));
  el.querySelectorAll("[data-gate]").forEach((b) => b.onclick = () => act(async () => {
    const [pid, gate] = b.dataset.gate.split(":");
    if (!["spec", "deploy"].includes(gate)) return;
    const proj = (state.projects || []).find((x) => x.id === pid);
    const okStage = gate === "spec" ? ["spec", "spec-approval"].includes(proj?.stage)
      : ["qa", "deploy-approval"].includes(proj?.stage);
    if (!proj || !okStage) { toast(`Too early to approve the ${gate} gate — project is at stage ${proj?.stage || "unknown"}. Nothing approved.`, true); return; }
    if (!confirm(`Approve the ${gate} gate for “${proj.name}”?`)) return;
    await api(`/api/projects/${encodeURIComponent(pid)}/approve`, { method: "POST", body: JSON.stringify({ gate }) }); await load();
  }, "Gate approved. Run pipeline to continue."));
  el.querySelectorAll("[data-github-push]").forEach((b) => b.onclick = () => act(async () => {
    const scope = `github-push:${b.dataset.githubPush}`;
    const r = await api(`/api/projects/${encodeURIComponent(b.dataset.githubPush)}/github-push`, { method: "POST", body: JSON.stringify({ idempotencyKey: actionKey(scope) }) });
    clearActionKey(scope);
    await load(); out(r, r.dryRun ? "GitHub push — dry-run preview" : "GitHub push — done");
    toast(r.dryRun ? (r.note || "Dry-run preview — nothing pushed.") : `Pushed to ${r.owner}/${r.repo} · commit ${String(r.commitSha || "").slice(0, 12)}${r.pr ? ` · PR #${r.pr.number} (${r.pr.state || "open"})` : r.prError ? ` · PR failed: ${r.prError}` : ""}`, Boolean(r.prError));
  }, null, b));
  el.querySelectorAll("[data-repo-panel]").forEach((b) => b.onclick = () => openRepoPanel(b.dataset.repoPanel));
  el.querySelectorAll("[data-recover-project]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.recoverProject, { modelId: "flash-lite-3-5" }), null, b));
  el.querySelectorAll("[data-worker-repair-project]").forEach((b) => b.onclick = () => act(() => requeueAndRun(b.dataset.workerRepairProject, { workerRepair: true }), null, b));
  el.querySelectorAll("[data-report]").forEach((b) => b.onclick = () => act(async () => out(await api(`/api/projects/${encodeURIComponent(b.dataset.report)}/report`), "Progress report"), null, b));
  el.querySelectorAll("[data-handover]").forEach((b) => b.onclick = () => act(async () => { const r = await api(`/api/projects/${encodeURIComponent(b.dataset.handover)}/handover`); out(r, r.draft ? `Handover bundle — ${r.label || "DRAFT"}` : "Handover bundle"); }, null, b));
  el.querySelectorAll("[data-cr]").forEach((b) => b.onclick = () => act(async () => {
    const detail = document.querySelector(`#cr-${CSS.escape(b.dataset.cr)}`).value.trim();
    if (!detail) { toast("Describe the change first, then add the request.", true); return; }
    const kind = document.querySelector(`#crk-${CSS.escape(b.dataset.cr)}`).value;
    await api(`/api/projects/${encodeURIComponent(b.dataset.cr)}/change-requests`, { method: "POST", body: JSON.stringify({ kind, detail }) });
    delete crDrafts[b.dataset.cr]; document.querySelector(`#cr-${CSS.escape(b.dataset.cr)}`).value = ""; await load(); toast("Change request added — work and regression QA are queued.");
  }));
}
const projectFormEl = $("#projectForm");
if (projectFormEl) projectFormEl.onsubmit = (e) => {
  e.preventDefault();
  act(async () => {
    await api("/api/projects", { method: "POST", body: JSON.stringify({
      clientName: $("#clientName").value, business: $("#clientBusiness").value,
      projectName: $("#projectName").value, intake: { features: $("#projectFeatures").value } }) });
    e.target.reset(); await load(); toast("Project created — run the pipeline to start the spec.");
  });
};

const projectOutCloseBtn = $("#projectOutClose");
if (projectOutCloseBtn) projectOutCloseBtn.onclick = () => $("#projectOutWrap")?.classList.add("hidden");


export { renderProjects };
