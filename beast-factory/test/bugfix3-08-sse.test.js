// Bugfix3-08: SSE heartbeat / backpressure / replay gaps / cleanup (M21).
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createSse } from "../src/server/sse.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeRes(opts = {}) {
  const res = new EventEmitter();
  res.frames = [];
  res.writableEnded = false;
  res.destroyed = false;
  res.writableLength = opts.writableLength ?? 0;
  res.write = (frame) => {
    if (opts.throwOnWrite) throw new Error("socket gone");
    res.frames.push(frame);
    if (opts.growBuffer) res.writableLength += frame.length;
    return opts.writeReturns ?? true;
  };
  res.end = () => { res.writableEnded = true; res.emit("close"); };
  res.destroy = () => { res.destroyed = true; res.emit("close"); };
  return res;
}
const fakeReq = () => new EventEmitter();

test("broadcast: monotonic ids, stats, undefined data becomes null", () => {
  const sse = createSse();
  const a = fakeRes(); sse.addClient(fakeReq(), a);
  const s1 = sse.broadcast("mission", { id: "m1" });
  const s2 = sse.broadcast("run", undefined);
  assert.equal(s1.ok, true); assert.equal(s1.delivered, 1); assert.equal(s1.seq, 1);
  assert.equal(s2.seq, 2);
  assert.match(a.frames[0], /^id: 1\nevent: mission\ndata: \{"id":"m1"\}\n\n$/);
  assert.match(a.frames[1], /data: null/);
  sse.close();
});

test("broadcast: unserializable payload fails whole broadcast, drops NO clients, writes no partial frame", () => {
  const sse = createSse();
  const a = fakeRes(), b = fakeRes();
  sse.addClient(fakeReq(), a); sse.addClient(fakeReq(), b);
  const circular = {}; circular.self = circular;
  const bad = sse.broadcast("mission", circular);
  assert.equal(bad.ok, false);
  assert.equal(bad.delivered, 0);
  assert.equal(sse.clientCount, 2, "clients must survive a bad payload");
  assert.equal(a.frames.length + b.frames.length, 0);
  const bad2 = sse.broadcast("mission", { n: 10n });
  assert.equal(bad2.ok, false); assert.equal(sse.clientCount, 2);
  // Next good broadcast still reaches both, seq not consumed by failures.
  const good = sse.broadcast("mission", { id: "m2" });
  assert.equal(good.delivered, 2); assert.equal(good.seq, 1);
  sse.close();
});

test("broadcast: event-type injection refused", () => {
  const sse = createSse();
  const a = fakeRes(); sse.addClient(fakeReq(), a);
  for (const type of ["x\ndata: forged", "x\r\nevent: y", "", "has space", null]) {
    const s = sse.broadcast(type, {});
    assert.equal(s.ok, false, JSON.stringify(type));
  }
  assert.equal(a.frames.length, 0);
  assert.equal(sse.clientCount, 1);
  sse.close();
});

test("heartbeat: comment frames on interval; stops and prunes after disconnect", async () => {
  const sse = createSse({ heartbeatMs: 15 });
  const req = fakeReq(), a = fakeRes();
  sse.addClient(req, a);
  await sleep(60);
  assert.ok(a.frames.some((f) => f === ": heartbeat\n\n"), a.frames.join("|"));
  req.emit("close"); // disconnect cleanup
  assert.equal(sse.clientCount, 0);
  const n = a.frames.length;
  await sleep(50);
  assert.equal(a.frames.length, n, "no writes after disconnect");
  sse.close();
});

test("cleanup: res close/error and req error each remove client + listeners once", () => {
  const sse = createSse();
  const r1 = fakeReq(), a = fakeRes(); sse.addClient(r1, a);
  const r2 = fakeReq(), b = fakeRes(); sse.addClient(r2, b);
  const c = fakeRes(); sse.sseClients.add(c); // legacy direct add
  a.emit("error", new Error("boom")); // must not throw (listener attached)
  assert.equal(sse.clientCount, 2);
  assert.equal(r1.listenerCount("close"), 0, "listeners detached");
  r2.emit("error", new Error("req boom"));
  assert.equal(sse.clientCount, 1);
  // Legacy client gets hooks + pruned on next broadcast once dead.
  sse.broadcast("run", { ok: true });
  assert.ok(c.listenerCount("error") >= 1);
  c.destroyed = true;
  const s = sse.broadcast("run", { ok: true });
  assert.equal(sse.clientCount, 0);
  assert.equal(s.delivered, 0);
  sse.close();
});

test("backpressure: write()=false reported as backpressured, not delivered", () => {
  const sse = createSse();
  const a = fakeRes({ writeReturns: false });
  sse.addClient(fakeReq(), a);
  const s = sse.broadcast("mission", { id: "m" });
  assert.equal(s.delivered, 0);
  assert.equal(s.backpressured, 1);
  assert.equal(sse.clientCount, 1, "small buffer: kept, just flagged");
  sse.close();
});

test("backpressure: client over buffer cap is dropped + terminated, others unaffected", () => {
  const sse = createSse({ maxBufferedBytes: 1024 });
  const slow = fakeRes({ writableLength: 5000 });
  const fast = fakeRes();
  sse.addClient(fakeReq(), slow); sse.addClient(fakeReq(), fast);
  const s = sse.broadcast("mission", { id: "m" });
  assert.equal(s.droppedSlow, 1);
  assert.equal(s.delivered, 1);
  assert.equal(slow.destroyed, true);
  assert.equal(slow.frames.length, 0);
  assert.equal(sse.clientCount, 1);
  sse.close();
});

test("write throw drops only that client, broadcast never throws", () => {
  const sse = createSse();
  const bad = fakeRes({ throwOnWrite: true }), good = fakeRes();
  sse.addClient(fakeReq(), bad); sse.addClient(fakeReq(), good);
  const s = sse.broadcast("run", { ok: true });
  assert.equal(s.failed, 1); assert.equal(s.delivered, 1);
  assert.equal(sse.clientCount, 1);
  sse.close();
});

test("client cap: addClient refuses past cap; legacy excess trimmed on broadcast", () => {
  const sse = createSse({ maxClients: 2 });
  assert.equal(sse.addClient(fakeReq(), fakeRes()), true);
  assert.equal(sse.addClient(fakeReq(), fakeRes()), true);
  assert.equal(sse.addClient(fakeReq(), fakeRes()), false);
  const extra = fakeRes();
  sse.sseClients.add(extra); // bypass attempt
  sse.broadcast("run", { ok: true });
  assert.equal(sse.clientCount, 2);
  assert.equal(extra.destroyed, true);
  sse.close();
});

test("replaySince: exact replay, gap when cursor rotated out, future cursor flagged", () => {
  const sse = createSse({ historySize: 3 });
  for (let i = 1; i <= 5; i++) sse.broadcast("log", { i });
  const ok = sse.replaySince(3);
  assert.equal(ok.complete, true); assert.equal(ok.gap, false);
  assert.equal(ok.frames.length, 2);
  assert.match(ok.frames[0], /^id: 4\n/);
  const gap = sse.replaySince(1); // seq 2 rotated out of ring of 3
  assert.equal(gap.gap, true); assert.equal(gap.truncated, true);
  assert.equal(gap.complete, false);
  assert.equal(gap.frames.length, 3);
  const future = sse.replaySince(99);
  assert.equal(future.complete, false); assert.equal(future.gap, true);
  const current = sse.replaySince(5);
  assert.deepEqual([current.complete, current.frames.length], [true, 0]);
  sse.close();
});

test("sendReplay: gap emits explicit gap frame first and ok=false (not success)", () => {
  const sse = createSse({ historySize: 2 });
  for (let i = 1; i <= 4; i++) sse.broadcast("log", { i });
  const a = fakeRes();
  const r = sse.sendReplay(a, 0);
  assert.equal(r.ok, false);
  assert.match(a.frames[0], /^event: gap\n/);
  assert.match(a.frames[0], /"complete":false/);
  assert.equal(a.frames.length, 3); // gap + 2 retained
  const b = fakeRes();
  const r2 = sse.sendReplay(b, 3);
  assert.equal(r2.ok, true);
  assert.equal(b.frames.length, 1);
  assert.match(b.frames[0], /^id: 4\n/);
  sse.close();
});

test("planReplay: offset in range, offset past end = gap/reset (rotation), never empty success", () => {
  const sse = createSse();
  const entries = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const mid = sse.planReplay(entries, { offset: 1 });
  assert.deepEqual(mid.entries.map((e) => e.id), ["b", "c"]);
  assert.equal(mid.nextOffset, 3); assert.equal(mid.nextCursor, "c");
  assert.equal(mid.complete, true); assert.equal(mid.cursorVerified, false);
  const rotated = sse.planReplay(entries, { offset: 500 }); // log trimmed under client
  assert.equal(rotated.gap, true); assert.equal(rotated.reset, true);
  assert.equal(rotated.complete, false);
  assert.deepEqual(rotated.entries.map((e) => e.id), ["a", "b", "c"]);
  assert.equal(rotated.nextOffset, 3);
  const bad = sse.planReplay(entries, { offset: -4 });
  assert.equal(bad.gap, true); assert.equal(bad.complete, false);
  sse.close();
});

test("planReplay: afterId cursor is rotation-proof; missing cursor = gap+truncated", () => {
  const sse = createSse();
  const entries = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const after = sse.planReplay(entries, { afterId: "a" });
  assert.deepEqual(after.entries.map((e) => e.id), ["b", "c"]);
  assert.equal(after.cursorVerified, true); assert.equal(after.complete, true);
  const missing = sse.planReplay(entries, { afterId: "rotated-out" });
  assert.equal(missing.gap, true); assert.equal(missing.truncated, true);
  assert.equal(missing.complete, false);
  assert.equal(missing.entries.length, 3, "resync from all available");
  sse.close();
});

test("planReplay: limit truncation is explicit with correct nextOffset", () => {
  const sse = createSse();
  const entries = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  const page = sse.planReplay(entries, { offset: 0, limit: 2 });
  assert.equal(page.truncated, true); assert.equal(page.complete, false);
  assert.equal(page.nextOffset, 2); assert.equal(page.nextCursor, "b");
  const rest = sse.planReplay(entries, { afterId: page.nextCursor });
  assert.deepEqual(rest.entries.map((e) => e.id), ["c", "d"]);
  assert.equal(rest.complete, true);
  sse.close();
});

test("close(): ends all clients, refuses new ones, idempotent", () => {
  const sse = createSse({ heartbeatMs: 10 });
  const a = fakeRes(), b = fakeRes();
  sse.addClient(fakeReq(), a); sse.addClient(fakeReq(), b);
  assert.deepEqual(sse.close(), { ended: 2 });
  assert.equal(a.destroyed, true); assert.equal(b.destroyed, true);
  assert.equal(sse.clientCount, 0);
  assert.equal(sse.addClient(fakeReq(), fakeRes()), false);
  assert.deepEqual(sse.close(), { ended: 0 });
});

test("heartbeat drops slow/dead legacy clients even with no broadcasts", () => {
  const sse = createSse({ maxBufferedBytes: 1024 });
  const slow = fakeRes({ writableLength: 9999 });
  const dead = fakeRes(); dead.writableEnded = true;
  const good = fakeRes();
  sse.sseClients.add(slow); sse.sseClients.add(dead); sse.sseClients.add(good);
  const r = sse.heartbeat();
  assert.equal(r.sent, 1); assert.equal(r.dropped, 1);
  assert.equal(sse.clientCount, 1);
  assert.equal(good.frames[0], ": heartbeat\n\n");
  sse.close();
});
