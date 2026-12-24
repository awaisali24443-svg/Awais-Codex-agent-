// Phase 0 — data layer. JSON file store locally (atomic writes), same
// collections as schema.sql for Postgres. run_log is append-only.
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export const COLLECTIONS = ["clients", "projects", "missions", "runLog", "quotaLedger", "approvals", "checkpoints", "changeRequests", "skillStates"];
const empty = () => ({ ...Object.fromEntries(COLLECTIONS.map((c) => [c, []])), settings: { globalKeyHint: null, globalKeyCipher: null, globalModelId: null, factoryModels: {}, voice: null, factoryVoice: {} } });

export class Store {
  constructor(path) {
    this.path = path || null; // null = in-memory (tests)
    this.data = empty();
    if (this.path && existsSync(this.path)) {
      const raw = JSON.parse(readFileSync(this.path, "utf8"));
      this.data = { ...empty(), ...raw, settings: { ...empty().settings, ...(raw.settings || {}) } };
    }
  }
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
export const today = () => new Date().toISOString().slice(0, 10);
