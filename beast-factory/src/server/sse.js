// SSE client registry + broadcast (split from src/server.js).
//
// Bugfix3-08 (M21 + focus items):
// - Heartbeat comment frames so idle connections are not silently killed
//   by proxies, and dead clients are pruned even when nothing broadcasts.
// - Backpressure: a client whose socket buffer grows past the cap is
//   dropped (it can reconnect + replay) instead of buffering unboundedly.
//   write() === false is reported as backpressured, never as clean success.
// - Replay gaps are explicit, never reported as success: every broadcast
//   carries a monotonic `id:` and is kept in a bounded ring buffer;
//   replaySince()/planReplay() flag `gap`/`truncated` when the requested
//   cursor has rotated out (runLog is trimmed to 500 in modules/storage,
//   so a bare array offset silently skips/replays the wrong entries).
// - Cleanup on disconnect: close/error on req or res removes the client
//   and its listeners exactly once; an 'error' listener is always attached
//   so a dying socket cannot crash the process as an unhandled 'error'.
// - A payload that cannot be serialized (circular/BigInt) fails the
//   broadcast as a whole and drops NO clients (previously JSON.stringify
//   ran inside the per-client try, so one bad payload deleted every
//   connected client). Event types are validated so a newline in `type`
//   cannot inject extra SSE frames.
// - Client cap: addClient() refuses past maxClients (caller answers 503);
//   clients added directly to the exposed Set (legacy routes-state) are
//   still heartbeat-pruned, backpressure-dropped and cap-trimmed.
//
// Backward compatible: createSse() still returns { sseClients, broadcast }
// and broadcast(type, data) still never throws into the mutation that
// triggered it. It now also returns delivery stats.

const TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function clampInt(v, fallback, min, max) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function createSse(opts = {}) {
  const heartbeatMs = clampInt(opts.heartbeatMs, 25_000, 10, 3_600_000);
  const maxClients = clampInt(opts.maxClients, 100, 1, 100_000);
  const maxBufferedBytes = clampInt(opts.maxBufferedBytes, 1_048_576, 1024, 1 << 30);
  const historySize = clampInt(opts.historySize, 500, 0, 100_000);

  const sseClients = new Set();
  const cleanups = new WeakMap(); // res -> detach()
  const history = []; // { seq, frame } bounded ring of recent broadcasts
  let seq = 0;
  let timer = null;
  let closed = false;

  function detach(res) {
    const fn = cleanups.get(res);
    if (fn) { cleanups.delete(res); try { fn(); } catch {} }
  }

  // Remove a client exactly once. `terminate` ends/destroys the socket
  // (slow-client drop, cap trim, shutdown); a plain disconnect does not
  // need it — the socket is already gone.
  function dropClient(res, { terminate = false } = {}) {
    const wasPresent = sseClients.delete(res);
    detach(res);
    if (terminate) {
      try { if (typeof res.destroy === "function") res.destroy(); else res.end?.(); }
      catch { try { res.end?.(); } catch {} }
    }
    if (sseClients.size === 0) stopHeartbeat();
    return wasPresent;
  }

  // Attach disconnect cleanup to a client however it joined (addClient or
  // a direct sseClients.add by legacy callers). Idempotent per res.
  function ensureHooks(res, req) {
    if (!res || (typeof res !== "object" && typeof res !== "function")) return;
    if (cleanups.has(res)) return;
    const onGone = () => dropClient(res);
    const targets = [];
    for (const t of [res, req]) {
      if (t && typeof t.once === "function") {
        t.once("close", onGone);
        t.once("error", onGone); // also swallows socket 'error' (no crash)
        targets.push(t);
      }
    }
    cleanups.set(res, () => {
      for (const t of targets) {
        try { t.removeListener?.("close", onGone); } catch {}
        try { t.removeListener?.("error", onGone); } catch {}
      }
    });
  }

  function pruneDead() {
    let pruned = 0;
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) { dropClient(res); pruned++; }
      else ensureHooks(res);
    }
    return pruned;
  }

  // Legacy direct adds bypass addClient's cap check; trim the newest
  // excess so the registry stays bounded no matter how clients joined.
  function enforceCap() {
    let trimmed = 0;
    if (sseClients.size > maxClients) {
      const excess = [...sseClients].slice(maxClients);
      for (const res of excess) { dropClient(res, { terminate: true }); trimmed++; }
    }
    return trimmed;
  }

  // Write one frame; classify the outcome honestly:
  // "delivered" | "backpressured" (buffered, socket full) |
  // "dropped-slow" (buffer over cap, client terminated) | "failed".
  function writeFrame(res, frame) {
    if (res.writableEnded || res.destroyed) { dropClient(res); return "failed"; }
    if (Number(res.writableLength) > maxBufferedBytes) {
      dropClient(res, { terminate: true });
      return "dropped-slow";
    }
    let accepted;
    try { accepted = res.write(frame); }
    catch { dropClient(res, { terminate: true }); return "failed"; }
    if (Number(res.writableLength) > maxBufferedBytes) {
      dropClient(res, { terminate: true });
      return "dropped-slow";
    }
    return accepted === false ? "backpressured" : "delivered";
  }

  function heartbeat() {
    pruneDead();
    enforceCap();
    let sent = 0, dropped = 0;
    for (const res of [...sseClients]) {
      const r = writeFrame(res, ": heartbeat\n\n");
      if (r === "delivered" || r === "backpressured") sent++;
      else dropped++;
    }
    if (sseClients.size === 0) stopHeartbeat();
    return { sent, dropped, clients: sseClients.size };
  }

  function startHeartbeat() {
    if (timer || closed) return;
    timer = setInterval(() => { try { heartbeat(); } catch {} }, heartbeatMs);
    timer.unref?.(); // never keep a serverless function / test process alive
  }
  function stopHeartbeat() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  // Preferred registration path. Returns true when accepted, false when
  // the registry is full or shut down (caller should answer 503, not hang
  // an unregistered socket open).
  function addClient(req, res) {
    if (res === undefined) { res = req; req = null; }
    if (closed || !res) return false;
    pruneDead();
    if (!sseClients.has(res) && sseClients.size >= maxClients) return false;
    sseClients.add(res);
    ensureHooks(res, req);
    startHeartbeat();
    return true;
  }

  function broadcast(type, data) {
    const stats = { ok: true, seq: null, delivered: 0, backpressured: 0,
      droppedSlow: 0, failed: 0, clients: sseClients.size };
    if (!TYPE_RE.test(String(type ?? ""))) {
      return { ...stats, ok: false, error: "invalid event type" };
    }
    let payload;
    try { payload = JSON.stringify(data === undefined ? null : data); }
    catch (e) {
      // Serialize ONCE, before touching any client: a bad payload is a
      // failed broadcast, not a reason to disconnect everyone, and no
      // partial/truncated frame is ever written or counted as delivered.
      return { ...stats, ok: false, error: `unserializable payload: ${e.message}` };
    }
    if (payload === undefined) payload = "null"; // functions/symbols
    seq += 1;
    stats.seq = seq;
    const frame = `id: ${seq}\nevent: ${type}\ndata: ${payload}\n\n`;
    if (historySize > 0) {
      history.push({ seq, frame });
      if (history.length > historySize) history.splice(0, history.length - historySize);
    }
    pruneDead();
    enforceCap();
    for (const res of [...sseClients]) {
      const r = writeFrame(res, frame);
      if (r === "delivered") stats.delivered++;
      else if (r === "backpressured") stats.backpressured++;
      else if (r === "dropped-slow") stats.droppedSlow++;
      else stats.failed++;
    }
    stats.clients = sseClients.size;
    if (sseClients.size > 0) startHeartbeat();
    return stats;
  }

  // Replay planning for the runLog (routes-state /api/events). Pure: the
  // caller writes `entries` and must surface gap/truncated to the client
  // (e.g. an `event: gap` / done{complete:false}) instead of a clean done.
  // - afterId (entry id the client last saw) is rotation-proof: found ->
  //   everything after it; not found -> entries it missed may have been
  //   trimmed, so gap+truncated and all available entries for resync.
  // - offset alone cannot detect rotation (cursorVerified:false); an
  //   offset past the end means the log rotated/reset under the client:
  //   gap+reset with all available entries, never an empty "success".
  // - limit cutting the tail is truncated/complete:false with nextOffset
  //   pointing at the first unsent entry.
  function planReplay(entries, { offset = 0, afterId = null, limit = Infinity } = {}) {
    const all = Array.isArray(entries) ? entries : [];
    const lim = limit === Infinity ? Infinity : clampInt(limit, 0, 0, 1_000_000);
    let start = 0, gap = false, truncated = false, reset = false, cursorVerified = false;
    if (afterId != null && afterId !== "") {
      const idx = all.findIndex((e) => e && e.id === afterId);
      if (idx >= 0) { start = idx + 1; cursorVerified = true; }
      else { gap = true; truncated = true; start = 0; }
    } else {
      const off = Math.floor(Number(offset));
      if (!Number.isFinite(off) || off < 0) { gap = true; reset = true; start = 0; }
      else if (off > all.length) { gap = true; truncated = true; reset = true; start = 0; }
      else start = off;
    }
    const slice = lim === Infinity ? all.slice(start) : all.slice(start, start + lim);
    if (start + slice.length < all.length) truncated = true;
    const complete = !gap && !truncated;
    return {
      entries: slice,
      startOffset: start,
      nextOffset: start + slice.length,
      nextCursor: slice.length ? (slice[slice.length - 1]?.id ?? null)
        : (start > 0 ? (all[start - 1]?.id ?? null) : null),
      total: all.length,
      gap, truncated, reset, cursorVerified, complete,
    };
  }

  // Replay buffered broadcasts after a reconnect (Last-Event-ID = seq).
  // A cursor older than the ring buffer is a gap: the client missed
  // events that no longer exist here and must refetch state — sendReplay
  // emits an explicit `event: gap` frame first rather than pretending
  // the replay was complete.
  function replaySince(lastSeq) {
    const last = Math.floor(Number(lastSeq));
    if (!Number.isFinite(last) || last < 0)
      return { frames: [], gap: true, truncated: true, complete: false, nextSeq: seq };
    if (last >= seq)
      return { frames: [], gap: last > seq, truncated: last > seq,
        complete: last === seq, nextSeq: seq };
    const oldest = history.length ? history[0].seq : seq + 1;
    const gap = last < oldest - 1;
    return {
      frames: history.filter((h) => h.seq > last).map((h) => h.frame),
      gap, truncated: gap, complete: !gap, nextSeq: seq,
    };
  }

  function sendReplay(res, lastSeq) {
    const plan = replaySince(lastSeq);
    let sent = 0, failed = 0;
    if (plan.gap) {
      const r = writeFrame(res, `event: gap\ndata: ${JSON.stringify({
        reason: "replay-gap", requestedSeq: Number(lastSeq) || 0,
        nextSeq: plan.nextSeq, complete: false })}\n\n`);
      if (r === "delivered" || r === "backpressured") sent++; else failed++;
    }
    for (const frame of plan.frames) {
      const r = writeFrame(res, frame);
      if (r === "delivered" || r === "backpressured") sent++;
      else { failed++; break; } // stop: later frames would arrive out of order past a hole
    }
    return { ...plan, sent, failed, ok: failed === 0 && plan.complete };
  }

  // Shutdown: stop the heartbeat and end every client so server.close()
  // is not held open by idle SSE sockets.
  function close() {
    closed = true;
    stopHeartbeat();
    let ended = 0;
    for (const res of [...sseClients]) { dropClient(res, { terminate: true }); ended++; }
    history.length = 0;
    return { ended };
  }

  return { sseClients, broadcast, addClient, dropClient, heartbeat,
    planReplay, replaySince, sendReplay, close,
    get seq() { return seq; }, get clientCount() { return sseClients.size; } };
}
