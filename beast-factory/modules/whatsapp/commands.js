// WhatsApp command router (split from backend.js; backend.js re-exports).
import { FACTORIES, factoryBySlug } from "../../src/config.js";
import { matchFactory } from "../voice/backend.js";
export const helpText = () => [
  "◆ WAIS Studio — Main Office (owner-only control channel, not a public assistant)",
  "Commands (quota-free, sirf run mission ki 1 request leta hai):",
  "• status / hal — sab factories ka haal",
  "• status code — aik factory ka haal",
  "• factories — 10 factories ki list",
  "• quota — aaj ki model quota",
  "• task code: <kaam> — mission banao (factory badal sakte ho)",
  "• run code / chalao code — agla mission chalao",
  "• help / madad — ye list",
].join("\n");

const statusLine = (m) => `• [${m.factory}] ${m.title} — ${m.status}${m.status === "blocked" && m.blockedReason ? `: ${String(m.blockedReason).slice(0, 120)}` : ""}`;

export function statusText(engine, factory = null) {
  const all = engine.store.all("missions", (m) => !factory || m.factory === factory);
  const counts = {};
  for (const m of all) counts[m.status] = (counts[m.status] || 0) + 1;
  const active = all.filter((m) => ["queued", "running", "verify", "blocked", "failed"].includes(m.status)).slice(-10);
  const head = factory
    ? `◆ ${factoryBySlug(factory)?.name || factory}: ${all.length} missions (${Object.entries(counts).map(([s, n]) => `${s} ${n}`).join(", ") || "none"})`
    : `◆ WAIS Studio: ${all.length} missions (${Object.entries(counts).map(([s, n]) => `${s} ${n}`).join(", ") || "none"})`;
  return [head, ...(active.length ? active.map(statusLine) : ["Koi active mission nahi."])].join("\n");
}

// Deterministic command router. Returns reply text; "run" delegates to the
// injected runNext (workers.js) so this module stays quota-honest and
// testable. Throws only on programmer error — user errors become replies.
export async function handleCommand(engine, rawText, { env = process.env, runNextImpl = null } = {}) {
  const text = String(rawText || "").trim();
  const t = text.toLowerCase();
  if (!t || /^(help|madad|menu|\?|salam|salaam|assalam|hello|hi|hey)\b/.test(t)) return helpText();
  if (/^(factories|factory list|factoryan)\b/.test(t))
    return ["◆ 10 Factories:", ...FACTORIES.map((f) => {
      const n = engine.store.all("missions", (m) => m.factory === f.slug && ["queued", "running", "verify"].includes(m.status)).length;
      return `• ${f.slug} — ${f.name}${n ? ` (${n} active)` : ""}`;
    })].join("\n");
  if (/^(quota|limit|limits)\b/.test(t))
    return ["◆ Aaj ki quota (Google Pacific din, reset ~1pm PKT):",
      ...engine.quotaMeters().map((q) => `• ${q.label}: ${q.used}/${q.budget.toLocaleString()} used, ${q.remaining.toLocaleString()} left`)].join("\n");
  if (/^(status|hal|haal|report|kya hua)\b/.test(t) || /\b(status|hal|haal)\s*$/.test(t))
    return statusText(engine, matchFactory(t));
  const task = text.match(/^(?:task|kaam|mission)\s+([^:]{1,40}):\s*(.+)$/is);
  if (task) {
    const factory = matchFactory(task[1]) || (factoryBySlug(task[1].trim().toLowerCase()) ? task[1].trim().toLowerCase() : null);
    if (!factory) return `Factory samajh nahi aayi: "${task[1].trim()}". Misal: task code: clinic app banao\n\n${helpText()}`;
    const objective = task[2].trim().slice(0, 4000);
    const title = objective.length > 100 ? objective.slice(0, 97) + "…" : objective;
    try {
      const r = engine.createMission({ factory, title, objective, context: "Created via WhatsApp front door." });
      return r.deduplicated
        ? `◆ Ye mission pehle se hai [${factory}] "${r.mission.title}" — ${r.mission.status}. Dobara nahi banaya.`
        : `◆ Mission ban gaya [${factory}] "${r.mission.title}" — queued. Chalane ke liye: run ${factory}`;
    } catch (e) { return `Mission nahi bana: ${e.message}`; }
  }
  if (/^(run|chalao|chala do|shuru karo)\b/.test(t)) {
    const factory = matchFactory(t.replace(/^(run|chalao|chala do|shuru karo)\b/, ""));
    if (!runNextImpl) return "Run abhi available nahi hai is deployment par.";
    const r = await runNextImpl(engine, { factory, env });
    if (r.ok) return `◆ Mission verify mein hai [${r.mission.factory}] "${r.mission.title}"\n${r.evidence?.summary || ""}\nControl room mein Verify & close karna baqi hai.`;
    if (r.reason === "antigravity_running") return `◆ Antigravity sandbox chal raha hai [${r.mission?.factory || factory || ""}] — background polling jaari hai, quota sirf 1 request. Thodi dair baad: status`;
    if (r.reason === "queue_empty" || !r.mission) return `◆ ${factory ? factory + " mein " : ""}koi queued mission nahi. Pehle: task ${factory || "code"}: <kaam>`;
    const m = engine.store.get("missions", r.mission.id);
    return `◆ Mission ${m?.status || "blocked"} [${r.mission.factory}] "${r.mission.title}"\n${m?.blockedReason || r.detail || r.reason || ""}`;
  }
  return `Command samajh nahi aaya.\n\n${helpText()}`;
}
