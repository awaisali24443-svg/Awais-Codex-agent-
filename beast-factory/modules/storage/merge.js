// Whole-document merge: field-level record merge + dedupe (see mergeStates).
import { COLLECTIONS, COLLECTION_CAPS, normalizeState, pruneDedupe } from "./state.js";
import { trimState, needsTrim, referencedArtifactIds } from "./cleanup.js";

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
// spent is terminal success and must outrank failed: equal rank kept a
// failed-first quota row failed, inviting a retry/double-spend.
const PHASE_RANK = { released: 0, reserved: 1, dispatched: 2, failed: 3, spent: 4 };
const isPlainObject = (v) => v && typeof v === "object" && !Array.isArray(v);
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
function mergeRecord(baseRec, localRec, remoteRec, tsHint = null) {
  // No base (same-ID concurrent create, or fallback merge against an
  // empty base): field-merge against {} instead of returning local
  // wholesale and discarding every remote-only field/update.
  if (!baseRec) baseRec = {};
  const out = clone(remoteRec);
  // Parent timestamps decide scalar conflicts; nested plain-object
  // merges inherit them via tsHint (nested objects rarely carry their
  // own updatedAt).
  const localTs = String(tsHint?.local ?? localRec.updatedAt ?? "");
  const remoteTs = String(tsHint?.remote ?? remoteRec.updatedAt ?? "");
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
        const lt = String(localRec.statusAt || localTs || ""), rt = String(remoteRec.statusAt || remoteTs || "");
        out[k] = lt === rt ? ((STATUS_RANK[l] ?? 0) >= (STATUS_RANK[r] ?? 0) ? l : r) : (lt > rt ? l : r);
      }
    }
    else if (["requestCount", "attempts", "providerRetryCount", "workerRepairCount", "evaluatorIters", "polls"].includes(k)) out[k] = Math.max(l || 0, r || 0);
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
    else if (k === "orchestration" && l && r) out[k] = mergeOrchestration(l, r, localTs, remoteTs);
    else if (k === "updatedAt") out[k] = String(l) >= String(r) ? l : r;
    else if (isPlainObject(l) && isPlainObject(r))
      // Nested object (antigravity, budget, ...): field-merge instead of
      // wholesale newer-wins dropping the other side's sub-fields.
      out[k] = mergeRecord(isPlainObject(b) ? b : {}, l, r, { local: localTs, remote: remoteTs });
    else out[k] = clone(localTs >= remoteTs ? l : r);
  }
  return out;
}

// Orchestration is ONE object field: wholesale updatedAt-wins let a stale
// supervisor window regress done steps to pending after reload (live
// preliminary chai 5/5 -> steps reset). Merge instead: ONLY done is
// monotonic (orchestration state and step status never regress from
// done); every other state follows the newer side — rev first (the
// supervisor bumps it on every save), then the parent mission's
// updatedAt (approval-resume flips awaiting_approval -> running without
// a rev bump). Rank alone made awaiting_approval/blocked beat a newer
// running and a failed step beat its own retry, stalling resume/retry.
// Counters/rev take max, history/spans union, artifact bodies union by
// name+step (longer body kept).
function mergeOrchestration(l, r, localTs = "", remoteTs = "") {
  const lRev = l.rev || 0, rRev = r.rev || 0;
  const localNewer = lRev !== rRev ? lRev > rRev
    : String(localTs || "") !== String(remoteTs || "") ? String(localTs || "") > String(remoteTs || "")
    : String(l.finishedAt || "") >= String(r.finishedAt || "");
  const winner = localNewer ? l : r;
  const out = clone(winner);
  out.rev = Math.max(lRev, rRev);
  const doneSide = l.state === "done" ? l : r.state === "done" ? r : null;
  out.state = doneSide ? "done" : winner.state;
  // Winner's resume time stands: taking the latest of both let a stale
  // blocked side's far-future nextResumeAt stall a resumed run.
  out.nextResumeAt = out.state === "done" ? null : (winner.nextResumeAt || null);
  if (out.state === "done") out.finishedAt = doneSide.finishedAt || winner.finishedAt || null;
  for (const f of ["modelCalls", "repairs", "activeMs", "resumeCount", "gateRepairRounds", "providerWaits"])
    out[f] = Math.max(l[f] || 0, r[f] || 0);
  out.history = unionArrays(r.history, l.history);
  if (Array.isArray(l.spans) || Array.isArray(r.spans)) out.spans = unionArrays(r.spans, l.spans);
  if (Array.isArray(l.progressLog) || Array.isArray(r.progressLog)) out.progressLog = unionArrays(r.progressLog, l.progressLog);
  out.skillsLoaded = [...new Set([...(r.skillsLoaded || []), ...(l.skillsLoaded || [])])];
  const lSteps = new Map((l.steps || []).map((s) => [s.n, s]));
  const rSteps = new Map((r.steps || []).map((s) => [s.n, s]));
  out.steps = [...new Set([...rSteps.keys(), ...lSteps.keys()])].sort((a, b) => a - b).map((n) => {
    const ls = lSteps.get(n), rs = rSteps.get(n);
    if (!ls || !rs) return clone(ls || rs);
    let win;
    if (ls.status === "done" || rs.status === "done") {
      // Done never regresses; if both done, the newer side's record.
      win = ls.status === "done" && rs.status === "done" ? (localNewer ? ls : rs)
        : ls.status === "done" ? ls : rs;
    } else if ((ls.attempts || 0) !== (rs.attempts || 0)) {
      win = (ls.attempts || 0) > (rs.attempts || 0) ? ls : rs; // retry attempt beats its failed predecessor
    } else {
      win = localNewer ? ls : rs; // same attempt: newer rev/timestamp side (failed vs running decided by recency, not rank)
    }
    const merged = clone(win);
    merged.attempts = Math.max(ls.attempts || 0, rs.attempts || 0);
    merged.providerAttempts = Math.max(ls.providerAttempts || 0, rs.providerAttempts || 0);
    // An approval grant is not revoked by a stale unapproved copy;
    // rejection lands as failed/blocked, which wins by recency above.
    if (["pending", "running"].includes(merged.status) && (ls.approved || rs.approved))
      merged.approved = true;
    const bodies = new Map();
    for (const b of [...(rs.artifactBodies || []), ...(ls.artifactBodies || [])]) {
      const key = `${b.name}:${b.step || ""}`;
      if (!bodies.has(key) || String(b.content || "").length > String(bodies.get(key).content || "").length)
        bodies.set(key, clone(b));
    }
    if (bodies.size || ls.artifactBodies || rs.artifactBodies) merged.artifactBodies = [...bodies.values()];
    if (merged.status === "done") merged.error = null;
    return merged;
  });
  return out;
}
function dedupeCollection(coll, rows) {
  // Missing key parts => no dedupe key (null rows are kept as-is):
  // "undefined:undefined" previously collapsed every malformed
  // idempotency record into one.
  const keyOf = coll === "quotaLedger" ? (r) => r.idempotencyKey || null
    : coll === "whatsappDedupe" ? (r) => r.key || null
    : coll === "idempotencyKeys" ? (r) => (r.scope && r.key ? `${r.scope}:${r.key}` : null) : null;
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
// Tenant scope for mission dedupe — mirrors missionDedupeScope in
// modules/missions/engine.js (project > client > personal, computed
// from clientId/projectId so legacy rows scope correctly). Duplicated
// here instead of imported: missions/quota.js imports storage/backend,
// so storage -> missions would be an import cycle. Keep in sync.
function missionScope(r) {
  if (r.projectId) return `project:${r.projectId}`;
  if (r.clientId) return `client:${r.clientId}`;
  return "personal";
}
function dedupeMissions(rows) {
  const byKey = new Map();
  for (const r of rows) {
    if (!r.idempotencyKey) continue;
    // Group by scope+key, not the raw key (bugfix4-03 residual): the
    // same explicit key under a different client/project (or personal)
    // is a different tenant's mission — grouping globally superseded
    // it on merge even though createMission/confirmMissionDedupe
    // correctly kept both. NUL separator: scopes/keys are user text
    // and must not collide across the boundary.
    const groupKey = `${missionScope(r)}\0${r.idempotencyKey}`;
    if (!byKey.has(groupKey)) byKey.set(groupKey, []);
    byKey.get(groupKey).push(r);
  }
  for (const group of byKey.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || ""))
      || String(a.id).localeCompare(String(b.id)));
    const active = sorted.filter((m) => ["queued", "running", "verify"].includes(m.status));
    let survivor = null, victims = [];
    if (active.length > 1) { survivor = active[0];
      // Only near-simultaneous inserts are cross-instance duplicates.
      // A fresh resubmit hours later (older card blocked, then resumed)
      // is legitimate work — superseding it made its card vanish.
      const t0 = Date.parse(survivor.createdAt || "") || 0;
      victims = active.slice(1).filter((m) => Math.abs((Date.parse(m.createdAt || "") || 0) - t0) <= 5 * 60e3);
      if (!victims.length) survivor = null; }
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
      // A local trim must never delete a card the user is watching
      // (live 2027-01-01: chai card vanished during auto-repair):
      // active / orchestration-unfinished / recent missions survive
      // merge deletion; old terminal history still trims.
      const protectedMission = (rec) => coll === "missions" && (
        ["queued", "running", "verify", "blocked", "awaiting_approval"].includes(rec.status)
        || (rec.orchestration && rec.orchestration.state !== "done")
        || Date.now() - (Date.parse(rec.updatedAt || rec.createdAt || "") || 0) < 24 * 3600e3);
      out[coll] = out[coll].filter((rec) => localIds.has(rec.id) || !baseById.has(rec.id)
        || !same(rec, baseById.get(rec.id)) || protectedMission(rec));
    }
    out[coll] = coll === "missions" ? dedupeMissions(out[coll]) : dedupeCollection(coll, out[coll]);
    if (coll === "whatsappDedupe") out[coll] = pruneDedupe(out[coll]);
    // runLog is capped at 500 on append (Store.log) but had no merge
    // cap, so union merges resurrected trimmed history unboundedly.
    const cap = coll === "runLog" ? 500 : COLLECTION_CAPS[coll];
    if (cap && out[coll].length > cap) {
      // Cap by timestamp, not array position: merged order appends
      // local-only (possibly old) records last, so slice(-cap) kept
      // stale records and dropped newer remote history.
      const ts = (r) => String(r.at || r.createdAt || r.updatedAt || "");
      const sorted = [...out[coll]].sort((a, b) => ts(a).localeCompare(ts(b)));
      if (coll === "artifacts") {
        // Never cap away an artifact a surviving mission references
        // (artifactRefs / child missionId): the card stays visible
        // while its Preview 404s (bakery/tutor Replaced probe).
        const missionIds = new Set((out.missions || []).map((m) => m.id));
        const refIds = referencedArtifactIds(out.missions);
        const keep = new Set(sorted.slice(-cap).map((r) => r.id));
        out[coll] = sorted.filter((r) => keep.has(r.id) || missionIds.has(r.missionId) || refIds.has(r.id));
      } else out[coll] = sorted.slice(-cap);
    }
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
  // Union merges resurrect trimmed history; re-apply in-app caps so a
  // cleanup through the app stays cleaned after conflict merges.
  if (needsTrim(out)) { const t = trimState(out); if (t.trimmed) return t.data; }
  return out;
}
