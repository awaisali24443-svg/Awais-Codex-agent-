// A-Z old-data cleanup + in-app state caps.
// Whole-document storage rewrites the entire JSON on every save, so an
// unbounded document (253 missions / ~11.7 MB live, 2027-01-01) makes
// every heartbeat write megabytes, bloats TOAST, and version-conflicts
// under concurrent writers. SQL-side deletion alone cannot stick: the
// running app rewrites its in-memory document over it. Cleanup must
// therefore run THROUGH the app (trimState on load/persist/merge), so
// the in-memory state itself is trimmed and stays trimmed.
const ts = (r) => Date.parse(r?.updatedAt || r?.createdAt || r?.at || 0) || 0;
// Never auto-trimmed: work in flight or waiting on the user.
export const ACTIVE_MISSION_STATUSES = ["running", "queued", "verify", "blocked", "awaiting_approval"];
// Count caps applied in-app. Missions get a cap for the first time;
// terminal history beyond it is oldest-first trimmed. Published and
// active missions are always kept, even above the cap.
export const STATE_CAPS = { missions: 250, artifacts: 300, missionEvents: 1000, runLog: 500, checkpoints: 200 };
// Byte ceiling for the whole document (JSON text). Env override for
// emergencies; floor keeps a typo from wiping history to nothing.
export const stateMaxBytes = (env = process.env) =>
  Math.max(500_000, Number(env.BEAST_STATE_MAX_BYTES) || 4_000_000);
export const stateBytesOf = (data) => { try { return JSON.stringify(data).length; } catch { return -1; } };

// Artifacts referenced by a kept mission (evidence.artifactRefs, often
// registered under a child mission) must survive every cap that keeps
// the mission itself — otherwise a visible Replaced/Done card's Preview
// 404s "artifact not found" (bakery/tutor probe 2027-01-02).
export const referencedArtifactIds = (missions) => new Set((missions || [])
  .flatMap(m => (m.evidence?.artifactRefs || []).map(r => r?.id).filter(Boolean)));

export function planCleanup(data, { now = Date.now(), keepDays = 14, keepMissions = 50, hardCap = false } = {}) {
  const cutoff = now - keepDays * 864e5;
  const published = new Set((data.deployments || []).filter(d => d.published || d.publishKey).map(d => d.missionId || d.artifactId));
  const missions = [...(data.missions || [])].sort((a,b)=>ts(b)-ts(a));
  const keepMission = new Set(missions.slice(0, keepMissions).map(m=>m.id));
  for (const m of missions) {
    if (published.has(m.id) || ACTIVE_MISSION_STATUSES.includes(m.status)) keepMission.add(m.id);
    // hardCap (Awais 2027-01-01: latest 50 + running): recency alone
    // does not keep a mission — all 253 live missions were <14 days
    // old, so the protective union trimmed nothing.
    else if (!hardCap && ts(m) >= cutoff) keepMission.add(m.id);
  }
  const out = { ...data };
  out.missions = missions.filter(m=>keepMission.has(m.id));
  const refIds = referencedArtifactIds(out.missions);
  out.artifacts = (data.artifacts||[]).filter(a=>keepMission.has(a.missionId)||refIds.has(a.id)||published.has(a.id)||(!hardCap && ts(a)>=cutoff));
  for (const c of ["missionEvents","runLog","checkpoints","whatsappMessages","whatsappOutbox","approvals","changeRequests"])
    if (Array.isArray(data[c])) out[c] = data[c].filter(r=>ts(r)>=cutoff && (!r.missionId || keepMission.has(r.missionId)));
  const counts = {};
  for (const c of Object.keys(data)) if (Array.isArray(data[c])) counts[c] = { before: data[c].length, after: (out[c]||[]).length, removed: data[c].length-(out[c]||[]).length };
  return { data: out, counts, keptMissions: keepMission.size };
}

// Cheap gate: only pay for trimming/stringifying when a count cap is
// exceeded or the caller forces a size check.
export function needsTrim(data, caps = STATE_CAPS) {
  return Object.entries(caps).some(([c, cap]) => Array.isArray(data?.[c]) && data[c].length > cap);
}

const byNewest = (rows) => [...rows].sort((a, b) => ts(b) - ts(a));
// Keep newest `cap` rows, plus any row the keep predicate protects.
function capRows(rows, cap, keep = () => false) {
  if (!Array.isArray(rows) || rows.length <= cap) return rows;
  const keepIds = new Set(byNewest(rows).slice(0, cap).map(r => r.id));
  return rows.filter(r => keepIds.has(r.id) || keep(r)); // original order preserved
}

// In-app trim: count caps first, then progressive hard-cap stages
// until the document fits maxBytes. Settings, appRecords, published
// artifacts/missions and active missions are never removed; if the
// document is still over the ceiling after the last stage, that is
// reported (overCap) instead of deleting protected work.
export function trimState(data, { now = Date.now(), caps = STATE_CAPS, maxBytes = stateMaxBytes() } = {}) {
  if (!data || typeof data !== "object") return { data, trimmed: false, counts: {}, bytesBefore: 0, bytesAfter: 0, overCap: false };
  const published = new Set((data.deployments || []).filter(d => d.published || d.publishKey).map(d => d.missionId || d.artifactId));
  const keepMission = (m) => published.has(m.id) || ACTIVE_MISSION_STATUSES.includes(m.status);
  let out = data;
  const bytesBefore = needsTrim(out, caps) ? stateBytesOf(out) : null;
  if (needsTrim(out, caps)) {
    out = { ...out };
    out.missions = capRows(out.missions, caps.missions, keepMission);
    const kept = new Set((out.missions || []).map(m => m.id));
    const refIds = referencedArtifactIds(out.missions);
    out.artifacts = capRows(out.artifacts, caps.artifacts, a => published.has(a.id) || kept.has(a.missionId) || refIds.has(a.id));
    for (const c of ["missionEvents", "runLog", "checkpoints"])
      out[c] = capRows(out[c], caps[c], r => r.missionId && keepMission({ id: r.missionId, status: (data.missions || []).find(m => m.id === r.missionId)?.status }));
  }
  let bytes = stateBytesOf(out);
  // Size stages: shrink terminal-mission history hard, then logs.
  for (const keepMissions of [80, 50, 30]) {
    if (bytes <= maxBytes) break;
    out = planCleanup(out, { now, keepMissions, hardCap: true }).data;
    out = { ...out,
      missionEvents: capRows(out.missionEvents, 500), runLog: capRows(out.runLog, 250),
      checkpoints: capRows(out.checkpoints, 100),
      artifacts: capRows(out.artifacts, 150, a => published.has(a.id)
        || (out.missions || []).some(m => m.id === a.missionId)
        || referencedArtifactIds(out.missions).has(a.id)) };
    bytes = stateBytesOf(out);
  }
  const counts = {};
  for (const c of Object.keys(data)) if (Array.isArray(data[c]))
    counts[c] = { before: data[c].length, after: (out[c] || []).length, removed: data[c].length - (out[c] || []).length };
  return { data: out, trimmed: out !== data, counts, bytesBefore: bytesBefore ?? bytes, bytesAfter: bytes, overCap: bytes > maxBytes };
}
