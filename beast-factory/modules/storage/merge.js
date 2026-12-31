// Whole-document merge: field-level record merge + dedupe (see mergeStates).
import { COLLECTIONS, COLLECTION_CAPS, normalizeState, pruneDedupe } from "./state.js";

// fields (value undefined) — JSON.stringify(undefined) is undefined and
// JSON.parse(undefined) throws, which previously crashed the whole
// Postgres persist on such a merge.
export const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
// Key-order-insensitive equality: jsonb does not preserve key order, so a
// plain JSON.stringify compare reports false differences after a round-trip.
const canonical = (v) => Array.isArray(v) ? v.map(canonical)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k])])) : v;
export const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

// Merge local edits (vs base = state as loaded) onto the newer remote state.
// BF-03: same-record concurrent edits merge FIELD by field, not whole
// record last-writer-wins. Arrays union, status is monotonic, counters
// take max, checkpoint/lease take the newer, quota dedupes by
// idempotencyKey (BF-02), WhatsApp dedupe by key (BF-04). Two claims on
// one mission: earlier claimedAt wins, loser sees token mismatch (BF-01).
// superseded ranks above verify: it is terminal, so an equal-timestamp
// merge must not resurrect a superseded verify-state duplicate. Done
// still wins explicitly in mergeRecord before rank is consulted.
const STATUS_RANK = { queued: 0, running: 1, blocked: 2, failed: 2, verify: 3, superseded: 4, done: 5 };
const PHASE_RANK = { released: 0, reserved: 1, dispatched: 2, spent: 3, failed: 3 };
function unionArrays(a, b) {
  const seen = new Set(), out = [];
  for (const x of [...(a || []), ...(b || [])]) {
    const k = x && typeof x === "object" && x.id ? `id:${x.id}` : JSON.stringify(canonical(x));
    if (!seen.has(k)) { seen.add(k); out.push(clone(x)); }
  }
  return out;
}
function mergeSubmission(l, r) {
  if (!l || !r) return clone(l || r || null);
  const rank = { planning: 0, planned: 1 };
  const winner = (rank[l.state] ?? 0) !== (rank[r.state] ?? 0)
    ? ((rank[l.state] ?? 0) > (rank[r.state] ?? 0) ? l : r)
    : (l.attempt || 0) !== (r.attempt || 0) ? ((l.attempt || 0) > (r.attempt || 0) ? l : r)
    : String(l.at || "") >= String(r.at || "") ? l : r;
  return { ...clone(winner), attempt: Math.max(l.attempt || 0, r.attempt || 0),
    maxAttempts: winner.maxAttempts || Math.max(l.maxAttempts || 0, r.maxAttempts || 0),
    firstAt: [l.firstAt, r.firstAt, l.at, r.at].filter(Boolean).sort()[0] || winner.at };
}
function mergeRecord(baseRec, localRec, remoteRec) {
  if (!baseRec) return clone(localRec);
  const out = clone(remoteRec);
  const keys = new Set([...Object.keys(baseRec), ...Object.keys(localRec), ...Object.keys(remoteRec)]);
  // Status first: lease merge below reads out.status, which must be the
  // MERGED status, not whichever side happened to be remote.
  if (keys.has("status")) { keys.delete("status"); keys.add("status"); }
  const orderedKeys = [...keys].sort((a, b) => (a === "status" ? -1 : b === "status" ? 1 : 0));
  for (const k of orderedKeys) {
    const b = baseRec[k], l = localRec[k], r = remoteRec[k];
    const localChanged = !same(l, b), remoteChanged = !same(r, b);
    if (!localChanged) continue;              // remote stands
    if (!remoteChanged) { out[k] = clone(l); continue; }
    if (same(l, r)) { out[k] = clone(l); continue; }
    // Both changed the same field differently:
    if (Array.isArray(l) && Array.isArray(r)) out[k] = unionArrays(r, l);
    else if (k === "status") {
      // BF-03 requeue: rank alone made blocked/failed/verify permanently
      // beat a newer queued (repair/requeue could never win a merge).
      // Newer statusAt (fallback updatedAt) wins; done is terminal and
      // never regresses. Equal timestamps fall back to rank.
      if (l === "done" || r === "done") out[k] = "done";
      else {
        const lt = String(localRec.statusAt || localRec.updatedAt || ""), rt = String(remoteRec.statusAt || remoteRec.updatedAt || "");
        out[k] = lt === rt ? ((STATUS_RANK[l] ?? 0) >= (STATUS_RANK[r] ?? 0) ? l : r) : (lt > rt ? l : r);
      }
    }
    else if (["requestCount", "attempts", "providerRetryCount", "workerRepairCount", "evaluatorIters"].includes(k)) out[k] = Math.max(l || 0, r || 0);
    else if (k === "submission") out[k] = mergeSubmission(l, r);
    else if (k === "nextRetryAt") out[k] = [l, r].filter(Boolean).sort().at(-1) || null;
    else if (k === "providerFailure" || k === "lastProviderFailure") out[k] = clone(String(l?.at || "") >= String(r?.at || "") ? l : r);
    else if (k === "checkpoint") out[k] = clone(String(l?.at || "") >= String(r?.at || "") ? l : r);
    else if (k === "lease") {
      if (!l || !r) {
        // Newer status wins above: a requeue/verify/blocked/done clears
        // the lease; only a running winner keeps a surviving lease.
        out[k] = clone(out.status === "running" ? (l || r) : null);
      } else if ((l.fence || 0) !== (r.fence || 0)) {
        out[k] = clone((l.fence || 0) > (r.fence || 0) ? l : r); // newer attempt fences older
      } else if ((l.claimedAt || 0) !== (r.claimedAt || 0)) {
        out[k] = clone((l.claimedAt || 0) < (r.claimedAt || 0) ? l : r); // same attempt: first claim wins
      } else {
        // Same claim: later heartbeat wins — including a deliberate
        // pause-shortened lease (heartbeatAt=now, expiresAt=now+5s),
        // which a stale 600s heartbeat must not resurrect.
        out[k] = clone((l.heartbeatAt || 0) >= (r.heartbeatAt || 0) ? l : r);
      }
    }
    else if (k === "orchestration" && l && r) out[k] = mergeOrchestration(l, r);
    else if (k === "updatedAt") out[k] = String(l) >= String(r) ? l : r;
    else out[k] = clone(String(localRec.updatedAt || "") >= String(remoteRec.updatedAt || "") ? l : r);
  }
  return out;
}

// Orchestration is ONE object field: wholesale updatedAt-wins let a stale
// supervisor window regress done steps to pending after reload (live
// preliminary chai 5/5 -> steps reset). Merge monotonically instead:
// done steps never regress, counters/rev take max, history unions,
// artifact bodies union by name+size (longer body kept per name+step).
const STEP_RANK = { pending: 0, running: 1, failed: 2, done: 3 };
const ORCH_RANK = { running: 0, awaiting_approval: 1, blocked: 2, done: 3 };
function mergeOrchestration(l, r) {
  const newer = String(l.finishedAt || "") >= String(r.finishedAt || "") ? l : r;
  const out = clone((l.rev || 0) >= (r.rev || 0) ? l : r);
  out.rev = Math.max(l.rev || 0, r.rev || 0);
  out.state = (ORCH_RANK[l.state] ?? 0) >= (ORCH_RANK[r.state] ?? 0) ? l.state : r.state;
  out.nextResumeAt = [l.nextResumeAt, r.nextResumeAt].filter(Boolean).sort().at(-1) || out.nextResumeAt || null;
  for (const f of ["modelCalls", "repairs", "activeMs", "resumeCount", "gateRepairRounds", "providerWaits"])
    out[f] = Math.max(l[f] || 0, r[f] || 0);
  out.history = unionArrays(r.history, l.history);
  out.skillsLoaded = [...new Set([...(r.skillsLoaded || []), ...(l.skillsLoaded || [])])];
  const byN = new Map();
  for (const st of [...(r.steps || []), ...(l.steps || [])]) {
    const prev = byN.get(st.n);
    if (!prev) { byN.set(st.n, clone(st)); continue; }
    const win = (STEP_RANK[st.status] ?? 0) > (STEP_RANK[prev.status] ?? 0) ? st
      : (STEP_RANK[st.status] ?? 0) < (STEP_RANK[prev.status] ?? 0) ? prev
      : (st.attempts || 0) >= (prev.attempts || 0) ? st : prev;
    const merged = clone(win);
    merged.attempts = Math.max(st.attempts || 0, prev.attempts || 0);
    merged.providerAttempts = Math.max(st.providerAttempts || 0, prev.providerAttempts || 0);
    const bodies = new Map();
    for (const b of [...(prev.artifactBodies || []), ...(st.artifactBodies || [])]) {
      const key = `${b.name}:${b.step || ""}`;
      if (!bodies.has(key) || String(b.content || "").length > String(bodies.get(key).content || "").length)
        bodies.set(key, clone(b));
    }
    merged.artifactBodies = [...bodies.values()];
    if (merged.status === "done") merged.error = null;
    byN.set(st.n, merged);
  }
  out.steps = [...byN.values()].sort((a, b) => a.n - b.n);
  if (out.state === "done") out.finishedAt = newer.finishedAt || out.finishedAt;
  return out;
}
function dedupeCollection(coll, rows) {
  const keyOf = coll === "quotaLedger" ? (r) => r.idempotencyKey
    : coll === "whatsappDedupe" ? (r) => r.key
    : coll === "idempotencyKeys" ? (r) => `${r.scope}:${r.key}` : null;
  if (!keyOf) return rows;
  const byKey = new Map(), out = [];
  for (const r of rows) {
    const k = keyOf(r);
    if (!k) { out.push(r); continue; }
    const prev = byKey.get(k);
    if (!prev) { byKey.set(k, r); out.push(r); }
    else if (coll === "whatsappDedupe") {
      const pt = String(prev.claimedAt || prev.createdAt || "9999"), rt = String(r.claimedAt || r.createdAt || "9999");
      if (rt < pt) Object.assign(prev, clone(r), { id: prev.id });
    }
    else if (coll === "idempotencyKeys") {
      const rank = { failed: 0, pending: 1, done: 2 };
      if ((rank[r.status] ?? 0) > (rank[prev.status] ?? 0)) Object.assign(prev, clone(r), { id: prev.id });
    }
    else if ((PHASE_RANK[r.status] ?? 0) > (PHASE_RANK[prev.status] ?? 0)) Object.assign(prev, clone(r), { id: prev.id });
  }
  return out;
}
// Mission idempotency dedupe (audit P1): two instances can each insert
// a mission for the same idempotencyKey before either write lands;
// union-by-id merge kept both and both could run/spend. Deterministic
// survivor = earliest createdAt (then id); losing duplicates are
// superseded (recorded, lease cleared, never claimable), not deleted,
// so history/quota references survive. Scope is deliberately narrow:
// duplicate ACTIVE missions always dedupe; explicit/project keys
// (idempotencyExplicit, dedupe-forever in createMission) dedupe across
// non-terminal states too. A derived personal key with one done/blocked
// + one fresh queued mission is a legitimate resubmit and is kept.
function dedupeMissions(rows) {
  const byKey = new Map();
  for (const r of rows) {
    if (!r.idempotencyKey) continue;
    if (!byKey.has(r.idempotencyKey)) byKey.set(r.idempotencyKey, []);
    byKey.get(r.idempotencyKey).push(r);
  }
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || ""))
      || String(a.id).localeCompare(String(b.id)));
    const active = sorted.filter((m) => ["queued", "running", "verify"].includes(m.status));
    let survivor = null, victims = [];
    if (active.length > 1) { survivor = active[0]; victims = active.slice(1); }
    else if (sorted.some((m) => m.idempotencyExplicit)) {
      survivor = sorted.find((m) => m.status !== "superseded") || sorted[0];
      victims = sorted.filter((m) => m.id !== survivor.id
        && ["queued", "running", "verify", "blocked", "failed"].includes(m.status));
    }
    for (const v of victims) {
      v.status = "superseded"; v.lease = null;
      v.supersededBy = survivor.id;
      v.supersededReason = "duplicate idempotencyKey: earliest mission survives (cross-instance dedupe)";
      // statusAt intentionally unchanged: superseded outranks queued/
      // running/verify on an equal-timestamp merge, and dedupe re-runs
      // on every merge, so a stale remote copy cannot resurrect it.
    }
  }
  return rows;
}
export function mergeStates(base, local, remote) {
  const out = normalizeState(clone(remote));
  for (const coll of COLLECTIONS) {
    const baseById = new Map((base[coll] || []).map((r) => [r.id, r]));
    const outById = new Map(out[coll].map((r) => [r.id, r]));
    for (const rec of local[coll] || []) {
      const remoteRec = outById.get(rec.id);
      if (!remoteRec) { const c = clone(rec); out[coll].push(c); outById.set(rec.id, c); }
      else if (!same(rec, baseById.get(rec.id))) Object.assign(remoteRec, mergeRecord(baseById.get(rec.id), rec, remoteRec));
    }
    // Append-only history must never lose records in a merge: local cap
    // trimming (runLog 500, missionEvents/artifacts caps) previously
    // propagated as a deletion of the older remote history.
    const HISTORY = ["runLog", "missionEvents", "checkpoints", "artifacts", "deployments"];
    if (!HISTORY.includes(coll)) {
      const localIds = new Set((local[coll] || []).map((r) => r.id));
      out[coll] = out[coll].filter((rec) => localIds.has(rec.id) || !baseById.has(rec.id) || !same(rec, baseById.get(rec.id)));
    }
    out[coll] = coll === "missions" ? dedupeMissions(out[coll]) : dedupeCollection(coll, out[coll]);
    if (coll === "whatsappDedupe") out[coll] = pruneDedupe(out[coll]);
    const cap = COLLECTION_CAPS[coll];
    if (cap && out[coll].length > cap) out[coll] = out[coll].slice(-cap);
  }
  // Settings merge per SUB-key for object-valued settings (agentKeys,
  // factoryModels, factoryVoice, circuitBreakers, voice, whatsappAgentState):
  // two instances saving different agents' keys concurrently must both
  // survive — whole-object last-writer-wins silently dropped one key.
  // A locally deleted sub-key (agent key cleared) deletes; untouched
  // sub-keys keep the remote value.
  const isPlain = (v) => v && typeof v === "object" && !Array.isArray(v);
  for (const k of new Set([...Object.keys(local.settings || {}), ...Object.keys(base.settings || {})])) {
    const l = local.settings?.[k], b = base.settings?.[k];
    if (same(l, b)) continue;
    if (isPlain(l) && (isPlain(b) || b == null) && isPlain(out.settings[k])) {
      const merged = { ...out.settings[k] };
      for (const sub of new Set([...Object.keys(l), ...Object.keys(b || {})])) {
        if (same(l[sub], b?.[sub])) continue; // untouched locally: remote stands
        if (l[sub] === undefined) delete merged[sub]; else merged[sub] = clone(l[sub]);
      }
      out.settings[k] = merged;
    } else out.settings[k] = clone(l);
  }
  return out;
}
