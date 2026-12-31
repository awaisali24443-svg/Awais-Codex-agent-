// Beast Factory configuration: lanes (MODEL-LANES.md, checked 2026-12-24)
// and the 10 factories. ONE Google project, ONE global API key.
// Per-factory key settings exist in the UI but are INACTIVE by design.
import { FACTORIES, factoryBySlug } from "../modules/factories/registry.js";
export { FACTORIES, factoryBySlug };
export const LANES = {
  builder:   { label: "Builder",   budgetPerDay: 100,   models: ["Antigravity sandbox agent (default; live-verified 2026-12-26)", "Helium (backup; Antigravity 503 auto-recovery target)", "Hydrogen (selectable; 503/timeout observed live 2026-12-24)"], envModel: "GEMINI_MODEL_BUILDER", defaultModel: "antigravity-preview-09-2026" },
  brain:     { label: "Deep",     budgetPerDay: 100,   models: ["Helium", "Hydrogen", "3.8 Flash", "3.7 Flash", "3.6 Flash", "3.5 Flash", "3 Flash Preview"], envModel: "GEMINI_MODEL_BRAIN", defaultModel: "gemini-helium" },
  workhorse: { label: "Fast", budgetPerDay: 1000,  models: ["3.5 Flash Lite", "3.1 Flash Lite"], envModel: "GEMINI_MODEL_WORKHORSE", defaultModel: "gemini-3.5-flash-lite" },
  bulk:      { label: "Bulk",      budgetPerDay: 28800, models: ["3.5 Flash Lite (default)", "Gemma 4 31B (selectable; 503 observed live 2026-12-24)", "Gemma 4 26B"], envModel: "GEMINI_MODEL_BULK", defaultModel: "gemini-3.5-flash-lite" },
  router:    { label: "Router",    budgetPerDay: 20000, models: ["Decision 2", "Decision 1 (ID unverified)"], envModel: "GEMINI_MODEL_ROUTER", defaultModel: "gemini-decision-2" },
  memory:    { label: "Memory",    budgetPerDay: 2000,  models: ["Embedding 2 (ID unverified)", "Embedding 1 (ID unverified)"], envModel: "GEMINI_MODEL_MEMORY", defaultModel: null },
};

// FACTORIES: each worker owns modules/factories/<slug>/ (data/backend/api/ui/test);
// registry.js composes them. LANES stay shared core here.

// ---- Production detection, FAIL-CLOSED (bugfix3-10, bugs-5 C1) ----
// The old check (modules/missions/transitions.js isProductionEnv:
// VERCEL==="1" || NODE_ENV==="production") missed Render/Railway and any
// NODE_ENV typo, so a hosted deploy with BEAST_ACCESS_KEY unset/typo'd
// served the data API open and honoured BEAST_MOCK /
// WHATSAPP_ALLOW_UNSIGNED_WEBHOOK. This is the canonical replacement;
// src/server/auth-gate.js enforces it at the HTTP boundary (it runs
// before the webhook/mission routes). Integration-7: app.js, workers,
// boot, routes-whatsapp/missions and the transitions re-export all use
// isProductionEnv below — there is no second definition. The auth-gate
// flag scrub remains as a backstop for direct env readers.
//
// Rules:
// - Hosted-platform signal (Render/Railway/Vercel/Fly/Heroku/Netlify/
//   Lambda/Cloud Run) => production, whatever NODE_ENV says. A hosted
//   NODE_ENV=development is a misconfiguration, not a dev convenience.
// - NODE_ENV=production (trimmed, case-insensitive) => production.
// - NODE_ENV set to anything else unrecognised (prod, produciton,
//   staging, ...) => production. A typo must never bypass the gate.
// - Explicit local only: NODE_ENV=development|test, BEAST_MOCK=1, or
//   BEAST_LOCAL_DEV=1 — and only with NO hosted signal. Never set these
//   on a public host; hosted signals override them anyway.
// - NODE_ENV unset + no hosted signal + no explicit local flag is
//   UNKNOWN: production-like for any non-local request (see
//   isLocalDevRequest), open only from localhost. That preserves
//   `npm start` on a laptop and the test suite (127.0.0.1, BEAST_MOCK)
//   while an unrecognised public host fails closed without a key.
export const HOSTED_ENV_KEYS = [
  "VERCEL", "VERCEL_ENV", "VERCEL_URL",
  "RENDER", "RENDER_EXTERNAL_URL", "RENDER_EXTERNAL_HOSTNAME", "RENDER_SERVICE_ID",
  "RAILWAY_ENVIRONMENT", "RAILWAY_ENVIRONMENT_NAME", "RAILWAY_PROJECT_ID",
  "RAILWAY_SERVICE_ID", "RAILWAY_PUBLIC_DOMAIN",
  "FLY_APP_NAME", "HEROKU_APP_NAME", "DYNO", "NETLIFY",
  "AWS_LAMBDA_FUNCTION_NAME", "K_SERVICE", "DENO_DEPLOYMENT_ID",
];
const envVal = (env, key) => String(env?.[key] ?? "").trim();
export const hostedEnvSignal = (env = process.env) =>
  HOSTED_ENV_KEYS.find((k) => envVal(env, k) !== "" && envVal(env, k) !== "0" && envVal(env, k).toLowerCase() !== "false") || null;
export const nodeEnvOf = (env = process.env) => envVal(env, "NODE_ENV").toLowerCase();
export const explicitLocalEnv = (env = process.env) =>
  ["development", "test"].includes(nodeEnvOf(env))
  || envVal(env, "BEAST_MOCK") === "1"
  || envVal(env, "BEAST_LOCAL_DEV") === "1";

// hardProd: unambiguously production/hosted — dev flags refused.
// unknown: no signal either way — caller must fail closed unless the
// request itself is local (isLocalDevRequest).
export function detectProductionEnv(env = process.env) {
  const hosted = hostedEnvSignal(env);
  const nodeEnv = nodeEnvOf(env);
  const explicitLocal = explicitLocalEnv(env);
  if (hosted) return { hardProd: true, unknown: false, hosted, nodeEnv, explicitLocal, reason: `hosted:${hosted}` };
  if (nodeEnv === "production") return { hardProd: true, unknown: false, hosted, nodeEnv, explicitLocal, reason: "NODE_ENV=production" };
  if (nodeEnv && !["development", "test"].includes(nodeEnv))
    return { hardProd: true, unknown: false, hosted, nodeEnv, explicitLocal, reason: `NODE_ENV unrecognised (${nodeEnv}) — fail closed` };
  if (explicitLocal) return { hardProd: false, unknown: false, hosted, nodeEnv, explicitLocal, reason: "explicit local dev" };
  return { hardProd: false, unknown: true, hosted, nodeEnv, explicitLocal, reason: "unknown env — fail closed unless localhost" };
}

// THE single production check for non-request contexts (app ctx.isProd,
// workers mock gate, boot log, async-submit, webhook defence-in-depth).
// hardProd only: an UNKNOWN env is not hard production — request paths
// must use effectiveProduction() so unknown fails closed for non-local
// callers while localhost dev stays open. Dev-flag gates are safe with
// hardProd alone because BEAST_MOCK=1 is itself an explicit-local signal
// (unknown + mock cannot co-occur), and hosted/typo signals override it.
export const isProductionEnv = (env = process.env) => detectProductionEnv(env).hardProd;

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost"]);
export const isLoopbackAddress = (addr) => LOOPBACK.has(String(addr || "").trim().toLowerCase())
  || /^127\.\d+\.\d+\.\d+$/.test(String(addr || "").trim());
// Local = loopback socket (or in-process invoke with no socket), a
// localhost/absent Host, and NO proxy forwarding headers. A public
// client spoofing Host: localhost still has a public remoteAddress;
// a hosted proxy adds x-forwarded-* and a non-loopback peer. Either
// defeats the exemption, which is the point.
export function isLocalDevRequest(req) {
  const headers = req?.headers || {};
  if (headers["x-forwarded-for"] || headers["x-forwarded-host"] || headers["x-forwarded-proto"]) return false;
  const remote = req?.socket?.remoteAddress || req?.connection?.remoteAddress || "";
  if (remote && !isLoopbackAddress(remote)) return false;
  const host = String(headers.host || "").trim().toLowerCase().replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return host === "" || LOOPBACK.has(host) || /^127\.\d+\.\d+\.\d+$/.test(host);
}

// Effective production for one request. ctxIsProd (the old helper's
// verdict, passed via ctx) can only tighten, never loosen.
export function effectiveProduction(env = process.env, req = null, ctxIsProd = false) {
  const det = detectProductionEnv(env);
  const localRequest = isLocalDevRequest(req);
  const prodLike = Boolean(ctxIsProd) || det.hardProd || (det.unknown && !localRequest);
  return { ...det, localRequest, prodLike };
}
// Mock/unsigned gates, consistent with the auth gate: dev flags are
// honoured only outside hard production; unsigned webhooks only from
// a local request (Meta's real calls are never localhost — a public
// unsigned webhook is spoofable, flag or not).
export const mockAllowed = (env = process.env) => envVal(env, "BEAST_MOCK") === "1" && !detectProductionEnv(env).hardProd;
export const unsignedWebhookAllowed = (env = process.env, req = null) =>
  envVal(env, "WHATSAPP_ALLOW_UNSIGNED_WEBHOOK") === "1"
  && !detectProductionEnv(env).hardProd && isLocalDevRequest(req);
