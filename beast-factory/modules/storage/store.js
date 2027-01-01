// JSON file store (atomic writes) + in-memory store for tests.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
// (renameSync also quarantines a corrupt store file — see constructor)
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { COLLECTION_CAPS, empty, normalizeState, pruneDedupe } from "./state.js";
import { trimState, needsTrim } from "./cleanup.js";

export class Store {
  constructor(path) {
    this.kind = "json"; // NeonStore overrides to "postgres"
    this.path = path || null; // null = in-memory (tests)
    this.data = empty();
    if (this.path && existsSync(this.path)) {
      try {
        const raw = JSON.parse(readFileSync(this.path, "utf8"));
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("store is not an object");
        this.data = normalizeState(raw);
      } catch {
        // Corrupt store (crash mid-write on ephemeral /tmp, truncated file):
        // quarantine it and start empty instead of 500-ing every request
        // until the next cold start. The corrupt copy is kept for inspection.
        try { renameSync(this.path, this.path + ".corrupt-" + Date.now()); } catch {}
        this.data = empty();
      }
    }
  }
  // Async lifecycle hooks — no-ops for JSON, real work in NeonStore.
  async ready() {}
  async refresh() {}
  async flush() {}
  save() {
    if (needsTrim(this.data)) { const t = trimState(this.data); if (t.trimmed) { this.data = t.data; this.lastTrim = t; } }
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`; // unique: two local processes sharing one tmp raced rename
    writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    renameSync(tmp, this.path); // atomic: suspension mid-write cannot corrupt
  }
  insert(coll, rec) {
    // id/createdAt are store-owned: a caller record can never override them
    // (previously {...defaults, ...rec} let any rec silently forge a chosen
    // id or backdate createdAt, corrupting identity/merge invariants).
    const { id: _ignoredId, createdAt: _ignoredCreatedAt, ...rest } = rec || {};
    const r = { ...rest, id: randomUUID(), createdAt: new Date().toISOString() };
    this.data[coll].push(r);
    const cap = COLLECTION_CAPS[coll];
    if (cap && this.data[coll].length > cap) {
      // Dedupe eviction must not resurrect a replay: drop only EXPIRED
      // claims first (45d > Meta/agent redelivery windows); hard cap is
      // last resort and documented as the whole-doc ceiling.
      if (coll === "whatsappDedupe") this.data[coll] = pruneDedupe(this.data[coll]);
      if (this.data[coll].length > cap) this.data[coll] = this.data[coll].slice(-cap);
    }
    this.save(); return r; }
  get(coll, id) { return this.data[coll].find((r) => r.id === id) || null; }
  all(coll, filter = () => true) { return this.data[coll].filter(filter); }
  update(coll, id, patch) {
    const r = this.get(coll, id); if (!r) return null;
    const { id: _ignoredId, createdAt: _ignoredCreatedAt, ...rest } = patch || {}; // identity fields are immutable
    Object.assign(r, rest, { updatedAt: new Date().toISOString() }); this.save(); return r; }
  log(type, detail = {}) { // append-only audit trail
    const entry = { id: randomUUID(), at: new Date().toISOString(), type, ...detail };
    this.data.runLog.push(entry); if (this.data.runLog.length > 500) this.data.runLog = this.data.runLog.slice(-500); // cap (Helium)
    this.save(); return entry;
  }
}
