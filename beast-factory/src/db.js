// Phase 0 — data layer. JSON file store locally (atomic writes), same
// collections as schema.sql for Postgres. run_log is append-only.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
// (renameSync also quarantines a corrupt store file — see constructor)
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export const COLLECTIONS = ["clients", "projects", "missions", "runLog", "quotaLedger", "approvals", "checkpoints", "changeRequests", "skillStates", "whatsappMessages", "whatsappOutbox"];
export const emptyState = () => ({ ...Object.fromEntries(COLLECTIONS.map((c) => [c, []])), settings: { globalKeyHint: null, globalKeyCipher: null, globalModelId: null, factoryModels: {}, voice: null, factoryVoice: {}, whatsappAgentKeyHint: null, whatsappAgentKeyCipher: null, whatsappAgentState: null } });
const empty = emptyState;
// Coerce any loaded document (JSON file or Postgres jsonb) into full shape.
export function normalizeState(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty();
  const data = { ...empty(), ...raw, settings: { ...empty().settings, ...(raw.settings || {}) } };
  for (const c of COLLECTIONS) if (!Array.isArray(data[c])) data[c] = [];
  return data;
}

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
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = this.path + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    renameSync(tmp, this.path); // atomic: suspension mid-write cannot corrupt
  }
  insert(coll, rec) { const r = { id: randomUUID(), createdAt: new Date().toISOString(), ...rec }; this.data[coll].push(r); this.save(); return r; }
  get(coll, id) { return this.data[coll].find((r) => r.id === id) || null; }
  all(coll, filter = () => true) { return this.data[coll].filter(filter); }
  update(coll, id, patch) { const r = this.get(coll, id); if (!r) return null; Object.assign(r, patch, { updatedAt: new Date().toISOString() }); this.save(); return r; }
  log(type, detail = {}) { // append-only audit trail
    const entry = { id: randomUUID(), at: new Date().toISOString(), type, ...detail };
    this.data.runLog.push(entry); this.save(); return entry;
  }
}
// Quota day in Awais's timezone (Asia/Karachi), so "today" in the UI resets
// at his midnight, not 05:00 PKT (UTC midnight).
export const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Karachi", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
