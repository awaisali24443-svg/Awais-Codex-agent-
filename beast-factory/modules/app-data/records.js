// Per-project data collections for published apps (Phase 12).
// Records live in the appRecords collection of the existing state
// store (Postgres jsonb / JSON file), scoped by lineageKey — the
// publish key already in the stable /app/<key> link. No new secret
// is embedded in generated pages: the page reads its key from its
// own URL at runtime. Public access additionally requires a LIVE
// publish record (enforced by the route via publishedArtifact).
import { createHash } from "node:crypto";
import { sanitizePublic, validCollection, validateSubmission } from "./validate.js";

export const MAX_PER_APP = 1000; // whole-doc store ceiling per app
const rows = (store) => store.data.appRecords || [];
const byTimeDesc = (a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || ""));

export function createRecord(store, lineageKey, collection, body) {
  if (!validCollection(collection)) { const e = new Error("unknown collection"); e.statusCode = 400; e.code = "bad_collection"; throw e; }
  const { data, honeypot } = validateSubmission(body);
  if (honeypot) return { dropped: true, record: null }; // bot: pretend success
  const mine = rows(store).filter((r) => r.lineageKey === lineageKey);
  if (mine.length >= MAX_PER_APP) { const e = new Error("this app's inbox is full — owner must clear old records in WAIS Studio"); e.statusCode = 429; e.code = "inbox_full"; throw e; }
  // Double-tap / retry dedupe: identical payload within 60s = same record.
  const hash = createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 24);
  const dupe = mine.find((r) => r.collection === collection && r.hash === hash
    && Date.now() - Date.parse(r.createdAt || 0) < 60_000);
  if (dupe) return { dropped: false, record: dupe, deduplicated: true };
  const record = store.insert("appRecords", { lineageKey, collection, data, hash, status: "new" });
  return { dropped: false, record, deduplicated: false };
}
export function listRecords(store, lineageKey, collection = null, { publicView = false, limit = 100 } = {}) {
  return rows(store)
    .filter((r) => r.lineageKey === lineageKey && (!collection || r.collection === collection))
    .sort(byTimeDesc).slice(0, Math.min(limit, 200))
    .map((r) => publicView
      ? { id: r.id, collection: r.collection, data: sanitizePublic(r.data), status: r.status, createdAt: r.createdAt }
      : { id: r.id, collection: r.collection, data: r.data, status: r.status, createdAt: r.createdAt });
}
export const collectionCounts = (store, lineageKey) =>
  rows(store).filter((r) => r.lineageKey === lineageKey)
    .reduce((acc, r) => ((acc[r.collection] = (acc[r.collection] || 0) + 1), acc), {});
export function deleteRecord(store, lineageKey, id) {
  const i = rows(store).findIndex((r) => r.id === id && r.lineageKey === lineageKey);
  if (i < 0) return false;
  store.data.appRecords.splice(i, 1); store.save(); return true;
}
export function setRecordStatus(store, lineageKey, id, status) {
  if (!["new", "seen", "done"].includes(status)) { const e = new Error("status must be new, seen or done"); e.statusCode = 400; throw e; }
  const r = rows(store).find((x) => x.id === id && x.lineageKey === lineageKey);
  return r ? store.update("appRecords", r.id, { status }) : null;
}
