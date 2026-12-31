// WAIS Studio — mission cards: run/requeue, status, actions, board, evidence, timeline.
import { $, esc, state } from "./state.js";
import { api, toast } from "./api.js";
import { load } from "./load.js";
import { canRecord, speak, voiceSettings } from "./voice.js";

// Provider-retry countdown text for a blocked card (pure; now injectable).
function retryCountdown(nextRetryAt, now = Date.now()) {
  const t = Date.parse(nextRetryAt || "");
  if (!Number.isFinite(t)) return "";
  const at = new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const ms = t - now;
  if (ms <= 0) return `retry time ${at} has passed — you can retry now`;
  const mins = Math.ceil(ms / 60000);
  return mins < 60 ? `next retry ${at} (in ~${mins} min)` : `next retry ${at} (in ~${Math.floor(mins / 60)}h ${mins % 60}m)`;
}
function retryWaitMs(nextRetryAt, now = Date.now()) {
  const t = Date.parse(nextRetryAt || "");
  return Number.isFinite(t) ? Math.max(0, t - now) : 0;
}
const statusBadgeClass = (s) => s === "done" ? "ok" : ["blocked", "failed"].includes(s) ? "bad" : s === "verify" ? "warn" : "";
// Run THAT queued mission by id (never just "next in factory"), toast
// names the actual mission that ran.
async function runMissionById(id) {
  const before = state?.missions.find((x) => x.id === id);
  const r = await api("/api/run-next", { method: "POST", body: JSON.stringify({ missionId: id, manual: true }) });
  await load();
  const title = r.mission?.title || before?.title || "Task";
  const orchState = r.state || r.orchestration?.state || r.mission?.orchestration?.state;
  const finished = r.mission?.status === "verify" || r.mission?.status === "done" || orchState === "done";
  if (r.ok && finished) toast(`Done — the result for “${title}” is below; verify it to close.`);
  else if (r.ok && ["deadline_pause", "steps_in_flight", "already_running", "claim_wait", "gate_repair"].includes(r.reason))
    toast(`“${title}” is still working${r.total ? ` — team ${r.done ?? 0}/${r.total} steps done` : ""}. It resumes automatically; no need to tap again.`);
  else if (r.ok) toast(`“${title}” update: ${r.detail || r.reason || r.mission?.status || "working"} — the card shows the real status.`);
  else if (r.reason === "antigravity_running") toast(`“${title}” is running in the sandbox — the card auto-polls, no extra request is spent.`);
  else if (r.reason === "queue_empty") toast(`“${title}” is no longer in the queue — check the card status.`, true);
  else toast(`“${title}” did not complete: ${r.detail || r.reason}. The card shows the exact reason.`, true);
  if (voiceSettings().autoRead && r.evidence?.summary) speak(r.evidence.summary);
  return r;
}
// Recovery requeue flow: if backoff still running, show the retry time and
// do not requeue; once nextRetryAt has passed, requeue AND run it — the
// user is never left hunting for a Run button that does not exist.
async function requeueAndRun(id, body = {}) {
  const before = state?.missions.find((x) => x.id === id);
  if (before && retryWaitMs(before.nextRetryAt)) {
    toast(`“${before.title}” — ${retryCountdown(before.nextRetryAt)}; retry only after that time.`, true);
    return null;
  }
  const r = await api(`/api/missions/${id}/requeue`, { method: "POST", body: JSON.stringify(body) });
  await load();
  const m = state.missions.find((x) => x.id === id) || r.mission;
  if (m?.nextRetryAt && retryWaitMs(m.nextRetryAt)) {
    toast(`Queued — “${m.title}” ${retryCountdown(m.nextRetryAt)}.`);
    return r;
  }
  toast(`Requeued — running “${m?.title || before?.title || "Task"}” now…`);
  return runMissionById(id);
}
function missionRetryLine(m) {
  if (!["blocked", "failed"].includes(m.status)) return "";
  const count = m.providerRetryCount || 0, cap = m.providerRetryCap || 6;
  if (!count && !m.nextRetryAt && !m.recoveryEligible) return "";
  const wait = retryWaitMs(m.nextRetryAt);
  return `<div class="retry-line">↻ Provider retry ${count}/${cap}${m.nextRetryAt ? ` · ${esc(retryCountdown(m.nextRetryAt))}` : ""}${wait ? ` · waiting: provider retry at ${esc(m.nextRetryAt)}` : ""}</div>`;
}
const leaseExpired = (m) => m.status === "running" && (!m.lease || !(Number(m.lease.expiresAt) >= Date.now())
  || (Number(m.lease.heartbeatAt || m.lease.claimedAt || 0) > 0
    && Number(m.lease.heartbeatAt || m.lease.claimedAt || 0) < Date.now() - 75000));
const missionRunLabel = (m) => `Run #${String(m.id || "").slice(0, 8)} · ${m.createdAt ? new Date(m.createdAt).toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "time unknown"}${m.submission?.attempt ? ` · plan attempt ${m.submission.attempt}/${m.submission.maxAttempts || 2}` : ""}${m.requestCount ? ` · request ${m.requestCount}` : ""}`;
function missionStatusLine(m) {
  const orch = m.orchestration;
  if (orch?.steps?.length && orch.state !== "done") {
    const done = orch.steps.filter((x) => x.status === "done").length;
    const cur = orch.steps.find((x) => x.status === "running") || orch.steps.find((x) => x.status === "pending");
    if (orch.state === "awaiting_approval") return `<div class="mission-status" role="status">⏸ Team ${done}/${orch.steps.length} — waiting for your approval on the card.</div>`;
    if (orch.state === "blocked" || m.status === "blocked") return `<div class="mission-status" role="status">✗ Team blocked at ${done}/${orch.steps.length} steps — reason and Resume are on this card.</div>`;
    return `<div class="mission-status" role="status">◐ Team working — ${done}/${orch.steps.length} steps done${cur ? `, now ${esc(agentName(cur.owner))}: ${esc(cur.title)}` : ""}. Resumes automatically.</div>`;
  }
  const planning = m.submission?.state === "planning" && !m.plan;
  const stalePlanning = planning && Date.now() - Date.parse(m.submission?.at || 0) >= 65000;
  const text = stalePlanning && m.status === "queued" ? `Planning died (over 65s, no plan) — ${(m.submission?.attempt || 0) >= (m.submission?.maxAttempts || 2) ? "deterministic fallback starting automatically" : `fast auto-replan starting automatically (attempt ${(m.submission?.attempt || 0) + 1}/${m.submission?.maxAttempts || 2})`}. No tap needed; never runs unplanned.`
    : planning && m.status === "queued" ? "Planning… Hydrogen is writing the plan. Card is saved; it runs automatically when planning finishes (fast auto-replan after 65s if planning died)."
    : leaseExpired(m) ? "Runner died / lease expired — tap Reclaim & resume. Sandbox builds resume polling; no silent hold."
    : m.status === "running" ? "Running — wait, auto-updates. Run is unavailable until this finishes."
    : m.status === "verify" ? "Finished — waiting for your verify. Verify & close, or send it back for repair."
    : m.status === "queued" && m.nextRetryAt && Date.parse(m.nextRetryAt) > Date.now() ? `Queued — provider backoff until ${new Date(m.nextRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}; fallback rotates automatically, no manual Reclaim.`
    : m.status === "queued" ? "Queued — tap Run to start it."
    : m.status === "done" ? "Done — verified and closed."
    : ["blocked", "failed"].includes(m.status) ? "Blocked — the reason and recovery options are on this card."
    : "";
  return text ? `<div class="mission-status" role="status">${esc(text)}</div>` : "";
}
// F8 stale warning: 380m-old card looked fresh. 1h threshold; lease-expired
// is stale at any age. Existing fields only (createdAt/orch.startedAt/lease).
const STALE_AFTER_MS = 60 * 60000;
function formatAge(ms) {
  const mins = Math.max(0, Math.floor(ms / 60000));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60), r = mins % 60;
  return r ? `${h}h ${r}m` : `${h}h`;
}
function missionStaleLine(m, now = Date.now()) {
  if (!m || ["done", "superseded"].includes(m.status)) return "";
  const startedMs = Date.parse(m.orchestration?.startedAt || m.createdAt || "");
  const ageMs = Number.isFinite(startedMs) ? now - startedMs : null;
  const age = ageMs !== null && ageMs >= 0 ? formatAge(ageMs) : null;
  let text = "";
  if (leaseExpired(m)) {
    const beatMs = Number(m.lease?.heartbeatAt || m.lease?.claimedAt || 0);
    const silent = beatMs > 0 ? `, no runner heartbeat for ${formatAge(now - beatMs)}` : "";
    text = `⚠ Stale — lease expired${age ? `, task is ${age} old` : ""}${silent}. The runner is gone; tap Reclaim & resume below (auto-resume also retries).`;
  } else if (ageMs !== null && ageMs >= STALE_AFTER_MS) {
    const next = m.status === "verify" ? "It is finished and waiting on you: Verify & close, or send it back for repair."
      : m.status === "queued" ? "It has not started: tap Run, or check the retry/backoff line on the card."
      : ["blocked", "failed"].includes(m.status) ? "It is blocked: the reason and recovery buttons are on this card."
      : "Check the timeline progress below; if it has not moved, the lease/Reclaim path on this card is the recovery.";
    text = `⚠ Stale — ${age} old (over the 1h stale threshold). ${next}`;
  }
  return text ? `<div class="stale-line" role="status">${esc(text)}</div>` : "";
}
// F8: empty column explains why + next action (bare "Empty" read as lost work).
function columnEmptyHtml(status, counts = {}, filterActive = false) {
  if (filterActive) return '<p class="col-empty" role="status">Nothing here matches your search. Clear the search above to see every task.</p>';
  const verify = counts.verify || 0, running = counts.running || 0, queued = counts.queued || 0;
  const text = status === "done"
    ? (verify ? `Nothing closed yet — ${verify} finished result${verify > 1 ? "s are" : " is"} waiting in Verify. Tap “Verify & close” on a result and it moves here.`
      : "Nothing verified yet. Finished work lands in Verify first; after you tap “Verify & close” it moves here. Nothing is lost — check Verify/Working.")
    : status === "verify" ? (running || queued
      ? "No finished results yet — work is still in Working/Queued. Results land here for your verify when they finish."
      : "No finished results waiting. Send a task above; when it finishes it lands here for your verify before Done.")
    : status === "running" ? (queued
      ? "Nothing running right now — queued work below starts with Run (or auto-resume). Finished results appear in Verify."
      : "Nothing running. Write a task above and tap Send; it will appear here while WAIS works.")
    : "Queue is empty. New tasks you send appear here until they start running.";
  return `<p class="col-empty" role="status">${esc(text)}</p>`;
}
function missionActs(m) {
  const wait = retryWaitMs(m.nextRetryAt);
  const waitLabel = wait ? `Retry at ${new Date(m.nextRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : null;
  const dis = wait ? ` disabled title="Provider backoff — ${esc(retryCountdown(m.nextRetryAt))}"` : "";
  const rc = m.requestCount || 0;
  const providerish = m.recoveryEligible || wait > 0 || /Gemini API (403|404|429|503)|\b503\b|UNAVAILABLE|overloaded|quota|tier|permission|timed out|timeout|high demand|Antigravity/i.test(m.blockedReason || "");
  return [
    m.status === "queued" && m.submission?.state === "planning" && !m.plan && Date.now() - Date.parse(m.submission.at || 0) < 65000
      ? `<button class="primary small" disabled>Planning…</button><span class="btn-reason">Run unavailable while Hydrogen plans — this card is already saved.</span>`
      : m.status === "queued" && m.submission?.state === "planning" && !m.plan
      ? `<button class="primary small" disabled>↻ Auto-replanning…</button><span class="btn-reason">Planning died — auto-replan runs by itself, bounded attempts then deterministic fallback. No manual tap; never runs unplanned.</span>`
      : m.status === "queued" ? `<button data-run="${m.id}" class="primary small"${dis}>${wait ? esc(waitLabel) : "▶ Run"}</button>${wait ? `<span class="btn-reason">Run unavailable — provider backoff, ${esc(retryCountdown(m.nextRetryAt))}.</span>` : ""}` : "",
    leaseExpired(m) ? `<button data-run="${m.id}" class="primary small">↻ Reclaim &amp; resume</button><span class="btn-reason">Lease expired — the runner is gone. Reclaim resumes this same task.</span>`
      : m.status === "running" ? `<button class="primary small" disabled title="Running — wait, auto-updates">Running — wait, auto-updates</button><span class="btn-reason">Run is unavailable while this task is running. The card updates itself — no need to tap again.</span>` : "",
    m.antigravity && m.status === "running" ? (m.antigravity.interactionId
      ? `<button data-poll="${m.id}">↻ Poll sandbox</button>`
      : `<button disabled title="Poll unavailable — no sandbox interaction yet">↻ Poll sandbox</button><span class="btn-reason">Poll unavailable — the sandbox has not started an interaction yet.</span>`) : "",
    m.antigravity ? (m.antigravity.environmentId
      ? `<button data-files="${m.id}">⬇ Sandbox files</button>`
      : `<button disabled title="Sandbox files unavailable — no sandbox environment yet">⬇ Sandbox files</button><span class="btn-reason">Sandbox files unavailable — no sandbox environment was created for this task yet.</span>`) : "",
    m.evidence ? `<button data-read="${m.id}">Read result</button>` : "",
    (typeof canRecord === "undefined" || canRecord) ? `<button data-note="${m.id}">Voice note</button>` : `<button disabled title="Voice note recording is not available in this browser">Voice note</button>`,
    m.status === "verify" ? `<button data-verify="${m.id}">✓ Verify &amp; close</button><button data-reject="${m.id}">✗ Send back (repair)</button>` : "",
    ...(m.orchestration?.steps || []).filter((st) => st.requiresApproval && !st.approved && st.status !== "done").map((st) =>
      `<span class="approval-box" role="alert">⏸ Approval needed — Step ${st.n} (${esc(agentName(st.owner))}): ${esc(st.title)}. Deploy/publish/delete/payment step, runs only if you approve.<button data-orch-approve="${m.id}:${st.n}" class="primary small">✓ Approve step ${st.n}</button><button data-orch-reject="${m.id}:${st.n}">✗ Reject</button></span>`),
    m.status === "blocked" && m.orchestration && m.orchestration.state !== "done"
      ? `<button data-run="${m.id}" class="primary small">↻ Resume team (done steps kept)</button>` : "",
    ["blocked", "failed"].includes(m.status) && !m.orchestration && (rc < 2 || m.recoveryEligible || wait > 0)
      ? `<button data-requeue="${m.id}"${dis}>${wait ? esc(waitLabel) : "↻ Requeue &amp; run"}</button>` : "",
    ["blocked", "failed"].includes(m.status) && providerish && (rc < 3 || m.recoveryEligible || wait > 0)
      ? `<button data-recover="${m.id}" class="primary small"${dis}>${wait ? esc(waitLabel) : "Recover &amp; run"}</button>` : "",
    m.workerRepairEligible && m.workerBlocker?.kind === "repair"
      ? `<button data-worker-repair="${m.id}" class="primary small">Repair &amp; requeue (${m.workerRepairCount || 0}/${m.workerRepairCap || 2})</button>` : "",
    m.workerBlocker?.kind === "human-decision"
      ? `<span class="decision-needed">Decision needed: ${esc(m.workerBlocker.decision)} — use the ${esc(m.workerBlocker.control)}</span>` : "",
  ].join("");
}
// Single source of truth for board counts: the column headings and the
// status line both read these, so "N waiting for verify" always equals
// the Verify column count (same specialist, same search filter).
function boardMissions(status) {
  const bf = ($("#boardFilter")?.value || "").toLowerCase();
  return (state?.missions || []).filter((m) => !m.projectId && !m.parentMissionId
    && (m.status === status || (status === "queued" && ["blocked", "failed"].includes(m.status)))
    && (!bf || (m.title + " " + m.objective + " " + m.status).toLowerCase().includes(bf)));
}
function boardCounts() {
  return { queued: boardMissions("queued").length, running: boardMissions("running").length,
    verify: boardMissions("verify").length, done: boardMissions("done").length,
    blocked: boardMissions("queued").filter((m) => ["blocked", "failed"].includes(m.status)).length };
}
// Small evidence line on each result card: plan summary, the specialists
// on the plan steps, and the skills used. Defensive about plan shape —
// the backend owns it; absent fields simply don't render.
const AGENT_NAMES = { "main-office": "Main Office", architect: "Architect", code: "Code", qa: "QA",
  research: "Research", design: "Design", security: "Security", deploy: "Deploy", video: "Video", study: "Study" };
function agentName(slug) {
  return AGENT_NAMES[slug] || state?.factories?.find((x) => x.slug === slug)?.name?.replace(" Factory", "")
    || String(slug || "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}
function missionEvidenceLine(m) {
  const plan = m.plan || m.hydrogenPlan || m.evidence?.plan || null;
  const summary = m.planSummary || plan?.summary || plan?.objective || "";
  const steps = m.planSteps || plan?.steps || [];
  const owners = [...new Set((Array.isArray(steps) ? steps : [])
    .map((st) => st?.owner || st?.factory || st?.specialist || st?.agent).filter(Boolean).map(agentName))];
  const skillHow = new Map();
  for (const x of [...(m.evidence?.skills_applied || []), ...(m.skillsApplied || [])]) {
    const name = x?.skill || x; if (name && x?.how && !skillHow.has(name)) skillHow.set(name, String(x.how));
  }
  const skillNames = [...new Set([
    ...(m.evidence?.skills_applied || []).map((x) => x?.skill || x),
    ...(m.skillsApplied || []).map((x) => x?.skill || x),
    ...(m.injectedSkills || []).map((x) => x?.skill || x?.name || x),
  ].filter(Boolean))].map((name) => {
    const how = skillHow.get(name);
    return how ? `${name} — ${how.length > 140 ? how.slice(0, 140) + "…" : how}` : name;
  });
  const bits = [];
  const orch = m.orchestration;
  if (orch?.steps?.length) {
    const done = orch.steps.filter((s) => s.status === "done").length;
    bits.push(`Team: ${done}/${orch.steps.length} steps done (${orch.steps.map((s) => `${agentName(s.owner)} ${s.status === "done" ? "✓" : s.status}`).join(", ")})`);
    if (orch.skillsLoaded?.length) bits.push(`Orchestration skills: ${orch.skillsLoaded.join(", ")}`);
  }
  if (summary) bits.push(`Plan: ${summary}`);
  if (owners.length) bits.push(`Specialists: ${owners.join(", ")}`);
  if (skillNames.length) bits.push(`Skills used: ${skillNames.join(", ")}`);
  return bits.length ? `<div class="evidence-line">${esc(bits.join(" · "))}</div>` : "";
}

function liveThinkingHtml(m) {
  // Child step thinking mirrors to root server-side; also aggregate here
  // for older cards so thinking is visible on the card user watches.
  let t = m.liveThinking;
  if (!t?.text) {
    const kids = (state?.missions || []).filter((x) => (x.rootMissionId === m.id || x.parentMissionId === m.id) && x.liveThinking?.text)
      .sort((a, b) => Date.parse(b.liveThinking.at || 0) - Date.parse(a.liveThinking.at || 0));
    if (kids.length) t = { ...kids[0].liveThinking, fromFactory: kids[0].factory };
  }
  if (!t?.text) return "";
  const fresh = Date.now() - Date.parse(t.at || 0) < 120000;
  return `<details class="thinking" data-details-key="${esc(m.id)}:thinking" ${fresh ? "open" : ""}><summary>${fresh ? '<span class="think-dot" aria-hidden="true"></span>' : "💭"} ${fresh ? "Thinking live" : "Thinking"}${t.fromFactory ? " · " + esc(agentName(t.fromFactory)) : ""} · ${esc(t.model || "")} <small>(thought summary)</small></summary><div class="thinking-text">${esc(t.text)}</div></details>`;
}
function missionTimeline(m) {
  const o = m.orchestration; if (!o?.steps?.length) return liveThinkingHtml(m);
  const icon = { done: "✓", running: "◐", pending: "○", failed: "✗", blocked: "⏸" };
  const rows = o.steps.map((st) => `<li class="tl-step tl-${esc(st.status)}"><span class="tl-dot" aria-hidden="true">${icon[st.status] || "○"}</span><span class="tl-main"><strong>${esc(agentName(st.owner))}</strong> · ${esc(st.title)} <small>${esc(st.status)}${st.attempts ? ` · attempt ${st.attempts}` : ""}${st.requiresApproval && !st.approved ? " · approval needed" : ""}</small>${st.progress ? `<span class="tl-summary">⏳ ${esc(st.progress.note || "working")} · checked ${st.progress.polls || 0}×${st.progress.lastPolledAt ? ` · last check ${esc(String(st.progress.lastPolledAt).slice(11,19))}` : ""}</span>` : ""}${st.summary ? `<span class="tl-summary">${esc(String(st.summary).slice(0, 180))}${String(st.summary).length > 180 ? "…" : ""}</span>` : ""}${st.error ? `<span class="tl-error">${esc(String(st.error).slice(0, 180))}${String(st.error).length > 180 ? "…" : ""}</span>` : ""}</span></li>`).join("");
  const stateLabel = { awaiting_approval: "⏸ Waiting for your approval", running: "◐ Team working", done: "✓ Team done", blocked: "✗ Blocked — reason on card" }[o.state] || o.state;
  const doneN = o.steps.filter((x) => x.status === "done").length;
  const started = o.startedAt ? Date.parse(o.startedAt) : null;
  const endMs = o.state === "running" ? Date.now() : (o.finishedAt ? Date.parse(o.finishedAt) : null);
  const elapsedSec = started && endMs ? Math.max(0, Math.round((endMs - started) / 1000)) : null;
  const elapsed = elapsedSec !== null ? ` · ${elapsedSec >= 60 ? Math.floor(elapsedSec/60) + "m " + (elapsedSec%60) + "s" : elapsedSec + "s"} elapsed` : "";
  const bar = `<div class="tl-bar" role="progressbar" aria-valuenow="${doneN}" aria-valuemax="${o.steps.length}" aria-label="Team progress ${doneN} of ${o.steps.length} steps"><span style="transform:scaleX(${o.steps.length ? (doneN / o.steps.length).toFixed(3) : 0})"></span></div>`;
  const current = o.steps.find((x) => x.status === "running");
  const nowLine = current ? ` · now ${esc(agentName(current.owner))}` : "";
  // Preview per run: each checkpoint version links to its saved artifact
  // (hash match against registry) — Replit/v0-style version previews.
  const previews = [];
  for (const cp of o.checkpoints || []) for (const h of cp.artifactHashes || []) {
    const reg = (state?.artifacts || []).find((a) => a.hasContent && String(a.sha256 || "").startsWith(h.hash));
    if (reg && !previews.some((x) => x.id === reg.id))
      previews.push(`<a class="preview-chip" href="/preview/${esc(reg.id)}" target="_blank" rel="noopener">▶ step ${esc(cp.afterStep)} · ${esc(h.name)}</a>`);
  }
  const previewRow = previews.length ? `<div class="preview-per-run"><small>Preview per run:</small>${previews.join("")}</div>` : "";
  return liveThinkingHtml(m) + bar + `<details class="timeline" data-details-key="${esc(m.id)}:timeline" ${["awaiting_approval", "running"].includes(o.state) ? "open" : ""}><summary>${esc(stateLabel)} · ${doneN}/${o.steps.length} steps${nowLine}${esc(elapsed)}</summary><ol class="tl-list">${rows}</ol>${previewRow}</details>`;
}

export { AGENT_NAMES, agentName, boardCounts, boardMissions, columnEmptyHtml, formatAge, leaseExpired,
  missionActs, missionEvidenceLine, missionRetryLine, missionRunLabel, missionStaleLine,
  missionStatusLine, missionTimeline, requeueAndRun, retryCountdown, retryWaitMs, runMissionById,
  STALE_AFTER_MS, statusBadgeClass };
