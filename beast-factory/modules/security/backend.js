// Shared security primitives (hardening cycle 2, 2026-12-27): ONE
// redactSecrets() every module reuses instead of hand-rolled patterns,
// and a per-key token-bucket rate limiter for expensive authed ops.
// No imports: any module can depend on this without a cycle.

// Key names whose value is always a credential, in JSON / JS-object /
// `key=value` / `key: value` shapes. One alternation so the shapes
// below cannot drift apart. Bare `key` is deliberately NOT here (it is
// an ordinary JSON field name); it is handled separately, only in
// `key=<long value>` query/assignment form.
const SECRET_KEYS =
  "api[_-]?key|apikey|x-api-key|x-goog-api-key|x-access-key|access[_-]?key|" +
  "access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|" +
  "private[_-]?key|authorization|set-cookie|cookie|session[_-]?id|token|secret|password|passwd";

// Scrub secret-shaped text before it is stored, logged, notified, or
// returned. `extraSecrets` = exact known values (env token, API key);
// exact matches are removed only when long enough (>=6 chars) that
// removing them cannot mangle ordinary text. Shape patterns then catch
// credentials we do not know the value of (provider error echoes, raw
// model replies quoting a key, pasted tokens in notes).
//
// Ordering matters: PEM blocks and Authorization schemes run before
// the generic key[:=]value pattern, which used to eat only the word
// "Basic" and leave the base64 credential behind. JSON-quoted shapes
// run before the plain header-line patterns (guarded by a lookbehind
// for the opening quote) so redacted JSON stays parseable —
// completeIdempotency() JSON.parse()s this output.
export function redactSecrets(input, extraSecrets = []) {
  let s = String(input?.message ?? input ?? "");
  for (const secret of extraSecrets || []) {
    const v = typeof secret === "string" ? secret.trim() : "";
    if (v.length >= 6) s = s.split(v).join("[redacted]");
  }
  return s
    // PEM private keys (RSA/EC/OPENSSH/ENCRYPTED/PGP/...), terminated
    // block first, then a truncated block: header plus its base64 body
    // lines (real newlines or JSON-escaped \n). Certificates are public
    // and intentionally not matched.
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[redacted]")
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:(?:\\n|\s)+[A-Za-z0-9+/]{8,}={0,2})*/g, "[redacted]")
    // Connection strings. Bounded charset: \S+ ate the rest of a JSON
    // document after the URL, destroying following fields.
    .replace(/postgres(?:ql)?:\/\/[^\s"',}\]]+/gi, "[DATABASE_URL]")
    // URL userinfo for any other scheme: https://user:pass@host.
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"',}\]]+:[^\s/@:"',}\]]+@/gi, "$1[redacted]@")
    // Provider token shapes.
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[redacted]") // Google API key
    .replace(/\bya29\.[0-9A-Za-z_-]{10,}/g, "[redacted]") // Google OAuth access token
    .replace(/\bGOCSPX-[0-9A-Za-z_-]{10,}/g, "[redacted]") // Google OAuth client secret
    .replace(/github_pat_[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[redacted]")
    .replace(/\bglpat-[A-Za-z0-9_-]{20,}\b/g, "[redacted]") // GitLab PAT
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted]") // OpenAI/Anthropic-style
    .replace(/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/g, "[redacted]") // Stripe
    .replace(/\bwhsec_[A-Za-z0-9]{16,}\b/g, "[redacted]") // Stripe webhook secret
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[redacted]") // Slack
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]") // AWS access key id
    .replace(/\bEAA[A-Za-z0-9_-]{20,}\b/g, "[redacted]") // Meta / WhatsApp access token
    .replace(/\bnpm_[A-Za-z0-9]{20,}\b/g, "[redacted]")
    .replace(/\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g, "[redacted]") // SendGrid
    .replace(/\bAGE-SECRET-KEY-1[0-9A-Z]{20,}\b/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, "[redacted]") // JWT
    // Authorization schemes: the credential is the token AFTER the
    // scheme word. Bounded charset so JSON after the value survives.
    // Credential-shaped value required (digit/symbol or >=16 chars) so
    // prose like "basic ingredients" / "bearer bonds" survives; a bare
    // all-letter value after `Authorization:` is still caught below.
    .replace(/\b(Basic|Bearer|Token|ApiKey)\s+(?=[A-Za-z0-9._~+/=-]{16,}\b|[A-Za-z0-9._~+/=-]*[0-9+/=_-]|[A-Za-z0-9._~+/=-]*\.[A-Za-z0-9])[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [redacted]")
    // Digest auth carries the proof in response=/nonce= params.
    .replace(/\b(response|nonce|cnonce|opaque)\s*=\s*"?[^\s"',}]+/gi, "$1=[redacted]")
    // JSON-quoted shapes: {"token":"...","cookie":"..."} — the generic
    // key[:=]value pattern below cannot cross the quote before the colon,
    // so provider/model JSON echoes leaked verbatim without these.
    .replace(new RegExp(`("(?:${SECRET_KEYS})"\\s*:\\s*")(?:\\\\.|[^"\\\\])*(")`, "gi"), "$1[redacted]$2")
    .replace(new RegExp(`('(?:${SECRET_KEYS})'\\s*:\\s*')(?:\\\\.|[^'\\\\])*(')`, "gi"), "$1[redacted]$2")
    // JSON array values, e.g. {"set-cookie":["a=b","c=d"]}.
    .replace(/("(?:set-cookie|cookie|authorization)"\s*:\s*)\[(?:\\.|[^\]\\])*\]/gi, '$1"[redacted]"')
    // Unquoted JSON values only ({"token":123456}): a quoted value was
    // already handled above — re-matching it here ate `"[redacted` and
    // left `]"` behind, corrupting the JSON.
    .replace(new RegExp(`("(?:${SECRET_KEYS})"\\s*:\\s*)(?![{\\["'])[^\\s,}\\]"']+`, "gi"), '$1"[redacted]"')
    // JS-object echoes with unquoted keys: {cookie: 'a=b', token: "x"}.
    .replace(new RegExp(`\\b(${SECRET_KEYS})\\s*:\\s*(["'])(?:\\\\.|(?!\\2)[^\\\\])*\\2`, "gi"), "$1: $2[redacted]$2")
    // Plain header lines. Lookbehind skips JSON keys (handled above,
    // quotes preserved). Cookie/Set-Cookie values run to end of line:
    // `;` separates cookies, so nothing after them on the line is safe
    // to keep. Authorization stops at , or ; (Digest params are already
    // redacted above) so trailing log context survives.
    .replace(/(?<![\w"'-])(set-cookie|cookie)\s*:\s*[^\n"'}]+/gi, "$1: [redacted]")
    // Assignment form too: cookie=theme=dark; session=... (the generic
    // pattern below stops at the first `;` and would leak later pairs).
    .replace(/\b(set-cookie|cookie)\s*=\s*[^\n"'}]+/gi, "$1=[redacted]")
    .replace(/(?<![\w"'-])authorization\s*:\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\n,;}"']+)/gi, "authorization: [redacted]")
    // Generic key[:=]value. Value stops at & and ; so a query string's
    // later params survive: ?api_key=...&page=2.
    .replace(new RegExp(`(${SECRET_KEYS})\\s*[:=]\\s*"?[^\\s"',}&;]+`, "gi"), "$1=[redacted]")
    // Bare key=/sig=/signature= (Google-style ?key=..., signed URLs):
    // only with a credential-length value, so prose like "key: name"
    // and the JSON field "key" are untouched.
    .replace(/\b(key|sig|signature)\s*=\s*"?[^\s"',}&;]{8,}/gi, "$1=[redacted]");
}

// Token bucket per key (usually client IP): `capacity` burst, refills
// at capacity/windowMs. In-memory only — on serverless each instance
// has its own bucket, so the effective limit is per-instance, not
// global (documented in STRATEGY; a shared store is the upgrade path).
// Honest denial: caller returns 429 + retryAfterSec, never a fake ok.
//
// Memory bound without a flood bypass: when maxKeys buckets exist, a
// new key may only evict buckets that have fully refilled (evicting
// one loses nothing — it would be recreated full). The old
// evict-oldest-inserted let an attacker flood fresh keys to evict a
// victim's drained bucket and reset their allowance. If every bucket
// is still partially drained, the new key is refused (429) until the
// soonest bucket refills instead of evicting an active one.
export function createRateLimiter({ capacity, windowMs = 60_000, now = Date.now, maxKeys = 1000 } = {}) {
  const buckets = new Map(); // key -> { tokens, updatedAt }, LRU-ordered
  const refillPerMs = capacity / windowMs;
  const refilled = (b, t) => Math.min(capacity, b.tokens + Math.max(0, t - b.updatedAt) * refillPerMs);
  return {
    capacity, windowMs,
    take(key) {
      const t = now();
      let b = buckets.get(key);
      if (b) {
        buckets.delete(key); // LRU touch
        buckets.set(key, b);
      } else {
        if (buckets.size >= maxKeys) {
          for (const [k, v] of buckets) if (refilled(v, t) >= capacity) buckets.delete(k);
        }
        if (buckets.size >= maxKeys) {
          let soonestMs = Infinity;
          for (const v of buckets.values())
            soonestMs = Math.min(soonestMs, (capacity - refilled(v, t)) / refillPerMs);
          return { ok: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil(soonestMs / 1000)) };
        }
        b = { tokens: capacity, updatedAt: t };
        buckets.set(key, b);
      }
      b.tokens = refilled(b, t);
      b.updatedAt = t;
      if (b.tokens >= 1) { b.tokens -= 1; return { ok: true, remaining: Math.floor(b.tokens), retryAfterSec: 0 }; }
      return { ok: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil((1 - b.tokens) / refillPerMs / 1000)) };
    },
  };
}
