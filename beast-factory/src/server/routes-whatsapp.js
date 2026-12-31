// WhatsApp webhook (split from src/server.js).
import { createHash } from "node:crypto";
import { WHATSAPP_WEBHOOK_PATH, parseWebhook, processInbound, retryFailedNotifications, verifySignature } from "../../modules/whatsapp/backend.js";
import { runNext } from "../../modules/workers/backend.js";
import { isProductionEnv, unsignedWebhookAllowed } from "../config.js";

// Durable inbox (bugfix3 H5): the ack-fast 202 must never be the only
// record of a claimed command. Before processing (and therefore before
// any ack) the parsed messages are persisted as a pending inbox record
// in the existing idempotencyKeys collection (scope whatsapp-inbox;
// merge ranks done > pending, so a stale pending copy cannot resurrect
// a completed job) and flushed. The record is marked done only after
// processInbound completes. If the serverless function freezes/kills
// after the 202, the pending record survives: a later verified webhook
// (next command, Meta retry, or a delivery-status POST) re-drives stale
// pending records, and processInbound's wamid dedupe (stale-pending
// reclaim after 120s) makes the replay at-least-once, never twice for
// a completed message. A supervisor/cron drive would be even better
// but lives outside this route; pending records are never silently
// dropped either way.
const INBOX_SCOPE = "whatsapp-inbox";
const INBOX_STALE_MS = 180_000; // > 60s serverless maxDuration + dedupe stale window
const INBOX_MAX_PER_DRIVE = 3;
const INBOX_TEXT_CAP = 8192; // recovery copy only; the live path uses the full payload
// In-process guard: keys this instance is already processing/recovering
// must not be re-driven by a concurrent webhook in the same process.
const activeInbox = new WeakMap(); // store -> Set<key>
const activeSet = (store) => {
  let s = activeInbox.get(store);
  if (!s) { s = new Set(); activeInbox.set(store, s); }
  return s;
};
const inboxRecords = (store) =>
  (store.data.idempotencyKeys || []).filter((r) => r.scope === INBOX_SCOPE);
const payloadFromInbox = (messages) => ({
  entry: [{ changes: [{ value: { messages: (messages || []).map((m) => ({
    from: m.from, id: m.id || undefined, type: "text",
    text: { body: m.text }, timestamp: m.timestamp || undefined,
  })) } }] }],
});

export async function handleWhatsappWebhook(ctx, req, res, url, path) {
  const { store, env, fetchImpl, isProd, engine, secHeaders, reqCtx, json, body, rawBody, storageUnavailableBody, refreshStore } = ctx;
  // Defense in depth: never trust a single isProd wire for the unsigned
  // bypass — recompute with the canonical fail-closed helper (hosted
  // signals / NODE_ENV typo refuse it regardless of ctx wiring).
  const prod = Boolean(isProd) || isProductionEnv(env);
  // WhatsApp webhook: GET = hub challenge against
  // WHATSAPP_VERIFY_TOKEN; POST = HMAC signature (when
  // WHATSAPP_APP_SECRET set) + sender allowlist inside
  // processInbound. Signature check stays — it is not access-key auth.
  if (path === WHATSAPP_WEBHOOK_PATH && req.method === "GET") {
    const mode = url.searchParams.get("hub.mode"), token = url.searchParams.get("hub.verify_token"), challenge = url.searchParams.get("hub.challenge");
    const verifyToken = String(env.WHATSAPP_VERIFY_TOKEN || "").trim();
    if (!verifyToken) return json(res, 503, { error: "WhatsApp webhook not configured: WHATSAPP_VERIFY_TOKEN is not set on the server" });
    if (mode !== "subscribe" || token !== verifyToken || !challenge) return json(res, 403, { error: "webhook verification failed" });
    res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store", ...secHeaders(req) });
    return res.end(challenge);
  }
  if (path === WHATSAPP_WEBHOOK_PATH && req.method === "POST") {
    if (reqCtx.getStore()) reqCtx.getStore().ackFast = true; // json() must not await pending work
    const raw = await rawBody(req);
    // Fail closed (Helium defect + bugfix3 H4): without
    // WHATSAPP_APP_SECRET anyone could spoof webhook POSTs. Explicit
    // dev flag is the only bypass, and it is refused in production.
    // A whitespace-only secret is not a secret.
    const appSecret = String(env.WHATSAPP_APP_SECRET || "").trim();
    // Same rule as the auth gate: flag honoured only for a local dev
    // request outside hard production (unknown-env public = refused).
    const unsignedAllowed = !prod && unsignedWebhookAllowed(env, req);
    if (!appSecret && !unsignedAllowed)
      return json(res, 503, { error: `WhatsApp Cloud webhook not configured: WHATSAPP_APP_SECRET is not set on the server (unsigned webhooks are rejected${String(env.WHATSAPP_ALLOW_UNSIGNED_WEBHOOK ?? "").trim() === "1" ? "; WHATSAPP_ALLOW_UNSIGNED_WEBHOOK is refused in production" : ""}; Personal Agent poll is unaffected)` });
    const sig = verifySignature(raw, req.headers["x-hub-signature-256"], appSecret || undefined);
    // Fail closed: when a secret is set, ONLY an explicit true passes.
    // null/undefined (missing/malformed header, contract drift in
    // verifySignature) is a rejection, never a pass. The dev unsigned
    // path is the sole exception, and there sig must be exactly the
    // honest null verifySignature returns for "no secret configured".
    if (appSecret ? sig !== true : sig !== null)
      return json(res, 401, { error: "invalid webhook signature" });
    let payload; try { payload = JSON.parse(raw.toString("utf8") || "{}"); } catch { return json(res, 400, { error: "webhook body must be JSON" }); }
    try { await refreshStore(); }
    catch (e) { return json(res, 503, storageUnavailableBody(e)); }
    await retryFailedNotifications(store, { env, fetchImpl }).catch(() => []);

    const runInbound = (p, signatureVerified) => processInbound(engine, p, { env, fetchImpl, signatureVerified,
      runNextImpl: (eng, opts) => runNext(eng, { ...opts, fetchImpl }) });
    const finishInbox = async (record) => {
      if (record) store.update("idempotencyKeys", record.id,
        { status: "done", completedAt: new Date().toISOString(), inboxMessages: [] });
      await store.flush().catch(() => {});
    };

    // Re-drive stale pending inbox records (a previous ack-fast request
    // froze before finishing). Runs in parallel with the current
    // payload; failures leave the record pending for the next drive.
    const recoverStaleInbox = async (excludeKey) => {
      const now = Date.now();
      const stale = inboxRecords(store)
        .filter((r) => r.status === "pending" && r.key !== excludeKey
          && Array.isArray(r.inboxMessages) && r.inboxMessages.length
          && now - Date.parse(r.claimedAt || r.createdAt || "") >= INBOX_STALE_MS
          && !activeSet(store).has(r.key))
        .sort((a, b) => String(a.claimedAt || a.createdAt).localeCompare(String(b.claimedAt || b.createdAt)))
        .slice(0, INBOX_MAX_PER_DRIVE);
      for (const record of stale) {
        if (activeSet(store).has(record.key)) continue;
        activeSet(store).add(record.key);
        try {
          // Claim before replaying so a concurrent drive backs off;
          // flush the claim so it is durable across instances.
          store.update("idempotencyKeys", record.id,
            { claimedAt: new Date().toISOString(), attempts: (record.attempts || 1) + 1 });
          await store.flush();
          const r = await runInbound(payloadFromInbox(record.inboxMessages),
            record.signatureVerified === true ? true : null);
          await finishInbox(record);
          store.log?.("whatsapp.inboxRecovered", { key: record.key, processed: r?.processed ?? null });
        } catch (e) {
          store.log?.("whatsapp.inboxRecoveryFailed", { key: record.key, error: String(e?.message || e).slice(0, 300) });
        } finally { activeSet(store).delete(record.key); }
      }
    };

    // Persist the inbox record BEFORE processInbound claims any wamid
    // dedupe and before any ack is sent. If it cannot be made durable,
    // refuse with 503 so Meta retries instead of acking into the void.
    const parsed = parseWebhook(payload);
    let inboxRecord = null, inboxKey = null;
    if (parsed.messages.length) {
      inboxKey = `sha256:${createHash("sha256").update(raw).digest("hex")}`;
      const existing = inboxRecords(store).find((r) => r.key === inboxKey);
      if (existing?.status === "done") {
        inboxRecord = existing; // duplicate delivery; dedupe below no-ops it
      } else {
        // Match processInbound's per-payload cap: only messages it
        // would process are recoverable; the rest are dropped by design.
        const inboxMessages = parsed.messages.slice(0, 20).map((m) => ({
          from: m.from, id: m.id, text: String(m.text).slice(0, INBOX_TEXT_CAP), timestamp: m.timestamp,
        }));
        if (existing) {
          inboxRecord = store.update("idempotencyKeys", existing.id,
            { status: "pending", claimedAt: new Date().toISOString(), attempts: (existing.attempts || 1) + 1,
              signatureVerified: sig, inboxMessages });
        } else {
          if (!store.data.idempotencyKeys) store.data.idempotencyKeys = [];
          inboxRecord = store.insert("idempotencyKeys", {
            key: inboxKey, scope: INBOX_SCOPE, status: "pending",
            claimedAt: new Date().toISOString(), attempts: 1, signatureVerified: sig, inboxMessages,
          });
        }
      }
      try { await store.flush(); }
      catch (e) { return json(res, 503, storageUnavailableBody(e)); }
    }
    // Degraded storage flushes only to the local fallback snapshot,
    // which may not survive a serverless freeze — so while degraded
    // there is no ack-fast: the response waits for completion and a
    // Meta timeout/retry is deduped, instead of acking into the void.
    const inboxDurable = !store.degraded;

    const recovery = recoverStaleInbox(inboxKey).catch(() => {});
    // Ack-fast (research P0-5): signature verified + inbox durable +
    // wamid dedupe claim happens at process start; if a command (run)
    // takes >3s, ack 202 so Meta does not retry/timeout. Dedupe makes
    // any retry a no-op, and the pending inbox record (flushed above,
    // and again by json() before the 202 is written) makes a frozen
    // background continuation recoverable instead of lost.
    if (inboxKey) activeSet(store).add(inboxKey);
    const work = runInbound(payload, sig)
      .then(async (r) => { await finishInbox(inboxRecord?.status === "done" ? null : inboxRecord); return r; })
      .finally(() => { if (inboxKey) activeSet(store).delete(inboxKey); });
    const raced = inboxDurable
      ? await Promise.race([work, new Promise((r) => setTimeout(() => r(null), 3000))])
      : await work;
    if (raced === null) {
      const ctx = reqCtx.getStore();
      if (ctx?.pendingWhatsApp) { ctx.pendingWhatsApp.add(work.catch(() => {})); ctx.pendingWhatsApp.add(recovery); }
      return json(res, 202, { ok: true, accepted: true, note: "ack-fast: command claimed (wamid dedupe), processing continues" });
    }
    if (reqCtx.getStore()?.pendingWhatsApp) reqCtx.getStore().pendingWhatsApp.add(recovery);
    return json(res, 200, { ok: true, ...raced });
  }
}
