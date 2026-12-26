// M6b Antigravity provider (Interactions API)
import { buildPrompt } from "../evidence/backend.js";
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

