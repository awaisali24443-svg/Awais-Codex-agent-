// Phase 2 — workers wired. One request = one mission: context pack in,
// structured evidence out, validated in code. ONE global Gemini API key
// (server env GEMINI_API_KEY, or encrypted vault set via settings).
// No key + no mock = honest "key not configured" block, never fake output.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { factoryBySlug } from "./config.js";
import { resolveModel } from "./models.js";
import { selectSkills, skillsGuidanceBlock } from "./skills.js";

// ---- vault (global key only; per-factory keys are an INACTIVE phase) -----
function vaultKey(secret) { return scryptSync(secret, "beast-factory-vault", 32); }
export function encryptSecret(plain, secret) {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", vaultKey(secret), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return [iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}
export function decryptSecret(cipher, secret) {
  const [iv, tag, enc] = cipher.split(".").map((s) => Buffer.from(s, "base64"));
  const d = createDecipheriv("aes-256-gcm", vaultKey(secret), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}
export function resolveApiKey(store, env = process.env) {
  if (env.GEMINI_API_KEY) return { key: env.GEMINI_API_KEY, source: "env" };
  const cipher = store.data.settings.globalKeyCipher;
  if (cipher && env.BEAST_VAULT_SECRET) {
    try { return { key: decryptSecret(cipher, env.BEAST_VAULT_SECRET), source: "vault" }; } catch { return { key: null, source: "vault-error" }; }
  }
  return { key: null, source: "none" };
}

// ---- context pack + evidence contract ------------------------------------
export function buildContextPack(store, mission, env = process.env) {
  const f = factoryBySlug(mission.factory);
  const project = mission.projectId ? store.get("projects", mission.projectId) : null;
  const client = mission.clientId ? store.get("clients", mission.clientId) : null;
  // Fresh-context factories (QA/Security) do NOT receive the writer's
  // reasoning — only the objective and the artifact summary to check.
  const fresh = ["qa", "security"].includes(mission.factory);
  const skills = selectSkills(store, mission.factory); // deterministic, no model call
  return {
    skills, skillsGuidance: skillsGuidanceBlock(skills),
    factory: f.slug, contract: f.mission, rules: f.rules, lane: mission.lane,
    model: resolveModel(store, { factory: mission.factory, mission }, env),
    title: mission.title, objective: mission.objective,
    context: fresh ? "" : mission.context,
    checkTarget: fresh ? mission.context : "",
    client: client ? { name: client.name, business: client.business } : null,
    project: project ? { name: project.name, stage: project.stage } : null,
    checkpoint: mission.checkpoint,
    outputContract: `Reply with ONLY a JSON object: {"status":"done|partial|blocked","summary":"...","artifacts":["..."],"evidence":["observable proof"],"risks":["..."],"next":"one next step or none","skills_applied":[${skills.map((x) => `{"skill":${JSON.stringify(x.name)},"how":"how this skill changed the output"}`).join(",")}] } — skills_applied MUST list exactly the injected skills above, each with how it affected the result.`, 
  };
}
export function validateEvidence(ev, expectedSkills = null) {
  const errors = [];
  if (!ev || typeof ev !== "object") return { ok: false, errors: ["evidence is not an object"] };
  if (!["done", "partial", "blocked"].includes(ev.status)) errors.push("status must be done|partial|blocked");
  if (typeof ev.summary !== "string" || !ev.summary.trim()) errors.push("summary is required");
  if (!Array.isArray(ev.evidence) || ev.evidence.length === 0) errors.push("evidence[] must contain at least one observable proof");
  if (!Array.isArray(ev.artifacts)) errors.push("artifacts[] is required");
  if (!Array.isArray(ev.risks)) errors.push("risks[] is required");
  // Skills applied must be reported and must match the injected set exactly.
  // Edge: user rejected every starter and adopted none -> injected set is
  // empty, so an empty skills_applied is the honest match (previously every
  // such mission blocked forever on a requirement it could not satisfy).
  if (!Array.isArray(ev.skills_applied) || (ev.skills_applied.length === 0 && !(Array.isArray(expectedSkills) && expectedSkills.length === 0))) {
    errors.push("skills_applied[] is required: report which injected skills were used and how");
  } else {
    for (const x of ev.skills_applied) {
      if (typeof x?.skill !== "string" || !x.skill.trim()) errors.push("skills_applied entry missing skill name");
      else if (typeof x?.how !== "string" || !x.how.trim()) errors.push(`skills_applied "${x.skill}" missing how it affected the output`);
    }
    if (expectedSkills) {
      const want = expectedSkills.map((x) => x.name).sort();
      const got = ev.skills_applied.map((x) => x.skill).sort();
      if (JSON.stringify(want) !== JSON.stringify(got))
        errors.push(`skills_applied must match injected skills exactly (injected: ${want.join(", ")}; reported: ${got.join(", ") || "none"})`);
    }
  }
  return { ok: errors.length === 0, errors };
}
export function parseEvidence(text) {
  const s = String(text || "").replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  try { return JSON.parse(s); } catch {}
  const start = s.indexOf("{");
  if (start < 0) return null;
  // Balanced-brace scan so trailing prose containing } cannot break parsing.
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (esc) { esc = false; continue; }
    if (c === "\\" && inStr) { esc = true; continue; }
    if (c === '"') inStr = !inStr;
    else if (!inStr && c === "{") depth++;
    else if (!inStr && c === "}" && --depth === 0) {
      try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

// ---- model call ------------------------------------------------------------
export async function callGemini({ apiKey, model, pack, fetchImpl = fetch }) {
  const prompt = `You are the ${pack.factory} factory in Awais Ali's Beast Factory. Main Office (WAIS) dispatched this ONE mission. Do it completely in this one reply — there is no follow-up request.\n${pack.skillsGuidance}\nCONTRACT: ${pack.contract}\nRULES: ${pack.rules.join(" ")}\nMISSION: ${pack.title}\nOBJECTIVE: ${pack.objective}\n${pack.context ? `CONTEXT: ${pack.context}\n` : ""}${pack.checkTarget ? `CHECK TARGET (fresh-context review): ${pack.checkTarget}\n` : ""}${pack.client ? `CLIENT: ${pack.client.name} (${pack.client.business || ""})\n` : ""}${pack.project ? `PROJECT: ${pack.project.name}, stage ${pack.project.stage}\n` : ""}${pack.outputContract}`;
  const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.4 } }),
    // Fail honestly inside the 60s serverless window instead of hanging
    // until the function is killed with the mission stuck in "running".
    signal: AbortSignal.timeout(55000),
  });
  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  return json.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "";
}

export function mockEvidence(mission, skills = []) { // tests/demo ONLY, always labelled
  return {
    status: "done", mock: true,
    skills_applied: skills.map((s) => ({ skill: s.name, how: `[MOCK] applied ${s.name} (${s.purpose}) to structure this simulated output.` })),
    summary: `[MOCK] ${mission.factory} completed "${mission.title}" in mock mode — no model was called.`,
    artifacts: [`mock-artifact:${mission.factory}/${mission.id.slice(0, 8)}`],
    evidence: [`mock run for mission ${mission.id}`, `objective addressed: ${mission.objective.slice(0, 120)}`],
    risks: ["Mock output: not real work. Configure GEMINI_API_KEY for live missions."],
    next: "none",
  };
}

// ---- run one mission end to end -------------------------------------------
export async function runMission(engine, mission, { workerId = "main-office", env = process.env, fetchImpl = fetch, simulateCrashAfterCheckpoint = false } = {}) {
  const store = engine.store;
  engine.inFlight.add(mission.id);
  try { return await runMissionInner(engine, mission, { workerId, env, fetchImpl, simulateCrashAfterCheckpoint }); }
  finally { engine.inFlight.delete(mission.id); }
}
async function runMissionInner(engine, mission, { workerId, env, fetchImpl, simulateCrashAfterCheckpoint }) {
  const store = engine.store;
  const mock = env.BEAST_MOCK === "1";
  const { key } = resolveApiKey(store, env);
  if (!mock && !key) {
    engine.blockMission(mission.id, "key not configured: set GEMINI_API_KEY on the server (one global key for all factories)");
    return { ok: false, reason: "key_not_configured" };
  }
  const isRepair = (mission.requestCount || 0) >= 1;
  // Model switching: mission > factory > global > lane. Snapshot the
  // resolved model on first run so the repair round uses the same model.
  const selected = resolveModel(store, { factory: mission.factory, mission }, env);
  if (!mission.resolvedModelId) {
    mission = store.update("missions", mission.id, { resolvedModelId: selected.modelId, modelSource: selected.source });
  }
  const reserve = engine.reserveQuota(mission, { reason: isRepair ? `repair round: ${mission.blockedReason || "verification failed"}` : "mission", lane: selected.lane, modelId: selected.modelId, model: selected.apiModel, modelRpd: selected.rpd });
  if (!reserve.ok) { engine.blockMission(mission.id, reserve.reason); return { ok: false, reason: "quota_cap", detail: reserve.reason }; }
  const pack = buildContextPack(store, mission, env);
  store.update("missions", mission.id, { injectedSkills: pack.skills.map((x) => x.name) });
  engine.checkpoint(mission.id, "context-packed", { lane: selected.lane, mock, skills: pack.skills.map((x) => x.name), requestNumber: reserve.requestNumber, modelId: selected.modelId, model: selected.apiModel, modelSource: selected.source });
  if (simulateCrashAfterCheckpoint) throw new Error("simulated crash after checkpoint");
  let evidence;
  if (mock) {
    engine.recordRequest(mission.id, { mock: true, model: selected.apiModel, modelId: selected.modelId, lane: selected.lane, reason: reserve.entry.reason, skills: pack.skills.map((x) => x.name) });
    evidence = mockEvidence(mission, pack.skills); evidence.model = selected.apiModel; evidence.modelId = selected.modelId;
  } else {
    const model = selected.apiModel; // the ONE request uses the selected model
    // Exactly ONE model request for the complete task. Recorded before the
    // call so even a failed call is counted honestly; no follow-up calls.
    engine.recordRequest(mission.id, { mock: false, model, modelId: selected.modelId, lane: selected.lane, reason: reserve.entry.reason, skills: pack.skills.map((x) => x.name) });
    // Keep the lease alive during a long call so no second runner can
    // claim the same mission after lease expiry and double-call the model.
    const beat = setInterval(() => { try { engine.heartbeat(mission.id, workerId); } catch {} }, 30000);
    let text;
    try { text = await callGemini({ apiKey: key, model, pack, fetchImpl }); }
    catch (e) {
      // The request was made and counted; spend the reservation and block
      // with the exact error instead of leaving the mission "running".
      engine.spendQuota(mission);
      const detail = e.name === "TimeoutError" || e.name === "AbortError" ? "model request timed out after 55s" : e.message;
      const tierHint = /Gemini API (403|404|429|503)|timed out/.test(detail)
        ? " — recovery: tap \u201cSwitch to 3.5 Flash Lite & requeue\u201d on this card (switching spends no quota; the requeued run is the repair request)"
        : "";
      engine.blockMission(mission.id, `model request failed: ${detail}${tierHint}`);
      return { ok: false, reason: "model_error", detail };
    } finally { clearInterval(beat); }
    evidence = parseEvidence(text);
    if (!evidence) { engine.spendQuota(mission); engine.blockMission(mission.id, "model reply was not valid evidence JSON"); return { ok: false, reason: "invalid_evidence" }; }
    evidence.model = model; evidence.modelId = selected.modelId;
  }
  engine.spendQuota(mission);
  const v = validateEvidence(evidence, pack.skills);
  if (!v.ok) { engine.blockMission(mission.id, `evidence validation failed: ${v.errors.join("; ")}`); return { ok: false, reason: "invalid_evidence", errors: v.errors }; }
  if (evidence.status === "blocked") { // model honestly could not do it: blocked, not verify-and-close
    engine.blockMission(mission.id, `worker reported blocked: ${evidence.summary}`);
    return { ok: false, reason: "model_blocked", evidence };
  }
  engine.checkpoint(mission.id, "evidence-validated", { status: evidence.status, mock });
  const m = engine.completeToVerify(mission.id, workerId, evidence);
  return { ok: true, mission: m, evidence };
}

export async function runNext(engine, opts = {}) {
  const mission = engine.claimNext(opts.workerId || "main-office", { factory: opts.factory || null, projectId: opts.projectId || null });
  if (!mission) return { ok: false, reason: "queue_empty" };
  return runMission(engine, mission, opts);
}
