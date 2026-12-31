// Team Bus — workers as a team, connected through Main Office only.
// A factory that needs help files a service request; Main Office routes it
// (explicit service or deterministic keywords), the helper factory runs a
// child mission (one request = one mission, helper lane), and the completed
// response feeds the requester's next context pack (evidence module).
// Factories never import each other — 0 cross-factory imports, asserted in
// factory tests; this module reads only factory DATA via the registry.
import { FACTORIES, factoryBySlug } from "../factories/registry.js";

export const err = (statusCode, code, message, extra = {}) => {
  const e = new Error(message); e.statusCode = statusCode; e.code = code; Object.assign(e, extra); return e;
};
export const now = () => new Date().toISOString();
export const text = (v, max) => typeof v === "string" ? v.trim().slice(0, max) : "";

// ---- service catalogue (owned by each factory's data.js) -----------------
export function teamServices() {
  return FACTORIES.flatMap((f) => (f.services || []).map((s) => ({
    ...s, factory: f.slug, factoryName: f.name, lane: f.lane,
    qualifiedId: `${f.slug}.${s.id}`,
  })));
}
export function servicesForFactory(slug) {
  const f = factoryBySlug(slug);
  if (!f) throw err(404, "unknown_factory", `unknown factory: ${slug}`);
  return (f.services || []).map((s) => ({ ...s, factory: f.slug, factoryName: f.name, lane: f.lane, qualifiedId: `${f.slug}.${s.id}` }));
}
export function findService(toFactory, serviceId) {
  return servicesForFactory(toFactory).find((s) => s.id === serviceId) || null;
}

// Deterministic routing: explicit service wins; otherwise keyword score.
// Tie at the top = routing_ambiguous (400) with candidates — model fallback
// is SIGNALING only (honest: no hidden model call spends quota here).
export function routeService({ serviceId = null, service = null, toFactory = null, need = "" } = {}) {
  const explicit = text(serviceId || service, 120);
  if (explicit) {
    let slug = toFactory, id = explicit;
    if (explicit.includes(".")) { const [a, ...rest] = explicit.split("."); slug = slug || a; id = rest.join("."); }
    if (slug) {
      const found = findService(slug, id);
      if (!found) throw err(400, "unknown_service", `unknown service: ${slug}.${id}`);
      return { service: found, routing: "explicit" };
    }
    const matches = teamServices().filter((s) => s.id === id);
    if (matches.length === 1) return { service: matches[0], routing: "explicit" };
    if (matches.length > 1) throw err(400, "routing_ambiguous", `service "${id}" exists in multiple factories — name the factory`, { candidates: matches.map((s) => s.qualifiedId), modelFallback: "signaling-only: no model call was made" });
    throw err(400, "unknown_service", `unknown service: ${id}`);
  }
  const hay = ` ${String(need || "").toLowerCase()} `;
  if (!hay.trim()) throw err(400, "routing_no_match", "name a service (serviceId) or describe the need for keyword routing");
  const scored = teamServices()
    .filter((s) => !toFactory || s.factory === toFactory)
    .map((s) => ({ s, score: (s.keywords || []).reduce((n, k) => n + (hay.includes(k.toLowerCase()) ? k.split(" ").length : 0), 0) }))
    .filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
  if (!scored.length) throw err(400, "routing_no_match", "no factory service matched that need — pick from GET /api/team/services", { modelFallback: "signaling-only: no model call was made" });
  if (scored[1] && scored[1].score === scored[0].score)
    throw err(400, "routing_ambiguous", "need matches multiple services equally — name the service explicitly", {
      candidates: scored.filter((x) => x.score === scored[0].score).map((x) => x.s.qualifiedId),
      modelFallback: "signaling-only: no model call was made" });
  return { service: scored[0].s, routing: "keyword", score: scored[0].score };
}
