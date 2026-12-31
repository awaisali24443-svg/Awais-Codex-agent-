// Shared security primitives (hardening cycle 2, 2026-12-27): ONE
// redactSecrets() every module reuses instead of hand-rolled patterns,
// and a per-key token-bucket rate limiter for expensive authed ops.
// No imports: any module can depend on this without a cycle.

// Scrub secret-shaped text before it is stored, logged, notified, or
// returned. `extraSecrets` = exact known values (env token, API key);
// exact matches are removed only when long enough (>=6 chars) that
// removing them cannot mangle ordinary text. Shape patterns then catch
// credentials we do not know the value of (provider error echoes, raw
// model replies quoting a key, pasted tokens in notes).
export function redactSecrets(input, extraSecrets = []) {
  let s = String(input?.message ?? input ?? "");
  for (const secret of extraSecrets || []) {
    const v = typeof secret === "string" ? secret.trim() : "";
    if (v.length >= 6) s = s.split(v).join("[redacted]");
  }
  return s
    .replace(/postgres(ql)?:\/\/\S+/gi, "[DATABASE_URL]")
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[redacted]") // Google API key shape
    .replace(/github_pat_[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, "[redacted]") // JWT
    // Bounded charset: \S+ ate the rest of a JSON document after
    // "authorization":"Bearer x","token_type":"Bearer",... destroying
    // token_type/name and malforming the JSON completeIdempotency parses.
    .replace(/Bearer\s+[^\s"',}\]]+/gi, "Bearer [redacted]")
    // JSON-quoted shapes: {"token":"...","api_key":"..."} — the generic
    // key[:=]value pattern below cannot cross the quote before the colon,
    // so provider/model JSON echoes leaked verbatim without these.
    .replace(/("(?:api[_-]?key|apikey|x-goog-api-key|x-access-key|access[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|authorization|token|secret|password|passwd)"\s*:\s*")(?:\\.|[^"\\])*(")/gi, "$1[redacted]$2")
    .replace(/('(?:api[_-]?key|apikey|x-goog-api-key|x-access-key|access[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|authorization|token|secret|password|passwd)'\s*:\s*')(?:\\.|[^'\\])*(')/gi, "$1[redacted]$2")
    .replace(/("(?:api[_-]?key|apikey|x-goog-api-key|x-access-key|access[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|authorization|token|secret|password|passwd)"\s*:\s*)(?![{\[])[^\s,}\]]+/gi, '$1"[redacted]"')
    .replace(/(api[_-]?key|apikey|x-goog-api-key|x-access-key|access[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|authorization|token|secret|password|passwd)\s*[:=]\s*"?[^\s"',}]+/gi, "$1=[redacted]");
}

// Token bucket per key (usually client IP): `capacity` burst, refills
// at capacity/windowMs. In-memory only — on serverless each instance
// has its own bucket, so the effective limit is per-instance, not
// global (documented in STRATEGY; a shared store is the upgrade path).
// Honest denial: caller returns 429 + retryAfterSec, never a fake ok.
export function createRateLimiter({ capacity, windowMs = 60_000, now = Date.now, maxKeys = 1000 } = {}) {
  const buckets = new Map(); // key -> { tokens, updatedAt }
  const refillPerMs = capacity / windowMs;
  return {
    capacity, windowMs,
    take(key) {
      const t = now();
      let b = buckets.get(key);
      if (!b) {
        if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value); // evict oldest
        b = { tokens: capacity, updatedAt: t };
        buckets.set(key, b);
      }
      b.tokens = Math.min(capacity, b.tokens + (t - b.updatedAt) * refillPerMs);
      b.updatedAt = t;
      if (b.tokens >= 1) { b.tokens -= 1; return { ok: true, remaining: Math.floor(b.tokens), retryAfterSec: 0 }; }
      return { ok: false, remaining: 0, retryAfterSec: Math.max(1, Math.ceil((1 - b.tokens) / refillPerMs / 1000)) };
    },
  };
}
