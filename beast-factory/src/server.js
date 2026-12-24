// Beast Factory server — stateless HTTP, access-key auth, SSE live log.
// Env: PORT, BEAST_ACCESS_KEY (required in production), GEMINI_API_KEY
// (ONE global key), BEAST_VAULT_SECRET (encrypts key set via settings),
// BEAST_MOCK=1 (tests/demo only), BEAST_DATA (JSON store path).
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Store } from "./db.js";
import { Engine } from "./engine.js";
import { FACTORIES, LANES } from "./config.js";
import { runNext, encryptSecret, resolveApiKey } from "./workers.js";
import { createClientProject, runProjectPipeline, approveGate, createChangeRequest, clientProgressReport, generateHandover } from "./pipeline.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
import { SKILLS_DATA, isStarter } from "./skills.js";
const skillsData = SKILLS_DATA;
// Serverless (Vercel): filesystem is read-only except /tmp, and /tmp is
// EPHEMERAL — state resets on cold start until Postgres (schema.sql) is
// wired. BEAST_DATA always overrides. Local/Render keep data/store.json.
export const isServerless = (env = process.env) => env.VERCEL === "1" || env.BEAST_SERVERLESS === "1";
export const defaultDataPath = (env = process.env) =>
  env.BEAST_DATA || (isServerless(env) ? "/tmp/beast-factory-store.json" : join(root, "data/store.json"));
export function createApp({ store, env = process.env } = {}) {
  store = store || new Store(defaultDataPath(env));
  const engine = new Engine(store);
  const sseClients = new Set();
  const broadcast = (type, data) => { for (const res of sseClients) if (!res.writableEnded) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`); };

  const authed = (req) => {
    const required = env.BEAST_ACCESS_KEY;
    if (!required) return env.BEAST_ALLOW_NO_AUTH === "1"; // explicit local dev only
    const given = req.headers["x-access-key"] || (req.headers.authorization || "").replace(/^Bearer /, "");
    if (!given || given.length !== required.length) return false;
    return timingSafeEqual(Buffer.from(given), Buffer.from(required));
  };
  const json = (res, code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
  const body = (req) => new Promise((resolve) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { try { resolve(b ? JSON.parse(b) : {}); } catch { resolve({}); } }); });

  const handler = async (req, res) => {
    const url = new URL(req.url, "http://x");
    const path = url.pathname;
    try {
      if (path === "/healthz") return json(res, 200, { ok: true, service: "beast-factory", factories: FACTORIES.length, mock: env.BEAST_MOCK === "1", keyConfigured: Boolean(resolveApiKey(store, env).key), serverless: isServerless(env), storeEphemeral: isServerless(env) && !env.BEAST_DATA });
      if (path === "/" || path === "/index.html") { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); return res.end(readFileSync(join(root, "public/index.html"), "utf8")); }
      if (path === "/styles.css") { res.writeHead(200, { "content-type": "text/css" }); return res.end(readFileSync(join(root, "public/styles.css"), "utf8")); }
      if (path === "/app.js") { res.writeHead(200, { "content-type": "text/javascript" }); return res.end(readFileSync(join(root, "public/app.js"), "utf8")); }
      if (path === "/manifest.webmanifest") return json(res, 200, { name: "Beast Factory", short_name: "Beast", display: "standalone", background_color: "#0d0f12", theme_color: "#f5a623", start_url: "/" });
      if (!path.startsWith("/api/")) return json(res, 404, { error: "not found" });
      if (!authed(req)) return json(res, 401, { error: "access key required (x-access-key header)" });

      if (path === "/api/state" && req.method === "GET") {
        const skillStates = Object.fromEntries(store.all("skillStates").map((s) => [`${s.factory}:${s.skillName}`, s.state]));
        return json(res, 200, {
          factories: FACTORIES, lanes: LANES, quota: engine.quotaMeters(),
          missions: store.all("missions"), clients: store.all("clients"), projects: store.all("projects"),
          changeRequests: store.all("changeRequests"), skills: skillsData.skills.map((s) => ({ ...s, starter: isStarter(s) })), mines: skillsData.mines, skillStates,
          settings: { globalKeyHint: store.data.settings.globalKeyHint, keyConfigured: Boolean(resolveApiKey(store, env).key), keySource: resolveApiKey(store, env).source, perFactoryKeysActive: false, mock: env.BEAST_MOCK === "1" },
          runLog: store.all("runLog").slice(-100),
        });
      }
      if (path === "/api/events") { // SSE live log, replay from run_log offset
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const offset = Number(url.searchParams.get("offset") || 0);
        const entries = store.all("runLog").slice(offset);
        for (const e of entries) res.write(`event: log\ndata: ${JSON.stringify(e)}\n\n`);
        if (isServerless(env)) {
          // Serverless functions must not hang open: replay, tell the client
          // the next offset, close. UI polls /api/state as the live fallback.
          res.write(`event: done\ndata: ${JSON.stringify({ mode: "replay", nextOffset: offset + entries.length })}\n\n`);
          return res.end();
        }
        sseClients.add(res); req.on("close", () => sseClients.delete(res)); return;
      }
      if (path === "/api/missions" && req.method === "POST") {
        const b = await body(req);
        const r = engine.createMission(b);
        broadcast("mission", r.mission);
        return json(res, r.deduplicated ? 200 : 201, r);
      }
      if (path === "/api/run-next" && req.method === "POST") {
        const b = await body(req);
        const r = await runNext(engine, { factory: b.factory || null, env });
        broadcast("run", { ok: r.ok, reason: r.reason || null, missionId: r.mission?.id || null });
        return json(res, 200, { ok: r.ok, reason: r.reason || null, mission: r.mission || null, evidence: r.evidence || null });
      }
      const verifyMatch = path.match(/^\/api\/missions\/([\w-]+)\/verify$/);
      if (verifyMatch && req.method === "POST") {
        const b = await body(req);
        return json(res, 200, { mission: engine.verifyMission(verifyMatch[1], { pass: Boolean(b.pass), notes: b.notes || "" }) });
      }
      if (path === "/api/projects" && req.method === "POST") {
        const b = await body(req);
        return json(res, 201, createClientProject(store, b));
      }
      const pipeMatch = path.match(/^\/api\/projects\/([\w-]+)\/run-pipeline$/);
      if (pipeMatch && req.method === "POST") {
        const b = await body(req);
        return json(res, 200, await runProjectPipeline(engine, pipeMatch[1], { env, autoApprove: Boolean(b.autoApprove) }));
      }
      const gateMatch = path.match(/^\/api\/projects\/([\w-]+)\/approve$/);
      if (gateMatch && req.method === "POST") {
        const b = await body(req);
        return json(res, 200, { approval: approveGate(store, gateMatch[1], b.gate, b.byWhom || "Awais") });
      }
      const crMatch = path.match(/^\/api\/projects\/([\w-]+)\/change-requests$/);
      if (crMatch && req.method === "POST") {
        const b = await body(req);
        return json(res, 201, createChangeRequest(engine, { projectId: crMatch[1], kind: b.kind, detail: b.detail }));
      }
      const reportMatch = path.match(/^\/api\/projects\/([\w-]+)\/report$/);
      if (reportMatch) return json(res, 200, clientProgressReport(store, reportMatch[1]));
      const handoverMatch = path.match(/^\/api\/projects\/([\w-]+)\/handover$/);
      if (handoverMatch) return json(res, 200, generateHandover(store, handoverMatch[1]));
      if (path === "/api/settings/global-key" && req.method === "POST") {
        const b = await body(req);
        if (!b.apiKey || b.apiKey.length < 10) return json(res, 400, { error: "apiKey looks too short" });
        if (!env.BEAST_VAULT_SECRET) return json(res, 400, { error: "BEAST_VAULT_SECRET not set on server: set GEMINI_API_KEY in server env instead. Key was NOT stored." });
        store.data.settings.globalKeyCipher = encryptSecret(b.apiKey, env.BEAST_VAULT_SECRET);
        store.data.settings.globalKeyHint = "••••" + b.apiKey.slice(-4);
        store.save(); store.log("settings.globalKeySet", { hint: store.data.settings.globalKeyHint });
        return json(res, 200, { ok: true, hint: store.data.settings.globalKeyHint, note: "One global key for all factories. Per-factory keys remain inactive." });
      }
      if (path === "/api/skills/state" && req.method === "POST") {
        const b = await body(req);
        if (!["shelf", "vetting", "adopted", "rejected"].includes(b.state)) return json(res, 400, { error: "bad state" });
        const existing = store.all("skillStates", (s) => s.factory === b.factory && s.skillName === b.skillName)[0];
        const rec = existing ? store.update("skillStates", existing.id, { state: b.state }) : store.insert("skillStates", { factory: b.factory, skillName: b.skillName, state: b.state });
        return json(res, 200, { skillState: rec });
      }
      return json(res, 404, { error: "not found" });
    } catch (e) {
      return json(res, 400, { error: e.message });
    }
  };
  const server = createServer(handler);
  return { server, handler, store, engine };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT || 4173);
  const { server } = createApp();
  server.listen(port, () => console.log(`Beast Factory listening on :${port} (mock=${process.env.BEAST_MOCK === "1"})`));
}
