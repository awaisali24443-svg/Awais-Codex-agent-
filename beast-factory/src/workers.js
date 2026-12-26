// Phase 2 — workers wired. One request = one mission: context pack in,
// structured evidence out, validated in code. ONE global Gemini API key
// (server env GEMINI_API_KEY, or encrypted vault set via settings).
// No key + no mock = honest "key not configured" block, never fake output.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { factoryBySlug } from "./config.js";
import { resolveModel, autoRecoveryFallback } from "./models.js";
import { selectSkills, skillsGuidanceBlock } from "./skills.js";

// ---- vault (global key only; per-factory keys are an INACTIVE phase) -----
// Per-cipher random salt (Helium defect fix 2026-12-26: static salt).
// New format v2.<salt>.<iv>.<tag>.<enc>; legacy 3-part ciphers (static
// salt "beast-factory-vault") still decrypt so existing vault keys migrate
// gracefully — they are re-encrypted in v2 format next time they are saved.
function vaultKey(secret, salt) { return scryptSync(secret, salt, 32); }
export function encryptSecret(plain, secret) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", vaultKey(secret, salt), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v2", salt.toString("base64"), iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}
export function decryptSecret(cipher, secret) {
  const parts = String(cipher).split(".");
  const [salt, iv, tag, enc] = parts[0] === "v2"
    ? parts.slice(1).map((x) => Buffer.from(x, "base64"))
    : ["beast-factory-vault", ...parts.map((x) => Buffer.from(x, "base64"))];
  const d = createDecipheriv("aes-256-gcm", vaultKey(secret, salt), iv);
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
// Artifact chaining (Helium AI Studio finding 2026-12-26): a project
// mission receives the REAL verified output of its upstream missions, not
// a feature-name list. QA/Security stay fresh-context: upstream artifacts
// arrive as checkTarget (the thing to check), never as writer reasoning.
export const UPSTREAM_DEPENDENCIES = {
  architect: [], code: ["architect"],
  qa: ["architect", "code"], security: ["architect", "code"], video: ["architect", "code"],
  deploy: ["architect", "code", "qa", "security", "video"],
};
export function buildUpstreamArtifacts(store, mission) {
  if (!mission.projectId) return [];
  const deps = UPSTREAM_DEPENDENCIES[mission.factory];
  if (!deps) return [];
  return store.all("missions", (m) => m.projectId === mission.projectId && m.id !== mission.id
      && deps.includes(m.factory) && m.status === "done" && m.evidence)
    .map((m) => ({ factory: m.factory, title: m.title, summary: m.evidence.summary || "",
      artifacts: m.evidence.artifacts || [], evidence: m.evidence.evidence || [], risks: m.evidence.risks || [] }));
}
export function formatUpstreamContext(artifacts) {
  if (!artifacts?.length) return "";
  return artifacts.map((a) => `[${a.factory}] ${a.title}\nSummary: ${a.summary}` +
    (a.artifacts.length ? `\nArtifacts: ${a.artifacts.join("; ")}` : "") +
    (a.evidence.length ? `\nEvidence: ${a.evidence.join("; ")}` : "") +
    (a.risks.length ? `\nRisks: ${a.risks.join("; ")}` : "")).join("\n---\n");
}
export function buildContextPack(store, mission, env = process.env) {
  const f = factoryBySlug(mission.factory);
  const project = mission.projectId ? store.get("projects", mission.projectId) : null;
  const client = mission.clientId ? store.get("clients", mission.clientId) : null;
  // Fresh-context factories (QA/Security) do NOT receive the writer's
  // reasoning — only the objective and the artifact summary to check.
  const fresh = ["qa", "security"].includes(mission.factory);
  const skills = selectSkills(store, mission.factory); // deterministic, no model call
  const upstreamArtifacts = buildUpstreamArtifacts(store, mission);
  const upstreamContext = formatUpstreamContext(upstreamArtifacts);
  return {
    upstreamArtifacts, upstreamContext,
    skills, skillsGuidance: skillsGuidanceBlock(skills),
    factory: f.slug, contract: f.mission, rules: f.rules, lane: mission.lane,
    model: resolveModel(store, { factory: mission.factory, mission }, env),
    title: mission.title, objective: mission.objective,
    context: fresh ? "" : mission.context,
    checkTarget: fresh ? [mission.context, upstreamContext].filter(Boolean).join("\n\nVERIFIED UPSTREAM ARTIFACTS TO CHECK:\n") : "",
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
// Repair only mechanical JSON damage a model commonly produces: trailing
// commas before } / ] and raw control characters inside strings. This never
// invents missing fields or closes a truncated object — validateEvidence
// still decides whether the parsed object is acceptable evidence.
function repairJsonCandidate(s) {
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) { out += c; esc = false; continue; }
      if (c === "\\") { out += c; esc = true; continue; }
      if (c === '"') { out += c; inStr = false; continue; }
      if (c === "\n") { out += "\\n"; continue; }
      if (c === "\r") { out += "\\r"; continue; }
      if (c === "\t") { out += "\\t"; continue; }
      if (c.charCodeAt(0) < 0x20) { out += `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`; continue; }
      out += c; continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === ",") {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === "}" || s[j] === "]") continue; // trailing comma: drop it
    }
    out += c;
  }
  return out;
}
function tryParseObject(s) {
  for (const candidate of [s, repairJsonCandidate(s)]) {
    try {
      const v = JSON.parse(candidate);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {}
  }
  return null;
}
export function parseEvidence(text) {
  const s = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!s) return null;
  const whole = tryParseObject(s.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim());
  if (whole) return whole;
  // Extract balanced JSON objects from surrounding prose / code fences.
  // Try every "{" start in order: an example object in the prose must not
  // hide the real evidence object after it, and trailing prose containing
  // } must not break the scan. Prefer the first evidence-shaped object
  // (has a status); otherwise return the first object found and let
  // validateEvidence reject it honestly.
  const parsed = [];
  for (let start = s.indexOf("{"); start >= 0; start = s.indexOf("{", start + 1)) {
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (esc) { esc = false; continue; }
      if (c === "\\" && inStr) { esc = true; continue; }
      if (c === '"') inStr = !inStr;
      else if (!inStr && c === "{") depth++;
      else if (!inStr && c === "}" && --depth === 0) { end = i; break; }
    }
    if (end < 0) continue; // truncated from here: never invent the rest
    const obj = tryParseObject(s.slice(start, end + 1));
    if (obj) {
      if (["done", "partial", "blocked"].includes(obj.status)) return obj;
      parsed.push(obj);
    }
  }
  return parsed[0] || null;
}
// First ~300 chars of a raw model reply for the blocked reason, so a bad
// reply is diagnosable from the mission card. Sanitized: the API key (exact
// value and key-shaped strings) and control characters never reach the UI.
export function rawReplySnippet(text, apiKey = "") {
  let s = String(text || "");
  if (apiKey) s = s.split(apiKey).join("[redacted]");
  s = s
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[redacted]")
    .replace(/(api[_-]?key|x-goog-api-key|authorization)\s*[:=]\s*\S+/gi, "$1=[redacted]")
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "(empty reply)";
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

// ---- model call ------------------------------------------------------------
export function buildPrompt(pack) {
  return `You are the ${pack.factory} factory in Awais Ali's Beast Factory. Main Office (WAIS) dispatched this ONE mission. Do it completely in this one reply — there is no follow-up request.\n${pack.skillsGuidance}\nCONTRACT: ${pack.contract}\nRULES: ${pack.rules.join(" ")}\nMISSION: ${pack.title}\nOBJECTIVE: ${pack.objective}\n${pack.context ? `CONTEXT: ${pack.context}\n` : ""}${pack.upstreamContext && !pack.checkTarget ? `VERIFIED UPSTREAM ARTIFACTS (build on these, do not redo them):\n${pack.upstreamContext}\n` : ""}${pack.checkTarget ? `CHECK TARGET (fresh-context review): ${pack.checkTarget}\n` : ""}${pack.client ? `CLIENT: ${pack.client.name} (${pack.client.business || ""})\n` : ""}${pack.project ? `PROJECT: ${pack.project.name}, stage ${pack.project.stage}\n` : ""}${pack.outputContract}\nReturn ONLY that JSON object — no markdown fence, no prose before or after it.`;
}
export async function callGemini({ apiKey, model, pack, fetchImpl = fetch }) {
  const prompt = buildPrompt(pack);
  const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    // Structured JSON output (fix round 4: Study blocked live 2026-12-25 on
    // a non-JSON reply). responseMimeType only, no responseSchema: schema
    // support varies across the catalogue (Gemma / new Helium-Hydrogen), and
    // a schema rejection would burn the mission's one request. The prompt
    // contract + parseEvidence + validateEvidence carry the shape instead.
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { temperature: 0.4, responseMimeType: "application/json" } }),
    // Fail honestly inside the 60s serverless window instead of hanging
    // until the function is killed with the mission stuck in "running".
    signal: AbortSignal.timeout(55000),
  });
  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const json = await res.json();
  return json.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "";
}


// ---- Antigravity managed agent (Interactions API) --------------------------
// Awais 2026-12-26: Antigravity in backend + frontend. One background
// interaction = the mission's ONE request (builder lane, RPD 100). Polling
// an existing interaction is NOT a model request: requestCount and the
// quota ledger do not move on resume/poll. Long builds outlive the 60s
// serverless window, so a still-running interaction stays on the mission
// (checkpoint antigravity-running) and resumes by polling — never by
// creating a second interaction for the same attempt.
export const ANTIGRAVITY_AGENT_ID = "antigravity-preview-09-2026";
const INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
export function summarizeSteps(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const types = {};
  for (const st of list) { const t = String(st?.type || st?.kind || "step").slice(0, 40); types[t] = (types[t] || 0) + 1; }
  return { stepsCount: list.length, stepTypes: types };
}
export function interactionOutputText(interaction) {
  if (typeof interaction?.output_text === "string" && interaction.output_text.trim()) return interaction.output_text;
  if (typeof interaction?.outputText === "string" && interaction.outputText.trim()) return interaction.outputText;
  const parts = [];
  for (const st of interaction?.steps || []) {
    if (typeof st?.text === "string") parts.push(st.text);
    for (const c of st?.content || []) if (typeof c?.text === "string") parts.push(c.text);
    if (typeof st?.output === "string") parts.push(st.output);
  }
  return parts.join("\n").trim();
}
export function interactionState(interaction) {
  const st = String(interaction?.status || "").toLowerCase();
  if (["completed", "complete", "succeeded", "success", "done", "finished"].includes(st)) return "completed";
  if (["failed", "error", "cancelled", "canceled", "expired"].includes(st)) return "failed";
  if (!st && interactionOutputText(interaction)) return "completed"; // sync-shaped reply
  return "running";
}
async function antigravityFetch({ apiKey, fetchImpl, path = "", method = "GET", body = null, timeoutMs = 30000 }) {
  const res = await fetchImpl(INTERACTIONS_URL + path, {
    method,
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`Gemini API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}
export async function createAntigravityInteraction({ apiKey, agent = ANTIGRAVITY_AGENT_ID, pack, fetchImpl = fetch }) {
  const prompt = buildPrompt(pack) + "\nYou are running in a sandbox with code execution, files and web access: use them to actually do the work, then return ONLY the JSON evidence object above as your final output.";
  return antigravityFetch({ apiKey, fetchImpl, method: "POST", body: { agent, input: prompt, environment: "remote", background: true } });
}
export async function pollAntigravityInteraction({ apiKey, interactionId, fetchImpl = fetch }) {
  return antigravityFetch({ apiKey, fetchImpl, path: `/${encodeURIComponent(interactionId)}` });
}
// Sandbox files download. Live 2026-12-26: plain
// environments/{id}/files?alt=media -> 404 "Directory not found or is
// empty" (agent files live under the sandbox workspace directory, not the
// environment root). Documented variants are tried in order server-side;
// the variant that succeeded is reported to the caller (response header),
// and total failure lists every variant's status honestly. Still
// unverified live until the parent re-tests. Key stays server-side;
// caller is the authed server route only.
export const ANTIGRAVITY_FILES_VARIANTS = [
  { name: "workspace-recursive", path: (id) => `environments/${id}/files/workspace?alt=media&recursive=true` },
  { name: "legacy-files-download", path: (id) => `files/environment-${id}:download?alt=media` },
  { name: "root-recursive", path: (id) => `environments/${id}/files?alt=media&recursive=true` },
  { name: "root", path: (id) => `environments/${id}/files?alt=media` },
];
export async function downloadAntigravityFiles({ apiKey, environmentId, fetchImpl = fetch }) {
  const id = encodeURIComponent(environmentId);
  const failures = [];
  for (const v of ANTIGRAVITY_FILES_VARIANTS) {
    try {
      const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/${v.path(id)}`, {
        headers: { "x-goog-api-key": apiKey }, signal: AbortSignal.timeout(30000),
      });
      if (res.ok) return { variant: v.name,
        contentType: res.headers?.get?.("content-type") || "application/octet-stream",
        body: Buffer.from(await res.arrayBuffer()) };
      failures.push(`${v.name}: Gemini API ${res.status}: ${(await res.text()).slice(0, 160)}`);
    } catch (e) { failures.push(`${v.name}: ${e.message}`); }
  }
  throw new Error(`all documented sandbox-files variants failed — ${failures.join(" | ")}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
export async function runMission(engine, mission, { workerId = "main-office", env = process.env, fetchImpl = fetch, simulateCrashAfterCheckpoint = false, pollWindowMs, pollIntervalMs } = {}) {
  const store = engine.store;
  engine.inFlight.add(mission.id);
  try { return await runMissionInner(engine, mission, { workerId, env, fetchImpl, simulateCrashAfterCheckpoint, pollWindowMs, pollIntervalMs }); }
  finally { engine.inFlight.delete(mission.id); }
}
async function runMissionInner(engine, mission, { workerId, env, fetchImpl, simulateCrashAfterCheckpoint, pollWindowMs = 50000, pollIntervalMs = 5000 }) {
  const store = engine.store;
  const mock = env.BEAST_MOCK === "1";
  const { key } = resolveApiKey(store, env);
  if (!mock && !key) {
    engine.blockMission(mission.id, "key not configured: set GEMINI_API_KEY on the server (one global key for all factories)");
    return { ok: false, reason: "key_not_configured" };
  }
  const selected = resolveModel(store, { factory: mission.factory, mission }, env);
  const pack = buildContextPack(store, mission, env);
  // Antigravity resume: an interaction already exists for this attempt.
  // Poll it — NO new quota reservation, NO new request record, NO second
  // interaction. This is how a minutes-long sandbox build survives the
  // 60s serverless window.
  if (!mock && selected.engine === "antigravity" && mission.antigravity?.interactionId) {
    return pollAntigravityMission(engine, mission.id, { workerId, env, fetchImpl, pollWindowMs, pollIntervalMs, pack, internal: true });
  }
  const isRepair = (mission.requestCount || 0) >= 1;
  const reserve = engine.reserveQuota(mission, { reason: isRepair ? `repair round: ${mission.blockedReason || "verification failed"}` : "mission", lane: selected.lane, modelId: selected.modelId, model: selected.apiModel, modelRpd: selected.rpd });
  if (!reserve.ok) { engine.blockMission(mission.id, reserve.reason); return { ok: false, reason: "quota_cap", detail: reserve.reason }; }
  // Snapshot the resolved model only AFTER quota is reserved, so a
  // quota-blocked mission is not pinned to a model it never ran on.
  if (!mission.resolvedModelId)
    mission = store.update("missions", mission.id, { resolvedModelId: selected.modelId, modelSource: selected.source });
  store.update("missions", mission.id, { injectedSkills: pack.skills.map((x) => x.name) });
  engine.checkpoint(mission.id, "context-packed", { lane: selected.lane, mock, skills: pack.skills.map((x) => x.name), requestNumber: reserve.requestNumber, modelId: selected.modelId, model: selected.apiModel, modelSource: selected.source });
  if (simulateCrashAfterCheckpoint) throw new Error("simulated crash after checkpoint");
  if (mock) {
    engine.recordRequest(mission.id, { mock: true, model: selected.apiModel, modelId: selected.modelId, lane: selected.lane, reason: reserve.entry.reason, skills: pack.skills.map((x) => x.name) });
    if (selected.engine === "antigravity")
      store.update("missions", mission.id, { antigravity: { interactionId: `mock-interaction-${mission.id.slice(0, 8)}`, environmentId: `mock-env-${mission.id.slice(0, 8)}`, status: "completed", stepsCount: 0, stepTypes: {}, polls: 0, mock: true, filesDownload: "mock: no sandbox files" } });
    const evidence = mockEvidence(mission, pack.skills); evidence.model = selected.apiModel; evidence.modelId = selected.modelId;
    return finishEvidence(engine, mission, { workerId, pack, evidence, rawText: null, key, mock });
  }
  const model = selected.apiModel; // the ONE request uses the selected model/agent
  // Exactly ONE model request for the complete task. Recorded before the
  // call so even a failed call is counted honestly; no follow-up calls.
  engine.recordRequest(mission.id, { mock: false, model, modelId: selected.modelId, lane: selected.lane, reason: reserve.entry.reason, skills: pack.skills.map((x) => x.name) });
  const beat = setInterval(() => { try { engine.heartbeat(mission.id, workerId); } catch {} }, 30000);
  try {
    if (selected.engine === "antigravity") {
      let interaction;
      try { interaction = await createAntigravityInteraction({ apiKey: key, agent: model, pack, fetchImpl }); }
      catch (e) { return maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error: e, what: "Antigravity", env }); }
      if (!interaction?.id) {
        engine.spendQuota(mission);
        engine.blockMission(mission.id, `Antigravity interaction create returned no id — raw reply start: ${rawReplySnippet(JSON.stringify(interaction || {}), key)}`);
        return { ok: false, reason: "invalid_evidence" };
      }
      // Store ids IMMEDIATELY: any later crash/resume polls this same
      // interaction instead of creating (and paying for) a second one.
      store.update("missions", mission.id, { antigravity: {
        interactionId: interaction.id, environmentId: interaction.environment_id || interaction.environmentId || null,
        status: interactionState(interaction), ...summarizeSteps(interaction.steps), polls: 0,
        filesDownload: "documented variants tried in order; unverified live (root path 404 live 2026-12-26)" } });
      engine.checkpoint(mission.id, "antigravity-running", { interactionId: interaction.id, environmentId: interaction.environment_id || null });
      engine.spendQuota(mission); // the one request is made; polling is free
      return await pollAntigravityMission(engine, mission.id, { workerId, env, fetchImpl, pollWindowMs, pollIntervalMs, pack, firstInteraction: interaction });
    }
    let text;
    try { text = await callGemini({ apiKey: key, model, pack, fetchImpl }); }
    catch (e) { return maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error: e, what: "model", env }); }
    const evidence = parseEvidence(text);
    if (!evidence) { engine.spendQuota(mission); engine.blockMission(mission.id, `model reply was not valid evidence JSON — raw reply start: ${rawReplySnippet(text, key)}`); return { ok: false, reason: "invalid_evidence" }; }
    evidence.model = model; evidence.modelId = selected.modelId;
    return finishEvidence(engine, mission, { workerId, pack, evidence, rawText: text, key, mock });
  } finally { clearInterval(beat); }
}

// ---- Fix #3: 503 auto-recovery (2026-12-26) --------------------------------
// A 503 / high-demand / timeout BEFORE any output retries ONCE on the
// fallback model, recorded as the mission's repair request (requestCount
// 2, both requests in the ledger, reason "auto-recovery: <model> 503").
// Never for auth/quota/validation errors, never a third request: if the
// fallback also fails, or its per-model RPD is exhausted, the mission
// blocks honestly with both errors. Client-pipeline missions run through
// this same path, so they get the same recovery.
export function isAutoRecoverableError(e) {
  if (e?.name === "TimeoutError" || e?.name === "AbortError") return "timed out";
  const msg = String(e?.message || "");
  if (/Gemini API 503\b/.test(msg) || /high demand/i.test(msg) || /\bUNAVAILABLE\b/.test(msg)) return "503";
  return null;
}
async function maybeAutoRecover(engine, mission, { workerId, pack, key, fetchImpl, selected, error, what, env = process.env }) {
  const store = engine.store;
  const kind = isAutoRecoverableError(error);
  const fresh = store.get("missions", mission.id);
  // Only the FIRST request auto-recovers; a repair-round failure blocks
  // (the 2-request cap is absolute).
  if (!kind || (fresh.requestCount || 0) >= 2) return blockModelError(engine, mission, error, what);
  const fallback = autoRecoveryFallback(selected, env);
  if (!fallback) return blockModelError(engine, mission, error, what);
  engine.spendQuota(mission); // the failed first request is spent, honestly
  const reason = `auto-recovery: ${selected.modelId} ${kind}`;
  const reserve = engine.reserveQuota(fresh, { reason, lane: fallback.lane, modelId: fallback.modelId, model: fallback.apiModel, modelRpd: fallback.rpd });
  if (!reserve.ok) {
    engine.blockMission(mission.id, `${what} request failed: ${error.message} — auto-recovery to ${fallback.name} not possible: ${reserve.reason}`);
    return { ok: false, reason: "quota_cap", detail: reserve.reason, autoRecovery: { from: selected.modelId, to: fallback.modelId, blocked: reserve.reason } };
  }
  engine.recordRequest(mission.id, { mock: false, model: fallback.apiModel, modelId: fallback.modelId, lane: fallback.lane, reason, skills: pack.skills.map((x) => x.name) });
  const autoRecovery = { fromModelId: selected.modelId, fromModel: selected.apiModel, toModelId: fallback.modelId, toModel: fallback.apiModel, cause: kind, reason, at: new Date().toISOString() };
  store.update("missions", mission.id, { autoRecovery, resolvedModelId: fallback.modelId, modelSource: "auto-recovery" });
  store.log("mission.autoRecovery", { missionId: mission.id, ...autoRecovery });
  engine.checkpoint(mission.id, "auto-recovery", autoRecovery);
  let text;
  try { text = await callGemini({ apiKey: key, model: fallback.apiModel, pack, fetchImpl }); }
  catch (e2) {
    engine.spendQuota(mission);
    const detail2 = e2.name === "TimeoutError" || e2.name === "AbortError" ? "fallback request timed out" : e2.message;
    engine.blockMission(mission.id, `${what} request failed: ${error.message} — auto-recovery on ${fallback.name} also failed: ${detail2} (2 requests spent, no third; add a new mission to retry)`);
    return { ok: false, reason: "model_error", detail: detail2, autoRecovery };
  }
  const evidence = parseEvidence(text);
  if (!evidence) { engine.spendQuota(mission); engine.blockMission(mission.id, `auto-recovery reply (${fallback.name}) was not valid evidence JSON — raw reply start: ${rawReplySnippet(text, key)}`); return { ok: false, reason: "invalid_evidence", autoRecovery }; }
  evidence.model = fallback.apiModel; evidence.modelId = fallback.modelId; evidence.autoRecovery = autoRecovery;
  const r = finishEvidence(engine, store.get("missions", mission.id), { workerId, pack, evidence, rawText: text, key, mock: false });
  return { ...r, autoRecovery };
}

function blockModelError(engine, mission, e, what) {
  engine.spendQuota(mission);
  const detail = e.name === "TimeoutError" || e.name === "AbortError" ? `${what} request timed out` : e.message;
  const tierHint = /Gemini API (403|404|429|503)|timed out/.test(detail)
    ? " — recovery: tap \u201cSwitch to 3.5 Flash Lite & requeue\u201d on this card (switching spends no quota; the requeued run is the repair request)"
    : "";
  engine.blockMission(mission.id, `${what} request failed: ${detail}${tierHint}`);
  return { ok: false, reason: "model_error", detail };
}
function finishEvidence(engine, mission, { workerId, pack, evidence, rawText, key, mock }) {
  engine.spendQuota(mission);
  const v = validateEvidence(evidence, pack.skills);
  if (!v.ok) { engine.blockMission(mission.id, `evidence validation failed: ${v.errors.join("; ")}${rawText !== null ? ` — raw reply start: ${rawReplySnippet(rawText, key)}` : ""}`); return { ok: false, reason: "invalid_evidence", errors: v.errors }; }
  if (evidence.status === "blocked") {
    engine.blockMission(mission.id, `worker reported blocked: ${evidence.summary}`);
    return { ok: false, reason: "model_blocked", evidence };
  }
  engine.checkpoint(mission.id, "evidence-validated", { status: evidence.status, mock });
  const m = engine.completeToVerify(mission.id, workerId, evidence);
  return { ok: true, mission: m, evidence };
}
// Poll an existing Antigravity interaction until it completes, fails, or
// the poll window ends (mission stays running, resumable). Polling never
// reserves quota and never increments requestCount.
export async function pollAntigravityMission(engine, missionId, { workerId = "main-office", env = process.env, fetchImpl = fetch, pollWindowMs = 50000, pollIntervalMs = 5000, pack = null, firstInteraction = null, internal = false } = {}) {
  const store = engine.store;
  // Never steal the lease from a runner active in this process (Helium
  // defect: poll overwrote lease without an inFlight check). The creating
  // runMission already holds inFlight when it hands off with firstInteraction.
  if (engine.inFlight.has(missionId) && !firstInteraction && !internal)
    return { ok: false, reason: "already_running", detail: "mission is already running in this process — poll not started", mission: store.get("missions", missionId) };
  let mission = store.get("missions", missionId);
  if (!mission) throw new Error("mission not found");
  if (!mission.antigravity?.interactionId) throw new Error("mission has no Antigravity interaction to poll");
  if (mission.status !== "running") throw new Error(`mission is ${mission.status}, not running — nothing to poll`);
  const { key } = resolveApiKey(store, env);
  if (!key) { engine.blockMission(missionId, "key not configured: set GEMINI_API_KEY on the server (one global key for all factories)"); return { ok: false, reason: "key_not_configured" }; }
  // Take/refresh the lease so completeToVerify's owner check passes and no
  // second runner claims it mid-poll.
  mission = store.update("missions", missionId, { lease: { owner: workerId, expiresAt: Date.now() + 120000, heartbeatAt: Date.now() } });
  pack = pack || buildContextPack(store, mission, env);
  const deadline = Date.now() + Math.max(0, pollWindowMs);
  let interaction = firstInteraction;
  for (;;) {
    if (!interaction) {
      try { interaction = await pollAntigravityInteraction({ apiKey: key, interactionId: mission.antigravity.interactionId, fetchImpl }); }
      catch (e) {
        // A poll failure is not a model failure: keep the mission running
        // and resumable, record the poll error honestly on the card.
        const detail = e.name === "TimeoutError" || e.name === "AbortError" ? "poll timed out" : e.message;
        mission = store.update("missions", missionId, { lease: null,
          antigravity: { ...mission.antigravity, status: "running", polls: (mission.antigravity.polls || 0) + 1, lastPollError: detail, lastPolledAt: new Date().toISOString() } });
        store.log("mission.antigravityPollError", { missionId, detail });
        return { ok: false, reason: "antigravity_poll_error", detail, mission };
      }
      mission = store.get("missions", missionId);
      mission = store.update("missions", missionId, { antigravity: { ...mission.antigravity,
        environmentId: interaction.environment_id || interaction.environmentId || mission.antigravity.environmentId,
        status: interactionState(interaction), ...summarizeSteps(interaction.steps),
        polls: (mission.antigravity.polls || 0) + 1, lastPollError: null, lastPolledAt: new Date().toISOString() } });
    }
    const state = interactionState(interaction);
    if (state === "completed") {
      const text = interactionOutputText(interaction);
      const evidence = parseEvidence(text);
      if (!evidence) { engine.blockMission(missionId, `Antigravity reply was not valid evidence JSON — raw reply start: ${rawReplySnippet(text, key)}`); return { ok: false, reason: "invalid_evidence" }; }
      const resolved = resolveModel(store, { factory: mission.factory, mission }, env); evidence.model = resolved.apiModel; evidence.modelId = resolved.modelId;
      return finishEvidence(engine, mission, { workerId, pack, evidence, rawText: text, key, mock: false });
    }
    if (state === "failed") {
      const detail = interaction.error?.message || interaction.error || interaction.status || "unknown";
      engine.blockMission(missionId, `Antigravity interaction failed: ${String(detail).slice(0, 300)} — recovery: requeue to retry as the repair request, or tap \u201cSwitch to 3.5 Flash Lite & requeue\u201d`);
      return { ok: false, reason: "model_error", detail: String(detail) };
    }
    if (Date.now() >= deadline) {
      // Still building in the sandbox. Stay running with an expired lease
      // so run-next / UI auto-poll resumes polling — no new request.
      mission = store.update("missions", missionId, { lease: { owner: workerId, expiresAt: Date.now() - 1, heartbeatAt: Date.now() } });
      engine.checkpoint(missionId, "antigravity-running", { interactionId: mission.antigravity.interactionId, environmentId: mission.antigravity.environmentId, polls: mission.antigravity.polls || 0 });
      return { ok: false, reason: "antigravity_running", detail: "Antigravity sandbox still working — polling resumes automatically, no extra request spent", mission };
    }
    interaction = null;
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    try { engine.heartbeat(missionId, workerId); } catch {}
  }
}

export async function runNext(engine, opts = {}) {
  const mission = engine.claimNext(opts.workerId || "main-office", { factory: opts.factory || null, projectId: opts.projectId || null });
  if (!mission) return { ok: false, reason: "queue_empty" };
  return runMission(engine, mission, opts);
}
