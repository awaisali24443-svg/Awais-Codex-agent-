// Voice A-to-Z (Awais, 2026-12-24): deterministic spoken-command parser +
// voice settings validation. NO model call for commands — pure code, zero
// quota. Browser does recognition (Web Speech) and speech (speechSynthesis);
// where the browser lacks them the UI says so honestly.
import { FACTORIES, VOICE_ALIASES } from "../factories/registry.js";

export const VOICE_LANGS = ["ur-PK", "en-US"];
export const defaultVoiceSettings = () => ({ lang: "ur-PK", voiceURI: "", rate: 1, pitch: 1, autoRead: false });

export function sanitizeVoiceSettings(input = {}, base = defaultVoiceSettings()) {
  const v = { ...base, ...(input || {}) };
  return {
    lang: VOICE_LANGS.includes(v.lang) ? v.lang : "ur-PK",
    voiceURI: typeof v.voiceURI === "string" ? v.voiceURI.slice(0, 300) : "",
    rate: Math.min(2, Math.max(0.5, Number.isFinite(Number(v.rate)) && Number(v.rate) ? Number(v.rate) : 1)),
    pitch: Math.min(2, Math.max(0, Number.isFinite(Number(v.pitch)) && v.pitch !== "" && v.pitch != null ? Number(v.pitch) : 1)),
    autoRead: Boolean(v.autoRead),
  };
}
export function resolveVoiceSettings(store, factory) {
  const s = store?.data?.settings || {};
  return sanitizeVoiceSettings(s.factoryVoice?.[factory] || {}, sanitizeVoiceSettings(s.voice || {}));
}

const ALIASES = VOICE_ALIASES; // per-factory voiceAliases in modules/factories/<slug>/data.js
export function matchFactory(text) {
  // Whole-token matching with a trailing boundary: "testament"/"test-env"
  // must not match QA's "test" alias (Helium defect 2026-12-26).
  const t = ` ${String(text).toLowerCase().replace(/[^a-z0-9-]+/g, " ")} `; // hyphen joins: "test-env" is one token, not "test"
  for (const f of FACTORIES) {
    const names = [f.slug, f.slug.replace(/-/g, " "), f.name.toLowerCase(), ...(ALIASES[f.slug] || [])];
    if (names.some((n) => t.includes(` ${n.replace(/[^a-z0-9-]+/g, " ")} `))) return f.slug;
  }
  return null;
}

// Returns {recognized, action, factory?, title?, message}. Actions:
// switch-factory | create-task | run-task | read-status | stop-reading | unknown
export function parseVoiceCommand(raw) {
  let text = String(raw || "").trim();
  // ur-PK recognition returns Urdu script; map common commands to the
  // Roman-Urdu forms the parser knows (Claude audit: parser was Roman-only).
  const URDU = [["اسٹیٹس بتاؤ","status batao"],["اسٹیٹس","status"],["رپورٹ","report"],["کام بناؤ","kaam banao"],["ٹاسک بناؤ","task banao"],["چلاؤ","chalao"],["کھولو","kholo"],["بند کرو","band karo"],["چپ","chup"],["مدد","madad"],["کوڈ","code"],["فیکٹری","factory"],["کام","kaam"],["ٹاسک","task"],["اگلا","agla"],["شروع کرو","shuru karo"],["سناؤ","sunao"],["کیا ہوا","kya hua"]];
  for (const [u,r] of URDU) text = text.split(u).join(r);
  const t = text.toLowerCase().replace(/[.!؟?]+$/g, "").trim();
  if (!t) return { recognized: false, action: "unknown", message: "Nothing heard." };

  if (/\b(stop|band karo|chup|ruk jao|awaz band)\b/.test(t) && /\b(read|reading|voice|awaz|bolna|sunana|stop|band|chup)\b/.test(t))
    return { recognized: true, action: "stop-reading", message: "Stopped reading." };

  const factory = matchFactory(t);
  // "code factory status batao" is a status request, not a switch.
  if (/\b(status|report|progress|kya hua)\b/.test(t) && !/\b(kholo|open|switch)\b/.test(t))
    return { recognized: true, action: "read-status", factory: factory || null, message: "Reading status." };
  const switchVerb = /\b(open|switch|go to|show|kholo|khol|chalao factory|par jao|mein jao|factory kholo)\b/.test(t)
    || /\b(kholo|khol do|open karo)\b/.test(t);
  if (factory && (switchVerb || /\bfactory\b/.test(t) && !/\b(task|mission|kaam)\b/.test(t)))
    return { recognized: true, action: "switch-factory", factory, message: `Opening ${factory.replace(/-/g, " ")}.` };

  const create = t.match(/^(?:create|add|new|make)\s+(?:a\s+)?(?:task|mission)\s*[:\-]?\s*(.+)$/)
    || t.match(/^(?:task|mission|kaam)\s+(?:banao|bana do|add karo|likho)\s*[:\-]?\s*(.+)$/)
    || t.match(/^(.+?)\s+(?:ka\s+)?(?:task|mission)\s+(?:banao|bana do)$/);
  if (create) {
    const title = create[1].trim();
    if (title) return { recognized: true, action: "create-task", factory: factory || null, title, message: `Creating task: ${title}` };
  }

  if (/\b(run|start|execute|chalao|chala do|shuru karo)\b/.test(t) && /\b(task|mission|kaam|next|agla)\b/.test(t))
    return { recognized: true, action: "run-task", factory: factory || null, message: "Running next task." };

  if (/\b(read|status|report|result|batao|sunao|parho|kya hua|progress)\b/.test(t))
    return { recognized: true, action: "read-status", factory: factory || null, message: "Reading status." };

  if (factory) return { recognized: true, action: "switch-factory", factory, message: `Opening ${factory.replace(/-/g, " ")}.` };
  return { recognized: false, action: "unknown", message: `Command samajh nahi aaya: "${text}". Try "open Code Factory", "create task ...", "run task", "status batao".` };
}
