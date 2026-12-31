// WhatsApp dedupe + log trimming (split from backend.js; backend.js re-exports).
// BF-04: dedupe lives in its own collection (cap 5000, merge-union by
// key), separate from the 300-entry display history — an old signed
// webhook replay can never become processable again after trimming.
// Check+insert is one synchronous mutation; cross-instance merge unions.
export function claimDedupe(store, key, { ttlMs = 45 * 24 * 3600 * 1000, now = Date.now() } = {}) {
  if (!key) return true;
  const existing = store.all("whatsappDedupe", (d) => d.key === key)[0];
  if (existing) {
    const exp = existing.expiresAt ? Date.parse(existing.expiresAt)
      : Date.parse(existing.claimedAt || existing.createdAt || "") + ttlMs;
    const stalePending = existing.state === "pending" && now - Date.parse(existing.claimedAt || "") > 120000;
    if (!(exp <= now) && !stalePending) return false;
    store.update("whatsappDedupe", existing.id, { state: "pending", claimedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMs).toISOString() });
    return true; // expired, or crashed-before-complete: reprocess, never lose the task
  }
  store.insert("whatsappDedupe", { key, state: "pending", claimedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMs).toISOString() });
  return true;
}
export function completeDedupe(store, key) { const d = store.all("whatsappDedupe", (x) => x.key === key)[0]; if (d) store.update("whatsappDedupe", d.id, { state: "done", completedAt: new Date().toISOString() }); }
export const trimLog = (store, coll, keep = 300) => {
  if (store.data[coll].length > keep) { store.data[coll] = store.data[coll].slice(-keep); store.save(); }
};
