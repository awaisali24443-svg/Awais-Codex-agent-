// Team status + mission timeline (split from backend.js; backend.js re-exports).
import { FACTORIES } from "../factories/registry.js";
import { err } from "./services.js";
// ---- status + timeline ------------------------------------------------------
export function teamStatus(store) {
  const missions = store.all("missions");
  const requests = store.data.serviceRequests || [];
  return FACTORIES.map((f) => {
    const mine = missions.filter((m) => m.factory === f.slug);
    const incoming = requests.filter((r) => r.toFactory === f.slug && ["requested", "accepted"].includes(r.status));
    const outgoing = requests.filter((r) => r.fromFactory === f.slug && ["requested", "accepted"].includes(r.status));
    const counts = {
      working: mine.filter((m) => m.status === "running").length,
      queued: mine.filter((m) => m.status === "queued").length,
      verify: mine.filter((m) => m.status === "verify").length,
      blocked: mine.filter((m) => ["blocked", "failed"].includes(m.status)).length
        + requests.filter((r) => r.toFactory === f.slug && r.status === "blocked").length,
      waitingOnTeam: outgoing.length, helping: incoming.length,
      done: mine.filter((m) => m.status === "done").length,
    };
    const state = counts.working ? "working" : counts.blocked ? "blocked"
      : (counts.waitingOnTeam || counts.queued || counts.helping) ? "waiting" : "idle";
    return { slug: f.slug, name: f.name, lane: f.lane, icon: f.icon, state, counts,
      services: (f.services || []).map((s) => s.id) };
  });
}
export function missionTimeline(store, missionId) {
  const root = store.get("missions", missionId);
  if (!root) throw err(404, "mission_not_found", "mission not found");
  const rootId = root.rootMissionId || root.id;
  const missions = store.all("missions", (m) => m.id === rootId || m.rootMissionId === rootId || m.id === missionId);
  const ids = new Set(missions.map((m) => m.id));
  const requests = (store.data.serviceRequests || []).filter((r) =>
    r.rootMissionId === rootId || ids.has(r.parentMissionId) || ids.has(r.childMissionId));
  const events = [];
  for (const m of missions) events.push({ at: m.createdAt, type: "mission.created", missionId: m.id,
    factory: m.factory, title: m.title, status: m.status, teamDepth: m.teamDepth || 0 });
  for (const r of requests) for (const h of r.history || [])
    events.push({ at: h.at, type: `team.${h.status}`, requestId: r.id, fromFactory: r.fromFactory,
      toFactory: r.toFactory, serviceId: r.serviceId, note: h.note });
  for (const e of store.all("runLog", (x) => ids.has(x.missionId) || requests.some((r) => r.id === x.requestId)))
    events.push({ at: e.at, type: e.type, missionId: e.missionId || null, requestId: e.requestId || null });
  events.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  // Strip lease token + voice audio dataUrl: timeline is a read view, the
  // claim token and raw audio never leave through it.
  const { lease, voiceNotes, ...rootPub } = root;
  const missionPub = { ...rootPub,
    lease: lease ? { owner: lease.owner, fence: lease.fence, expiresAt: lease.expiresAt, heartbeatAt: lease.heartbeatAt } : null,
    voiceNotes: (voiceNotes || []).map(({ dataUrl, ...n }) => ({ ...n, hasAudio: Boolean(dataUrl) })) };
  return { rootMissionId: rootId, mission: missionPub,
    missions: missions.map((m) => ({ id: m.id, factory: m.factory, title: m.title, status: m.status,
      parentMissionId: m.parentMissionId || null, serviceRequestId: m.serviceRequestId || null,
      teamDepth: m.teamDepth || 0, requestCount: m.requestCount || 0 })),
    serviceRequests: requests, events };
}
export const listServiceRequests = (store, { factory = null, status = null } = {}) =>
  (store.data.serviceRequests || []).filter((r) =>
    (!factory || r.fromFactory === factory || r.toFactory === factory) && (!status || r.status === status));
