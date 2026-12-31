// Public response shapes: lease tokens / secrets / artifact bodies /
// voice-note audio never leave the server (split from src/server.js).
//
// Bugfix3-09 (M12 + M15 payload half): the old shape was a shallow
// strip — voiceNotes[].dataUrl (multi-MB audio) rode along in every
// broadcast/route response except /api/state, nested child leases and
// token-like fields (apiKey/cipher/authToken) passed through, artifact
// entries lost their `id` (UI could not download/preview from mission
// evidence), Dates became {} and circular data stack-overflowed.
// Now every public shape goes through one deep, cycle-safe cleaner:
// - secret-like keys are dropped at ANY depth (but usage counters like
//   inputTokens/tokenCount and UI keys like idempotencyKey survive);
// - `lease` objects anywhere shrink to the UI-safe fields (no token);
// - `voiceNotes` anywhere lose dataUrl and gain hasAudio, capped to
//   the newest 20 so a legacy mission cannot bloat every poll;
// - artifact entries (artifacts/artifactBodies/artifactRefs) keep id
//   + metadata, lose every body field (content/html/body/source/code),
//   and report bytes/hasContent instead of inlining the file.

const SECRET_KEY_EXACT = /^(dataUrl|token|tokens?[-_]?secret|secret|secrets|password|passwd|pwd|cipher|authorization|cookie|set-cookie|api[-_]?key|access[-_]?key|secret[-_]?key|private[-_]?key|credentials?)$/i;
// camelCase / snake_case suffixes: authToken, access_token, clientSecret,
// globalKeyCipher, refresh-token. Deliberately NOT *Tokens/*Count so
// token-usage accounting fields stay visible.
const SECRET_KEY_SUFFIX = /(Token|Secret|Password|Cipher)$|[-_](token|secret|password|cipher)$/i;
const UNSAFE_KEY = /^(__proto__|constructor|prototype)$/;
const ARTIFACT_BODY_KEYS = new Set(["content", "html", "body", "source", "code", "markdown"]);
const ARTIFACT_LIST_KEYS = new Set(["artifacts", "artifactBodies", "artifactRefs"]);
const LEASE_PUBLIC_KEYS = ["owner", "fence", "expiresAt", "heartbeatAt", "claimedAt"];
const MAX_DEPTH = 32;
const MAX_VOICE_NOTES = 20;

const isSecretKey = (k) => SECRET_KEY_EXACT.test(k) || SECRET_KEY_SUFFIX.test(k);

// One artifact entry -> metadata-only shape. Keeps id (and version,
// status, projectId, sha256, ...) so the UI can preview/download by id
// from mission evidence; bodies are replaced by bytes/hasContent.
function publicArtifactEntry(a, seen, depth) {
  // Legacy string entries are usually a name — but some are the whole
  // HTML body inline, which bloated every poll. Long strings shrink
  // to metadata; short name strings pass through for the legacy UI.
  if (typeof a === "string" && a.length > 4000)
    return { name: /<html[\s>]/i.test(a) ? "result.html" : "artifact.txt", summary: "",
      bytes: Buffer.byteLength(a), hasContent: true, bodyOmitted: true };
  if (!a || typeof a !== "object" || Array.isArray(a)) return clean(a, seen, depth);
  if (seen.has(a)) return null;
  seen.add(a);
  try {
    const out = {};
    let bodyBytes = 0, hasBody = false;
    for (const [k, v] of Object.entries(a)) {
      if (UNSAFE_KEY.test(k) || isSecretKey(k)) continue;
      if (ARTIFACT_BODY_KEYS.has(k)) {
        if (typeof v === "string" && v) { hasBody = true; bodyBytes = Math.max(bodyBytes, Buffer.byteLength(v)); }
        continue;
      }
      const cv = cleanValue(k, v, seen, depth + 1);
      if (cv !== undefined) out[k] = cv;
    }
    if (out.summary == null) out.summary = "";
    out.bytes = typeof out.bytes === "number" && out.bytes > 0 ? out.bytes : bodyBytes;
    out.hasContent = hasBody || Boolean(out.hasContent);
    return out;
  } finally { seen.delete(a); }
}

function publicVoiceNote(n, seen, depth) {
  if (!n || typeof n !== "object" || Array.isArray(n)) return clean(n, seen, depth);
  const out = clean(n, seen, depth); // dataUrl dropped as a secret key
  if (out && typeof out === "object") out.hasAudio = Boolean(n.dataUrl);
  return out;
}

function publicLease(lease, seen, depth) {
  if (!lease || typeof lease !== "object") return null;
  const out = {};
  for (const k of LEASE_PUBLIC_KEYS)
    if (lease[k] !== undefined) out[k] = clean(lease[k], seen, depth + 1);
  return out;
}

// Value cleaner with key context (artifact lists / voice notes / lease
// get their special shapes wherever they appear in the tree).
function cleanValue(key, v, seen, depth) {
  if (key === "lease") return v == null ? null : publicLease(v, seen, depth);
  if (key === "voiceNotes" && Array.isArray(v))
    return v.slice(-MAX_VOICE_NOTES).map((n) => publicVoiceNote(n, seen, depth + 1));
  if (ARTIFACT_LIST_KEYS.has(key) && Array.isArray(v))
    return v.map((a) => publicArtifactEntry(a, seen, depth + 1));
  return clean(v, seen, depth);
}

function clean(v, seen = new Set(), depth = 0) {
  if (v === null || v === undefined) return v === undefined ? undefined : null;
  const t = typeof v;
  if (t === "string" || t === "boolean") return v;
  if (t === "number") return Number.isFinite(v) ? v : null;
  if (t === "bigint") return String(v);
  if (t !== "object") return undefined; // function/symbol: JSON would drop it
  if (depth > MAX_DEPTH) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return { bytes: v.byteLength };
  if (seen.has(v)) return null; // cycle: explicit null, never stack-overflow
  seen.add(v);
  try {
    if (Array.isArray(v))
      return v.map((item) => { const c = clean(item, seen, depth + 1); return c === undefined ? null : c; });
    if (v instanceof Set) return [...v].map((item) => clean(item, seen, depth + 1) ?? null);
    if (v instanceof Map) {
      const out = {};
      for (const [k, val] of v) {
        const key = String(k);
        if (UNSAFE_KEY.test(key) || isSecretKey(key)) continue;
        const cv = cleanValue(key, val, seen, depth + 1);
        if (cv !== undefined) out[key] = cv;
      }
      return out;
    }
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (UNSAFE_KEY.test(k) || isSecretKey(k)) continue;
      const cv = cleanValue(k, val, seen, depth + 1);
      if (cv !== undefined) out[k] = cv;
    }
    return out;
  } finally { seen.delete(v); }
}

// Public mission shape: deep-cleaned (lease token, nested secrets and
// voice-note audio never leave the server; artifact ids preserved).
export const publicMission = (m) => {
  if (!m || typeof m !== "object" || Array.isArray(m)) return m;
  const out = clean(m) || {};
  out.lease = m.lease ? publicLease(m.lease, new Set(), 0) : null;
  if (!Array.isArray(out.voiceNotes)) out.voiceNotes = [];
  return out;
};
// Deep-strip lease tokens (and every other secret-like field) from
// factory/team response shapes. Name kept for existing callers.
export const stripLeaseTokens = (v) => clean(v);
export const publicEvidence = (ev) => {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return ev || null;
  return clean(ev);
};
