// Evidence finishing: block-on-model-error + validate/register/complete,
// incl. the bounded auto-QA team-bus trigger on validation failure.
import { validateEvidence, rawReplySnippet, registerEvidenceArtifacts, salvageArtifactBodies, normalizeEvidence } from "../evidence/backend.js";
import { PROVIDER_RETRY_CAP } from "../missions/backend.js";
import { redactSecrets } from "../security/backend.js";
import { createServiceRequest } from "../team-bus/backend.js";
import { recordProviderOutcome } from "../reliability/backend.js";
import { classifyProviderError } from "./provider-call.js";

export function blockModelError(engine, mission, e, what, { now = Date.now, random = Math.random } = {}) {
  const fence = { workerId: mission.lease?.owner || null, token: mission.lease?.token || null };
  // Stale runner blocks/spends nothing on the new owner's mission.
  if ((fence.workerId != null || fence.token != null) && !engine.leaseFenceOk(mission.id, fence))
    return { ok: false, reason: "claim_lost", detail: "lease lost — stale runner did not block this mission" };
  const cur = engine.store.get("missions", mission.id);
  const lastModelId = cur?.requests?.at(-1)?.modelId;
  if (classifyProviderError(e)) recordProviderOutcome(engine.store, lastModelId, false, now());
  engine.spendQuota(mission, "confirmed", { ...fence, requestNumber: cur?.requestCount || null });
  const detail = redactSecrets(e.name === "TimeoutError" || e.name === "AbortError" ? `${what} request timed out` : e.message);
  const pf = classifyProviderError(e);
  const quota429 = /Gemini API 429\b/.test(detail);
  const retry = e.retryDelaySec ?? detail.match(/retryDelay"?\s*[:=]\s*"?([0-9.]+)s/i)?.[1];
  const tierHint = quota429 && e.perDayQuota ? ` — Google daily quota (429 PerDay${e.quotaId ? `, quotaId ${e.quotaId}` : ""}); same model resets midnight Pacific (~1pm PKT), auto-recovery rotates to a different fallback model within caps`
    : quota429 ? ` — Google quota/rate limit (429)${retry ? `, retry after ~${retry}s` : ""}; auto-recovery rotates model (bounded ladder cap ${PROVIDER_RETRY_CAP})`
    : pf?.kind === "input-limit" ? " — input limit: auto-recovery compacts context and rotates model within caps"
    : pf || /Gemini API (403|404)/.test(detail)
    ? " — recovery: provider-recovery requeue on this card rotates to the next model (switching spends no quota)"
    : "";
  engine.blockMission(mission.id, `${what} request failed: ${detail}${tierHint}`,
    { providerFailure: pf, now: now(), random, ...fence });
  return { ok: false, reason: "model_error", detail };
}
export function finishEvidence(engine, mission, { workerId, leaseToken = null, requestNumber = null, pack, evidence, rawText, key, mock }) {
  // Fence is the RUNNER's token (snapshot/caller), never read back from
  // the store: reading the current owner's token let a stale runner
  // complete a mission it had lost (audit P1).
  const fence = { workerId, token: leaseToken ?? mission.lease?.token ?? null };
  // Fence BEFORE any side effect (outcome/spend/block/artifacts): a
  // runner that lost the lease mid-call must not finish, block or file
  // work on the new owner's mission. The new owner re-polls/re-runs
  // and completes from the same paid interaction.
  if ((fence.workerId != null || fence.token != null) && !engine.leaseFenceOk(mission.id, fence))
    return { ok: false, reason: "claim_lost", detail: "lease lost — stale runner did not complete or block this mission" };
  if (!mock && evidence.modelId) recordProviderOutcome(engine.store, evidence.modelId, true);
  engine.spendQuota(mission, "confirmed", { ...fence, requestNumber: requestNumber || mission.requestCount || null });
  // Real body first: salvage complete HTML emitted outside content, then
  // the build gate refuses done-with-summary-only (blocked + repair).
  normalizeEvidence(evidence, pack.skills); salvageArtifactBodies(evidence, rawText);
  const v = validateEvidence(evidence, pack.skills, mission);
  if (!v.ok) {
    const blocked = engine.blockMission(mission.id, `evidence validation failed: ${v.errors.join("; ")}${rawText !== null ? ` — raw reply start: ${rawReplySnippet(rawText, key)}` : ""}`, fence);
    if (blocked.status !== "blocked") return { ok: false, reason: "claim_lost", detail: "lease lost — stale runner did not block or file work on this mission" };
    // Bounded autonomous Team Bus (hardening 2): this ONE explicit
    // trigger — evidence-validation failure — lets Main Office auto-file
    // a single QA regression-check request for the blocked mission.
    // Recorded (trigger + history), depth-capped + cycle-checked by
    // createServiceRequest, deduped per mission, and NOT executed:
    // spending the helper's request stays a human/Main Office action.
    // Any refusal (qa self-loop, max depth, cycle) is logged, never
    // thrown — the mission is already honestly blocked.
    let autoQaRequest = null;
    const already = engine.store.all("serviceRequests",
      (r) => r.parentMissionId === mission.id && r.trigger === "auto-evidence-validation")[0];
    if (already) autoQaRequest = { id: already.id, deduplicated: true };
    else {
      try {
        const { request } = createServiceRequest(engine, {
          missionId: mission.id, serviceId: "qa.regression-check",
          trigger: "auto-evidence-validation",
          need: `Evidence validation failed for mission "${mission.title}" (${mission.factory}): ${v.errors.join("; ").slice(0, 500)}. Fresh-context check: what is wrong with the returned evidence/output and what exact fix makes it valid?`,
        });
        autoQaRequest = { id: request.id, status: request.status };
        engine.store.log("team.autoQaRequested", { missionId: mission.id, requestId: request.id, trigger: "auto-evidence-validation" });
      } catch (e) {
        engine.store.log("team.autoQaSkipped", { missionId: mission.id, reason: redactSecrets(e.message).slice(0, 200) });
      }
    }
    return { ok: false, reason: "invalid_evidence", errors: v.errors, autoQaRequest };
  }
  if (evidence.status === "blocked") {
    // Structured worker-blocked flag + the worker's own next/risks, so UI
    // and pipeline can classify repair vs human decision without parsing
    // prose alone (2026-12-27: Deploy blocked, no control, loop toast).
    const blocked = engine.blockMission(mission.id, `worker reported blocked: ${evidence.summary}`, { ...fence,
      workerBlocked: { summary: String(evidence.summary || "").slice(0, 1000),
        next: String(evidence.next || "").slice(0, 1000),
        risks: (evidence.risks || []).slice(0, 10).map((r) => String(r).slice(0, 500)),
        at: new Date().toISOString() } });
    if (blocked.status !== "blocked") return { ok: false, reason: "claim_lost", detail: "lease lost — stale runner did not block this mission" };
    return { ok: false, reason: "model_blocked", evidence };
  }
  if (!engine.checkpoint(mission.id, "evidence-validated", { status: evidence.status, mock }, fence))
    return { ok: false, reason: "claim_lost", detail: "lease lost — stale runner did not complete this mission" };
  // Complete BEFORE registering artifacts: completeToVerify is the
  // fenced transition, so a stale runner registers nothing. Both are
  // synchronous, so no observer sees verify-without-artifacts; the
  // evidence object stored by the transition is the same reference
  // registerEvidenceArtifacts annotates with artifact refs.
  let m;
  try { m = engine.completeToVerify(mission.id, workerId, evidence, fence.token); }
  catch (e) {
    if (/lease/i.test(e.message))
      return { ok: false, reason: "claim_lost", detail: "lease lost — stale runner did not complete this mission or register artifacts" };
    throw e;
  }
  const artifacts = registerEvidenceArtifacts(engine.store, mission, evidence);
  if (artifacts.length) engine.store.log("artifact.registered", { missionId: mission.id, count: artifacts.length });
  return { ok: true, mission: m, evidence };
}
