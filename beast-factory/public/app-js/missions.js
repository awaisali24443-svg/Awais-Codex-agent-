// Awais Codex — mission cards: run/requeue, status, actions, board, evidence, timeline.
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
const statusBadgeClass = (s) => s === "done" ? "ok" : ["blocked", "failed"].includes(s) ? "bad" : s === "verify" ? "warn" : s === "running" ? "is-live" : "is-queued";
// Human status label for badges/timeline (raw status stays in data-status).
const STATUS_LABELS = { queued: "Queued", running: "Working", verify: "Ready to verify", done: "Done", blocked: "Blocked", failed: "Failed", superseded: "Replaced" };
const statusLabel = (s) => STATUS_LABELS[s] || String(s || "");
// Run THAT queued mission by id (never just "next in factory"), toast
// names the actual mission that ran.
async function runMissionById(id) {
  const before = state?.missions.find((x) => x.id === id);
  const r = await api("/api/run-next", { method: "POST", body: JSON.stringify({ missionId: id, manual: true }) });
  await load();
  const title = r.mission?.title || before?.title || "Task";
  const orchState = r.state || r.orchestration?.state || r.mission?.orchestration?.state;
  const finished = r.mission?.status === "verify" || r.mission?.status === "done" || orchState === "done";
  if (r.ok && finished) toast(`Done — “${title}” is ready to verify below.`);
  else if (r.ok && ["deadline_pause", "steps_in_flight", "already_running", "claim_wait", "gate_repair"].includes(r.reason))
    toast(`“${title}” is still working${r.total ? ` — ${r.done ?? 0}/${r.total} steps done` : ""}. No need to tap again.`);
  else if (r.ok) toast(`“${title}”: ${r.detail || r.reason || r.mission?.status || "working"}. See the card for status.`);
  else if (r.reason === "antigravity_running") toast(`“${title}” is running in the sandbox. The card updates itself.`);
  else if (r.reason === "queue_empty") toast(`“${title}” is no longer queued. Check the card.`, true);
  else toast(`“${title}” did not finish: ${r.detail || r.reason}. See the card for details.`, true);
  if (voiceSettings().autoRead && r.evidence?.summary) speak(r.evidence.summary);
  return r;
}
// Recovery requeue flow: if backoff still running, show the retry time and
// do not requeue; once nextRetryAt has passed, requeue AND run it — the
// user is never left hunting for a Run button that does not exist.
async function requeueAndRun(id, body = {}) {
  const before = state?.missions.find((x) => x.id === id);
  if (before && retryWaitMs(before.nextRetryAt)) {
    toast(`“${before.title}” — ${retryCountdown(before.nextRetryAt)}. Please wait until then.`, true);
    return null;
  }
  const r = await api(`/api/missions/${encodeURIComponent(id)}/requeue`, { method: "POST", body: JSON.stringify(body) });
  await load();
  const m = state.missions.find((x) => x.id === id) || r.mission;
  if (m?.nextRetryAt && retryWaitMs(m.nextRetryAt)) {
    toast(`Queued — “${m.title}” ${retryCountdown(m.nextRetryAt)}.`);
    return r;
  }
  toast(`Requeued — running “${m?.title || before?.title || "Task"}” now.`);
  return runMissionById(id);
}
function missionRetryLine(m) {
  if (!["blocked", "failed"].includes(m.status)) return "";
  const count = m.providerRetryCount || 0, cap = m.providerRetryCap || 6;
  if (!count && !m.nextRetryAt && !m.recoveryEligible) return "";
  const wait = retryWaitMs(m.nextRetryAt);
  return `<div class="retry-line" role="status">Provider retry ${esc(count)}/${esc(cap)}${m.nextRetryAt ? ` · ${esc(retryCountdown(m.nextRetryAt))}` : ""}${wait ? ` · waiting: provider retry at ${esc(m.nextRetryAt)}` : ""}</div>`;
}
// Approval wait / recorded future resume is a deliberate pause, not a
// dead runner: pauseLease expires the lease on purpose. Never show
// stale/Reclaim then. Heartbeat threshold 180s (beat 60s + flush margin).
const leaseExpired = (m) => m?.status === "running"
  && m.orchestration?.state !== "awaiting_approval"
  && !(m.orchestration?.nextResumeAt && Date.parse(m.orchestration.nextResumeAt) > Date.now())
  && (!m.lease || !(Number(m.lease.expiresAt) >= Date.now())
    || (Number(m.lease.heartbeatAt || m.lease.claimedAt || 0) > 0
      && Number(m.lease.heartbeatAt || m.lease.claimedAt || 0) < Date.now() - 180000));
const missionRunLabel = (m) => `Run #${String(m.id || "").slice(0, 8)} · ${m.createdAt ? new Date(m.createdAt).toLocaleString([], { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "time unknown"}${m.submission?.attempt ? ` · plan attempt ${m.submission.attempt}/${m.submission.maxAttempts || 2}` : ""}${m.requestCount ? ` · request ${m.requestCount}` : ""}`;
function missionStatusLine(m) {
  const orch = m.orchestration;
  if (orch?.steps?.length && orch.state !== "done") {
    const done = orch.steps.filter((x) => x.status === "done").length;
    const cur = orch.steps.find((x) => x.status === "running") || orch.steps.find((x) => x.status === "pending");
    if (orch.state === "awaiting_approval") return `<div class="mission-status is-waiting" role="status">Team ${done}/${orch.steps.length} — waiting for your approval below.</div>`;
    if (orch.state === "blocked" || m.status === "blocked") return `<div class="mission-status is-blocked" role="status">Team blocked at ${done}/${orch.steps.length} steps — see the reason and Resume below.</div>`;
    return `<div class="mission-status is-working" role="status">Team working — ${done}/${orch.steps.length} steps done${cur ? `. Now: ${esc(agentName(cur.owner))} — ${esc(cur.title)}` : ""}.</div>`;
  }
  const planning = m.submission?.state === "planning" && !m.plan;
  const stalePlanning = planning && Date.now() - Date.parse(m.submission?.at || 0) >= 65000;
  const text = stalePlanning && m.status === "queued" ? `Planning stopped (over 65s, no plan) — ${(m.submission?.attempt || 0) >= (m.submission?.maxAttempts || 2) ? "a fallback plan starts automatically" : `replanning automatically (attempt ${(m.submission?.attempt || 0) + 1}/${m.submission?.maxAttempts || 2})`}. No tap needed.`
    : planning && m.status === "queued" ? "Planning — writing the plan now. This card is saved and runs automatically when the plan is ready."
    : leaseExpired(m) ? "Work stopped — tap Resume to continue this task."
    : m.status === "running" ? "Working — this card updates itself."
    : m.status === "verify" ? "Finished — ready for your verify. Verify & close, or send it back for repair."
    : m.status === "queued" && m.nextRetryAt && Date.parse(m.nextRetryAt) > Date.now() ? `Queued — waiting to retry at ${new Date(m.nextRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}. It restarts automatically.`
    : m.status === "queued" ? "Queued — tap Run to start it."
    : m.status === "done" ? "Done — verified and closed."
    : ["blocked", "failed"].includes(m.status) ? "Blocked — see the reason and recovery options below."
    : "";
  const tone = ["blocked", "failed"].includes(m.status) || leaseExpired(m) ? " is-blocked" : m.status === "verify" ? " is-waiting" : m.status === "done" ? " is-done" : " is-working";
  return text ? `<div class="mission-status${tone}" role="status">${esc(text)}</div>` : "";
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
  if (m.orchestration?.state === "awaiting_approval") return "";
  if (m.orchestration?.nextResumeAt && Date.parse(m.orchestration.nextResumeAt) > now) return "";
  const startedMs = Date.parse(m.orchestration?.startedAt || m.createdAt || "");
  const ageMs = Number.isFinite(startedMs) ? now - startedMs : null;
  const age = ageMs !== null && ageMs >= 0 ? formatAge(ageMs) : null;
  let text = "";
  if (leaseExpired(m)) {
    const beatMs = Number(m.lease?.heartbeatAt || m.lease?.claimedAt || 0);
    const silent = beatMs > 0 ? `, no runner heartbeat for ${formatAge(now - beatMs)}` : "";
    text = `Waiting a long time${age ? `, task is ${age} old` : ""}${silent}. Work stopped; tap Resume below.`;
  } else if (ageMs !== null && ageMs >= STALE_AFTER_MS) {
    const next = m.status === "verify" ? "It is finished and waiting on you: Verify & close, or send it back for repair."
      : m.status === "queued" ? "It has not started: tap Run, or check the retry/backoff line on the card."
      : ["blocked", "failed"].includes(m.status) ? "It is blocked: see the reason and recovery buttons below."
      : "Check the timeline progress below; if it has not moved, Resume on this card is the recovery.";
    text = `Stale — ${age} old (over the 1h stale threshold). ${next}`;
  }
  return text ? `<div class="stale-line" role="status"><strong>Needs attention.</strong> ${esc(text)}</div>` : "";
}
// F8: empty column explains why + next action (bare "Empty" read as lost work).
function columnEmptyHtml(status, counts = {}, filterActive = false) {
  if (filterActive) return '<p class="col-empty" role="status">Nothing here matches your search. Clear the search to see every task.</p>';
  const verify = counts.verify || 0, running = counts.running || 0, queued = counts.queued || 0;
  const text = status === "done"
    ? (verify ? `Nothing closed yet — ${verify} finished result${verify > 1 ? "s are" : " is"} waiting in Verify. Tap “Verify & close” on a result and it moves here.`
      : "Nothing verified yet. Finished work lands in Verify first; after you tap “Verify & close” it moves here.")
    : status === "verify" ? (running || queued
      ? "Nothing to verify yet — work is still in Working/Queued. Results land here when they finish."
      : "Nothing to verify. Send a task above; finished results land here before Done.")
    : status === "running" ? (queued
      ? "Nothing working right now. Queued tasks start with Run; finished results appear in Verify."
      : "Nothing working yet. Write a task above and tap Send; it appears here while Awais Codex works.")
    : "Queue is empty. New tasks appear here until they start.";
  return `<p class="col-empty" data-column="${esc(status)}" role="status">${esc(text)}</p>`;
}
// Premature-approval guard (H4): a step is approvable ONLY when the team
// is actually paused on it — orchestration awaiting_approval, every prior
// step done, and this is the first unfinished step. Strict booleans only:
// requiresApproval:"false"/1 never demands approval and approved:"false"
// (truthy string) never counts as approved.
function approvableStep(m) {
  const o = m?.orchestration;
  if (!o || o.state !== "awaiting_approval" || !Array.isArray(o.steps)) return null;
  const st = o.steps.find((x) => x && x.status !== "done");
  if (!st || st.requiresApproval !== true || st.approved === true) return null;
  if (!["pending", "blocked"].includes(st.status)) return null;
  return st;
}
function missionActs(m) {
  const wait = retryWaitMs(m.nextRetryAt);
  const waitLabel = wait ? `Retry at ${new Date(m.nextRetryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : null;
  const dis = wait ? ` disabled title="Provider backoff — ${esc(retryCountdown(m.nextRetryAt))}"` : "";
  const rc = m.requestCount || 0;
  const providerish = m.recoveryEligible || wait > 0 || /Gemini API (403|404|429|503)|\b503\b|UNAVAILABLE|overloaded|quota|tier|permission|timed out|timeout|high demand|Antigravity/i.test(m.blockedReason || "");
  return [
    m.status === "queued" && m.submission?.state === "planning" && !m.plan && Date.now() - Date.parse(m.submission.at || 0) < 65000
      ? `<button class="primary small" disabled aria-disabled="true">Planning…</button><span class="btn-reason">Saved — runs automatically when the plan is ready.</span>`
      : m.status === "queued" && m.submission?.state === "planning" && !m.plan
      ? `<button class="primary small" disabled aria-disabled="true">Replanning…</button><span class="btn-reason">Planning stopped, so a new plan is being written automatically. No tap needed.</span>`
      : m.status === "queued" ? `<button data-run="${esc(m.id)}" class="primary small"${dis}>${wait ? esc(waitLabel) : "▶ Run"}</button>${wait ? `<span class="btn-reason">Waiting to retry — ${esc(retryCountdown(m.nextRetryAt))}.</span>` : ""}` : "",
    leaseExpired(m) ? `<button data-run="${esc(m.id)}" class="primary small">Resume</button><span class="btn-reason">Work stopped. This resumes the same task.</span>`
      : m.status === "running" ? `<button class="primary small" disabled aria-disabled="true" title="Working — this card updates itself">Working…</button><span class="btn-reason">This card updates itself — no need to tap again.</span>` : "",
    m.antigravity && m.status === "running" ? (m.antigravity.interactionId
      ? `<button data-poll="${esc(m.id)}">Check sandbox</button>`
      : `<button disabled aria-disabled="true" title="Check unavailable — the sandbox has not started yet">Check sandbox</button><span class="btn-reason">The sandbox has not started yet.</span>`) : "",
    m.antigravity ? (m.antigravity.environmentId
      ? `<button data-files="${esc(m.id)}">Sandbox files</button>`
      : `<button disabled aria-disabled="true" title="Sandbox files unavailable — no sandbox yet">Sandbox files</button><span class="btn-reason">No sandbox was created for this task yet.</span>`) : "",
    m.evidence ? `<button data-read="${esc(m.id)}">Read result</button>` : "",
    (typeof canRecord === "undefined" || canRecord) ? `<button data-note="${esc(m.id)}">Voice note</button>` : `<button disabled title="Voice note recording is not available in this browser">Voice note</button>`,
    m.status === "verify" ? `<button data-verify="${esc(m.id)}" class="primary small">Verify &amp; close</button><button data-reject="${esc(m.id)}">Send back for repair</button>` : "",
    ...(() => { const st = typeof approvableStep === "function" ? approvableStep(m) : null;
      if (!st) return [];
      const detail = [st.detail, st.command, st.target].filter((x) => typeof x === "string" && x.trim())
        .map((x) => `<br><small>${esc(x)}</small>`).join("");
      return [`<span class="approval-box" role="alert"><strong>Approval needed</strong> — Step ${esc(st.n)} (${esc(agentName(st.owner))}): ${esc(st.title)}.${detail} This step runs only if you approve it.<button type="button" data-orch-approve="${esc(m.id)}:${esc(st.n)}" class="primary small">Approve step ${esc(st.n)}</button><button type="button" data-orch-reject="${esc(m.id)}:${esc(st.n)}">Reject</button></span>`];
    })(),
    m.status === "blocked" && m.orchestration && m.orchestration.state !== "done"
      ? `<button data-run="${esc(m.id)}" class="primary small">Resume team</button><span class="btn-reason">Finished steps are kept.</span>` : "",
    ["blocked", "failed"].includes(m.status) && !m.orchestration && (rc < 2 || m.recoveryEligible || wait > 0)
      ? `<button data-requeue="${esc(m.id)}"${dis}>${wait ? esc(waitLabel) : "Requeue &amp; run"}</button>` : "",
    ["blocked", "failed"].includes(m.status) && providerish && (rc < 3 || m.recoveryEligible || wait > 0)
      ? `<button data-recover="${esc(m.id)}" class="primary small"${dis}>${wait ? esc(waitLabel) : "Recover &amp; run"}</button>` : "",
    m.workerRepairEligible && m.workerBlocker?.kind === "repair"
      ? `<button data-worker-repair="${esc(m.id)}" class="primary small">Repair &amp; requeue (${esc(m.workerRepairCount || 0)}/${esc(m.workerRepairCap || 2)})</button>` : "",
    m.workerBlocker?.kind === "human-decision"
      ? `<span class="decision-needed" role="alert"><strong>Decision needed:</strong> ${esc(m.workerBlocker.decision)} — use the ${esc(m.workerBlocker.control)}.</span>` : "",
  ].join("");
}
// Single source of truth for board counts: the column headings and the
// status line both read these, so "N waiting for verify" always equals
// the Verify column count (same specialist, same search filter).
function boardMissions(status) {
  const bf = ($("#boardFilter")?.value || "").toLowerCase();
  // Studio visibility projects link via rootMissionId; roots stamped
  // projectId by the old finalize path stay on the board (live tutor
  // card vanished at 4/4 -> verify) until the server heal unlinks
  // them. Client-pipeline project missions stay off the Studio board.
  const studioRoots = new Set((state?.projects || [])
    .filter((p) => p.kind === "studio").map((p) => p.rootMissionId));
  return (state?.missions || []).filter((m) => (!m.projectId || studioRoots.has(m.id)) && !m.parentMissionId
    && (m.status === status || (status === "queued" && ["blocked", "failed"].includes(m.status))
      || (status === "done" && m.status === "superseded"))
    && (!bf || (m.title + " " + m.objective + " " + m.status).toLowerCase().includes(bf)));
}
function boardCounts() {
  const runningCards = boardMissions("running");
  const approval = runningCards.filter((m) => m.orchestration?.state === "awaiting_approval").length;
  return { queued: boardMissions("queued").length,
    running: runningCards.length - approval, approval,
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
    bits.push(`Team: ${done}/${orch.steps.length} steps done (${orch.steps.map((s) => `${agentName(s.owner)} ${s.status === "done" ? "done" : s.status}`).join(", ")})`);
    if (orch.skillsLoaded?.length) bits.push(`Skills loaded: ${orch.skillsLoaded.join(", ")}`);
  }
  if (summary) bits.push(`Plan: ${summary}`);
  if (owners.length) bits.push(`Specialists: ${owners.join(", ")}`);
  if (skillNames.length) bits.push(`Skills used: ${skillNames.join(", ")}`);
  return bits.length ? `<div class="evidence-line">${bits.map((b) => `<span class="evidence-part">${esc(b)}</span>`).join('<span class="evidence-sep" aria-hidden="true"> · </span>')}</div>` : "";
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
  return `<details class="thinking" data-details-key="${esc(m.id)}:thinking" ${fresh ? "open" : ""}><summary>${fresh ? '<span class="think-dot" aria-hidden="true"></span>' : ""}${fresh ? "Thinking live" : "Thinking"}${t.fromFactory ? " · " + esc(agentName(t.fromFactory)) : ""}${t.model ? " · " + esc(t.model) : ""} <small>summary</small></summary><div class="thinking-text">${esc(t.text)}</div></details>`;
}
function missionTimeline(m) {
  const o = m.orchestration; if (!o?.steps?.length) return liveThinkingHtml(m);
  const icon = { done: "✓", running: "•", pending: "○", failed: "×", blocked: "!" };
  const rows = o.steps.map((st) => `<li class="tl-step tl-${esc(st.status)}"><span class="tl-dot" aria-hidden="true">${icon[st.status] || "○"}</span><span class="tl-main"><strong>${esc(agentName(st.owner))}</strong> · ${esc(st.title)} <small>${esc(statusLabel(st.status) || st.status)}${st.attempts ? ` · attempt ${esc(st.attempts)}` : ""}${st.requiresApproval === true && st.approved !== true && st.status !== "done" ? " · approval needed" : ""}</small>${st.progress ? `<span class="tl-summary">${esc(st.progress.note || "Working")} · checked ${esc(st.progress.polls || 0)}×${st.progress.lastPolledAt ? ` · last check ${esc(String(st.progress.lastPolledAt).slice(11,19))}` : ""}</span>` : ""}${st.summary ? `<span class="tl-summary">${esc(String(st.summary).slice(0, 180))}${String(st.summary).length > 180 ? "…" : ""}</span>` : ""}${st.error ? `<span class="tl-error">${esc(String(st.error).slice(0, 180))}${String(st.error).length > 180 ? "…" : ""}</span>` : ""}</span></li>`).join("");
  const stateLabel = { awaiting_approval: "Waiting for your approval", running: "Team working", done: "Team done", blocked: "Blocked — see reason above" }[o.state] || o.state;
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
      previews.push(`<a class="preview-chip" href="/preview/${esc(encodeURIComponent(reg.id))}" target="_blank" rel="noopener">Step ${esc(cp.afterStep)} preview · ${esc(h.name)}</a>`);
  }
  const previewRow = previews.length ? `<div class="preview-per-run"><small>Previews:</small>${previews.join("")}</div>` : "";
  return liveThinkingHtml(m) + bar + `<details class="timeline" data-details-key="${esc(m.id)}:timeline" ${["awaiting_approval", "running"].includes(o.state) ? "open" : ""}><summary>${esc(stateLabel)} · ${doneN}/${o.steps.length} steps${nowLine}${esc(elapsed)}</summary><ol class="tl-list">${rows}</ol>${previewRow}</details>`;
}

export { AGENT_NAMES, agentName, approvableStep, boardCounts, boardMissions, columnEmptyHtml, formatAge, leaseExpired,
  missionActs, missionEvidenceLine, missionRetryLine, missionRunLabel, missionStaleLine,
  missionStatusLine, missionTimeline, requeueAndRun, retryCountdown, retryWaitMs, runMissionById,
  STALE_AFTER_MS, statusBadgeClass, statusLabel };
