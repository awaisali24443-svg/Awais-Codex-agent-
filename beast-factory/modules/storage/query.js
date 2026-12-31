// Postgres query transport: pg pool (Supabase/any Postgres) or Neon HTTP /sql.
import { PostgresFallback } from "./fallback.js";
import { pg, pgPoolConfig, redactDbError, isTransientDbError, isDegradedDbError } from "./pg.js";

export class PostgresQuery extends PostgresFallback {
  async pgPoolOnce() {
    if (this.pgPool) return this.pgPool;
    if (!this.pgPoolPromise) {
      this.pgPoolPromise = (async () => {
        let pool;
        if (this.pgPoolFactory) pool = await this.pgPoolFactory(pgPoolConfig(this.databaseUrl));
        else pool = new pg.Pool(pgPoolConfig(this.databaseUrl));
        // Idle-client errors must never crash the function instance.
        pool.on?.("error", (e) => { this.lastError = e; if (isTransientDbError(e)) this.enterDegraded(e); });
        this.pgPool = pool;
        return pool;
      })().catch((e) => { this.pgPoolPromise = null; throw e; });
    }
    return this.pgPoolPromise;
  }

  async close() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    if (this.fallbackWriteTimer) { clearTimeout(this.fallbackWriteTimer); this.fallbackWriteTimer = null; }
    const pool = this.pgPool; this.pgPool = null; this.pgPoolPromise = null;
    try { await pool?.end?.(); } catch {}
  }

  async query(sql, params = []) {
    if (this.driver === "pg") {
      try {
        if (this.pgQueryImpl) {
          const r = await this.pgQueryImpl(sql, params);
          return Array.isArray(r) ? r : (r?.rows || []);
        }
        const pool = await this.pgPoolOnce();
        const r = await pool.query(sql, params);
        return r?.rows || [];
      } catch (e) {
        const unreachable = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET"].includes(e?.code)
          || /timeout|unreachable|getaddrinfo|SSL connection|certificate/i.test(String(e?.message || ""));
        const err = new Error(`${unreachable ? "Postgres unreachable" : "Postgres error"}: ${redactDbError(e, this.databaseUrl)}`);
        err.code = e?.code; err.status = e?.status;
        if (isDegradedDbError(err) || isDegradedDbError(e)) this.enterDegraded(err);
        throw err;
      }
    }
    let res;
    try {
      res = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "Neon-Connection-String": this.databaseUrl },
        body: JSON.stringify({ query: sql, params }),
        signal: AbortSignal.timeout(8000),
      });
    } catch (e) {
      const err = new Error(`Postgres unreachable: ${redactDbError(e, this.databaseUrl)}`);
      err.code = e?.code; err.status = e?.status;
      this.enterDegraded(err);
      throw err;
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) {
      const err = new Error(`Postgres error ${res.status}: ${redactDbError(data?.message || text, this.databaseUrl)}`);
      err.status = res.status;
      if (isDegradedDbError(err)) this.enterDegraded(err);
      throw err;
    }
    return data?.rows || [];
  }
}
