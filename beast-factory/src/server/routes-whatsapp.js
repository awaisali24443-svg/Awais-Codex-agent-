// WhatsApp webhook (split from src/server.js).
import { WHATSAPP_WEBHOOK_PATH, processInbound, retryFailedNotifications, verifySignature } from "../../modules/whatsapp/backend.js";
import { runNext } from "../../modules/workers/backend.js";

export async function handleWhatsappWebhook(ctx, req, res, url, path) {
  const { store, env, fetchImpl, isProd, engine, secHeaders, reqCtx, json, body, rawBody, storageUnavailableBody, refreshStore } = ctx;
  // WhatsApp webhook: GET = hub challenge against
  // WHATSAPP_VERIFY_TOKEN; POST = HMAC signature (when
  // WHATSAPP_APP_SECRET set) + sender allowlist inside
  // processInbound. Signature check stays — it is not access-key auth.
  if (path === WHATSAPP_WEBHOOK_PATH && req.method === "GET") {
    const mode = url.searchParams.get("hub.mode"), token = url.searchParams.get("hub.verify_token"), challenge = url.searchParams.get("hub.challenge");
    if (!env.WHATSAPP_VERIFY_TOKEN) return json(res, 503, { error: "WhatsApp webhook not configured: WHATSAPP_VERIFY_TOKEN is not set on the server" });
    if (mode !== "subscribe" || token !== env.WHATSAPP_VERIFY_TOKEN || !challenge) return json(res, 403, { error: "webhook verification failed" });
    res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store", ...secHeaders(req) });
    return res.end(challenge);
  }
  if (path === WHATSAPP_WEBHOOK_PATH && req.method === "POST") {
    if (reqCtx.getStore()) reqCtx.getStore().ackFast = true; // json() must not await pending work
    const raw = await rawBody(req);
    // Fail closed (Helium defect): without WHATSAPP_APP_SECRET anyone
    // could spoof webhook POSTs. Explicit dev flag is the only bypass.
    const unsignedAllowed = env.WHATSAPP_ALLOW_UNSIGNED_WEBHOOK === "1" && !isProd; // refused in production
    if (!env.WHATSAPP_APP_SECRET && !unsignedAllowed)
      return json(res, 503, { error: `WhatsApp Cloud webhook not configured: WHATSAPP_APP_SECRET is not set on the server (unsigned webhooks are rejected${env.WHATSAPP_ALLOW_UNSIGNED_WEBHOOK === "1" && isProd ? "; WHATSAPP_ALLOW_UNSIGNED_WEBHOOK is refused in production" : ""}; Personal Agent poll is unaffected)` });
    const sig = verifySignature(raw, req.headers["x-hub-signature-256"], env.WHATSAPP_APP_SECRET);
    if (sig === false) return json(res, 401, { error: "invalid webhook signature" });
    let payload; try { payload = JSON.parse(raw.toString("utf8") || "{}"); } catch { return json(res, 400, { error: "webhook body must be JSON" }); }
    try { await refreshStore(); }
    catch (e) { return json(res, 503, storageUnavailableBody(e)); }
    await retryFailedNotifications(store, { env, fetchImpl }).catch(() => []);
    // Ack-fast (research P0-5): signature verified + wamid dedupe
    // claim happens at process start; if a command (run) takes >3s,
    // ack 202 so Meta does not retry/timeout. Dedupe makes any retry
    // a no-op. Background continuation is best-effort on serverless;
    // the claimed message + outbox remain the durable record.
    const work = processInbound(engine, payload, { env, fetchImpl, signatureVerified: sig,
      runNextImpl: (eng, opts) => runNext(eng, { ...opts, fetchImpl }) })
      .then(async (r) => { await store.flush().catch(() => {}); return r; });
    const raced = await Promise.race([work, new Promise((r) => setTimeout(() => r(null), 3000))]);
    if (raced === null) {
      const ctx = reqCtx.getStore();
      if (ctx?.pendingWhatsApp) ctx.pendingWhatsApp.add(work.catch(() => {}));
      return json(res, 202, { ok: true, accepted: true, note: "ack-fast: command claimed (wamid dedupe), processing continues" });
    }
    return json(res, 200, { ok: true, ...raced });
  }
}
