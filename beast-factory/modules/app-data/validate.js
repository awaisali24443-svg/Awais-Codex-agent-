// Validation for public app-data submissions (Phase 12 backend).
// Generated pages are public, so every field is untrusted: bounded
// shape, scalar values only, no nested objects/arrays, no reserved
// keys. Honeypot field filled = bot: caller pretends success, drops.
export const COLLECTION_RE = /^[a-z][a-z0-9-]{1,30}$/;
const RESERVED = new Set(["settings", "missions", "artifacts", "deployments", "clients", "projects", "admin", "auth"]);
const FIELD_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,40}$/;
export const MAX_FIELDS = 20, MAX_VALUE = 1000, MAX_BYTES = 8192;

const err = (msg, code) => { const e = new Error(msg); e.statusCode = 400; e.code = code; return e; };

export function validCollection(name) {
  return typeof name === "string" && COLLECTION_RE.test(name) && !RESERVED.has(name);
}
// Returns { data, honeypot } or throws 400 with a visitor-safe message.
export function validateSubmission(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw err("submission must be a JSON object", "bad_submission");
  const honeypot = Boolean(String(body._hp || body.website || "").trim());
  const raw = body.data && typeof body.data === "object" && !Array.isArray(body.data) ? body.data : body;
  const entries = Object.entries(raw).filter(([k]) => !["_hp", "website", "data"].includes(k));
  if (!entries.length || entries.length > MAX_FIELDS) throw err(`form must send 1-${MAX_FIELDS} fields`, "bad_fields");
  const data = {};
  for (const [k, v] of entries) {
    if (!FIELD_RE.test(k) || k.startsWith("_")) throw err(`invalid field name: ${k.slice(0, 40)}`, "bad_field");
    if (v == null) continue;
    if (typeof v === "string") { const s = v.trim(); if (s) data[k] = s.slice(0, MAX_VALUE); }
    else if (typeof v === "number" && Number.isFinite(v)) data[k] = v;
    else if (typeof v === "boolean") data[k] = v;
    else throw err(`field ${k} must be text, number or yes/no`, "bad_value");
  }
  if (!Object.keys(data).length) throw err("form is empty — fill at least one field", "empty_form");
  if (Buffer.byteLength(JSON.stringify(data)) > MAX_BYTES) throw err("submission too large", "too_large");
  return { data, honeypot };
}
// Public GET never leaks contact details: phone/email/address-like
// fields are stripped; the owner dashboard (login-gated) sees all.
const PRIVATE_RE = /phone|mobile|whatsapp|email|address|password|secret|token|cnic|nic/i;
export const sanitizePublic = (data) =>
  Object.fromEntries(Object.entries(data || {}).filter(([k]) => !PRIVATE_RE.test(k)));
