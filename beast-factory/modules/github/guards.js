// GitHub integration — push verified project artifacts to GitHub after the
// deploy approval gate, and read back repo / workflow / deployment status.
//
// Security contract (non-negotiable):
// - Token comes ONLY from server env GITHUB_TOKEN (Vercel env in prod).
//   It is never stored in the store, never logged, never returned, and is
//   redacted from every error this module throws.
// - Missing token = fail closed (503-class error), never a fake success.
// - Repos are created PRIVATE unless the caller explicitly says otherwise.
// - This module never deploys anything; it pushes code and reads status.
//   Deployment stays behind Awais's deploy approval + the host (Vercel).

import { redactSecrets } from "../security/backend.js";
export const API_BASE = "https://api.github.com";
export const MAX_FILE_BYTES = 900_000; // Contents API practical ceiling per file
export const MAX_FILES = 100;

export const githubConfigured = (env = process.env) =>
  typeof env.GITHUB_TOKEN === "string" && env.GITHUB_TOKEN.trim().length > 0;

// Boolean only — no token, no last-4 hint leaves this module.
export function githubStatus(env = process.env) {
  return { configured: githubConfigured(env), tokenSource: githubConfigured(env) ? "env:GITHUB_TOKEN" : null };
}

export function redactGithubError(err, env = process.env) {
  const token = typeof env.GITHUB_TOKEN === "string" ? env.GITHUB_TOKEN.trim() : "";
  // Exact token + every secret shape (shared redactSecrets).
  return redactSecrets(String(err?.message || err || "unknown GitHub error"), [token]);
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
export function cleanName(v, label) {
  const s = typeof v === "string" ? v.trim() : "";
  if (!NAME_RE.test(s) || s.includes("..")) {
    const e = new Error(`invalid ${label}: use letters, digits, dot, dash, underscore (max 100)`);
    e.statusCode = 400; throw e;
  }
  return s;
}
export function cleanBranch(v) {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s || s.length > 200 || s.includes("..") || s.startsWith("/") || s.endsWith("/") ||
      /[\s~^:?*[\]\\]/.test(s) || s.endsWith(".lock")) {
    const e = new Error("invalid branch name"); e.statusCode = 400; throw e;
  }
  return s;
}
export function cleanPath(v) {
  const s = typeof v === "string" ? v.trim().replace(/^\/+/, "") : "";
  if (!s || s.length > 400 || s.split("/").some((p) => !p || p === "." || p === "..") || /[\0-\x1f]/.test(s)) {
    const e = new Error(`invalid file path: ${String(v).slice(0, 80)}`); e.statusCode = 400; throw e;
  }
  return s;
}
// Push blast-radius guards: workflow files can run arbitrary CI with repo
// secrets, .git/** is never content. Secret scan refuses credential-shaped
// values, listing the PATH only — the value never reaches an error/log.
const SECRET_PATTERNS = [
  ["github fine-grained PAT", /github_pat_[A-Za-z0-9_]{20,}/],
  ["github token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ["bearer token", /Bearer\s+[A-Za-z0-9._~+/=-]{20,}/],
  ["google api key", /AIza[0-9A-Za-z_-]{20,}/],
  ["private key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ["credential assignment", /(?:^|\n)\s*(?:export\s+)?[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH)[A-Za-z0-9_]*\s*[:=]\s*["']?(?!example|placeholder|changeme|your[-_]|xxx|<)[A-Za-z0-9._~+/=-]{20,}/i],
  ["database url with credentials", /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s/:@]+:(?!pass(?:word)?@|changeme@|example@|xxx|<|your[-_])[^\s/@]+@/i],
  ["aws access key", /\bAKIA[0-9A-Z]{16}\b/],
];
export function scanForSecrets(content) {
  const text = String(content ?? "");
  for (const [label, re] of SECRET_PATTERNS) if (re.test(text)) return label;
  return null;
}
export function assertPushableFile(path, content) {
  const p = cleanPath(path);
  const base = p.split("/").pop().toLowerCase();
  if (p === ".git" || p.startsWith(".git/") || p === ".github/workflows" || p.startsWith(".github/workflows/")
      || (base.startsWith(".env") && !/\.(example|sample|template)$/.test(base))) {
    const e = new Error(`secret scan refused push path: ${p} (.github/workflows/**, .git/** and .env* are never pushed by WAIS Studio)`);
    e.statusCode = 400; e.code = "blocked_push_path"; throw e;
  }
  if (typeof content === "string") {
    const label = scanForSecrets(content);
    if (label) {
      const e = new Error(`secret scan refused push: ${p} contains a credential-shaped value (${label}) — remove it, secrets live in server env only`);
      e.statusCode = 400; e.code = "secret_scan_refused"; throw e;
    }
  }
  return p;
}
export const slugifyRepo = (name) =>
  String(name || "wais-studio-project").toLowerCase().replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "").slice(0, 100) || "wais-studio-project";
