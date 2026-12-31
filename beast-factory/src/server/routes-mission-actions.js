// Mission action routes: orchestration approve/verify/requeue/poll/files
// (split from src/server.js; bugfix3-03: H3 guard, L10 status honesty).
//
// verify/requeue/orchestration-approve/poll are classified "run" in
// rate-limit.js, so routes-api-guard rate+concurrency-guards them before
// this handler. guardExpensive is also called here as defense-in-depth:
// it adopts the api-guard entry (no double charge) and does the full
// check itself if classification ever regresses. If ctx has no
// guardExpensive (direct unit harness), classification is the guard.
import { approveOrchestrationStep, orchestrationView } from "../../modules/orchestration/backend.js";
import { classifyWorkerBlocker, workerRepairContext } from "../../modules/pipeline/backend.js";
import { redactSecrets } from "../../modules/security/backend.js";
import { downloadAntigravityFiles, pollAntigravityMission, resolveApiKey } from "../../modules/workers/backend.js";

export async function handleMissionActionRoutes(ctx, req, res, url, path) {
  const { store, env, fetchImpl, engine, broadcast, publicMission, secHeaders, json, body, guardExpensive } = ctx;
  const orchApproveMatch = path.match(/^\/api\/missions\/([\w-]+)\/orchestration\/approve$/);
  const verifyMatch = path.match(/^\/api\/missions\/([\w-]+)\/verify$/);
  const requeueMatch = path.match(/^\/api\/missions\/([\w-]+)\/requeue$/);
  const pollMatch = path.match(/^\/api\/missions\/([\w-]+)\/poll$/);
  const filesMatch = path.match(/^\/api\/missions\/([\w-]+)\/files$/);
  // L7: method mismatch is an explicit 405, never a fallthrough 404/200.
  const actionMatch = orchApproveMatch || verifyMatch || requeueMatch || pollMatch;
  if (actionMatch && req.method !== "POST")
    return json(res, 405, { error: `method ${req.method} not allowed here — use POST` }, { allow: "POST" });
  if (filesMatch && req.method !== "GET")
    return json(res, 405, { error: `method ${req.method} not allowed here — use GET` }, { allow: "GET" });
  if (actionMatch && typeof guardExpensive === "function") {
    const guard = guardExpensive(req, res, { path, json });
    if (!guard.ok) return; // 429 + Retry-After already sent
    // Adopted api-guard entries release on response finish/close; a
    // self-acquired slot is released the same way by guardExpensive.
  }

  if (orchApproveMatch) {
    const b = await body(req);
    if (!Number.isInteger(b?.step)) return json(res, 400, { error: "step must be an integer" });
    if (!["approve", "reject"].includes(b?.decision)) return json(res, 400, { error: "decision must be approve or reject" });
    if (!store.get("missions", orchApproveMatch[1]))
      return json(res, 404, { error: "mission not found", code: "mission_not_found" });
    const r = approveOrchestrationStep(engine, orchApproveMatch[1], b.step, b.decision);
    // L10: only a missing step is 404; already-done / not-awaiting /
    // already-approved are state conflicts (409), not "not found".
    if (!r.ok) {
      const notFound = /not found/i.test(r.detail || "");
      return json(res, notFound ? 404 : 409,
        { error: r.detail, code: r.reason || (notFound ? "step_not_found" : "step_not_awaiting_approval") });
    }
    // L10: a failed flush must not be swallowed into a fake 200 — the
    // decision is in memory but not durable; say so honestly (503).
    try { await store.flush?.(); }
    catch (e) {
      return json(res, 503, { ok: false, code: "storage_flush_failed",
        error: "approval recorded but storage flush failed — it may not survive a restart; check storage and re-verify the step state",
        detail: redactSecrets(String(e?.message || e)) });
    }
    broadcast("mission", publicMission(store.get("missions", orchApproveMatch[1])));
    return json(res, 200, { ...r, mission: publicMission(store.get("missions", orchApproveMatch[1])),
      orchestration: orchestrationView(store.get("missions", orchApproveMatch[1]), store) });
  }
  if (verifyMatch) {
    const b = await body(req);
    // pass must be a real boolean — missing/non-boolean is a 400, never a
    // silent reject into the repair queue; mission stays unchanged.
    if (typeof b?.pass !== "boolean")
      return json(res, 400, { error: "pass must be a boolean: true to verify & close, false to send back for repair" });
    if (b.notes != null && typeof b.notes !== "string")
      return json(res, 400, { error: "notes must be a string when provided" });
    if (!store.get("missions", verifyMatch[1]))
      return json(res, 404, { error: "mission not found", code: "mission_not_found" });
    return json(res, 200, { mission: publicMission(engine.verifyMission(verifyMatch[1], { pass: b.pass, notes: (b.notes || "").slice(0, 500) })) });
  }
  if (requeueMatch) {
    const b = await body(req);
    if (b?.modelId != null && typeof b.modelId !== "string")
      return json(res, 400, { error: "modelId must be a string when provided" });
    if (b?.workerRepair != null && typeof b.workerRepair !== "boolean")
      return json(res, 400, { error: "workerRepair must be a boolean when provided" });
    const target = store.get("missions", requeueMatch[1]);
    if (!target)
      return json(res, 404, { error: "mission not found", code: "mission_not_found" });
    if (b?.workerRepair) {
      const cls = classifyWorkerBlocker(store, target, env);
      if (cls?.kind === "human-decision") return json(res, 409, { error: `Decision needed: ${cls.decision} — use the ${cls.control}`, decision: cls.decision, control: cls.control });
    }
    return json(res, 200, { mission: publicMission(engine.requeueMission(requeueMatch[1], { modelId: b?.modelId ?? null,
      workerRepair: Boolean(b?.workerRepair), repairContext: b?.workerRepair ? workerRepairContext(store, target, env) : "" })) });
  }
  if (pollMatch) {
    await body(req);
    // Sandbox-disabled reasons (audit 2026-12-28): say exactly why
    // polling is unavailable instead of a bare conflict.
    const target = store.get("missions", pollMatch[1]);
    if (!target) return json(res, 404, { ok: false, reason: "mission_not_found", code: "mission_not_found", error: "mission not found", detail: "Mission not found — it may have been removed. Nothing was polled." });
    if (!target.antigravity?.interactionId) {
      const detail = "Sandbox polling unavailable: mission has no Antigravity interaction to poll — it has not started in the sandbox yet, or it ran on a text model instead. Nothing was polled and no quota was spent.";
      return json(res, 409, { ok: false, reason: "sandbox_not_started", code: "sandbox_not_started", error: detail, detail, mission: publicMission(target) });
    }
    if (target.status !== "running") {
      const detail = `Sandbox polling unavailable: mission is ${target.status}, not running — nothing to poll. No quota was spent.`;
      return json(res, 409, { ok: false, reason: "mission_not_running", code: "mission_not_running", error: detail, detail, mission: publicMission(target) });
    }
    // Resume polling an existing Antigravity interaction. Polling is
    // NOT a model request: quota/requestCount do not move.
    const r = await pollAntigravityMission(engine, pollMatch[1], { env, fetchImpl });
    broadcast("run", { ok: r.ok, reason: r.reason || null, missionId: pollMatch[1] });
    return json(res, 200, { ok: r.ok, reason: r.reason || null, detail: r.detail || null, mission: publicMission(r.mission || store.get("missions", pollMatch[1])), evidence: r.evidence || null });
  }
  if (filesMatch) {
    const m = store.get("missions", filesMatch[1]);
    if (!m) return json(res, 404, { ok: false, reason: "mission_not_found", code: "mission_not_found", error: "mission not found", detail: "Mission not found — no sandbox files to download." });
    if (!m.antigravity?.environmentId) {
      const detail = "Sandbox files unavailable: mission has no Antigravity sandbox environment — no sandbox was created for this task yet (it has not run in the sandbox, or it ran on a text model), so there are no files to download.";
      return json(res, 400, { ok: false, reason: "sandbox_files_unavailable", code: "sandbox_files_unavailable", error: detail, detail });
    }
    const { key } = resolveApiKey(store, env);
    // L10: server misconfiguration is 503 (as elsewhere), not a client 400.
    if (!key) return json(res, 503, { ok: false, reason: "key_not_configured", code: "key_not_configured", error: "key not configured: set GEMINI_API_KEY on the server", detail: "Sandbox files unavailable: key not configured on the server, so the sandbox cannot be reached." });
    try {
      const f = await downloadAntigravityFiles({ apiKey: key, environmentId: m.antigravity.environmentId, fetchImpl });
      res.writeHead(200, { "content-type": f.contentType, "content-disposition": `attachment; filename="beast-${String(m.id).slice(0, 8)}-sandbox-files.tar"`, "cache-control": "no-store", "x-beast-files-variant": f.variant || "unknown", ...secHeaders(req) });
      return res.end(f.body);
    } catch (e) {
      // Honest: all documented variants failed; error lists each status.
      return json(res, 502, { error: `sandbox files download failed (unverified live): ${redactSecrets(e.message, [key])}` });
    }
  }
}
