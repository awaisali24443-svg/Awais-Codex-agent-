// A-Z old-data cleanup: keep settings, published apps + their artifacts,
// appRecords, recent missions; remove old missions/artifacts/events/logs.
const ts = (r) => Date.parse(r?.updatedAt || r?.createdAt || r?.at || 0) || 0;
export function planCleanup(data, { now = Date.now(), keepDays = 14, keepMissions = 50 } = {}) {
  const cutoff = now - keepDays * 864e5;
  const published = new Set((data.deployments || []).filter(d => d.published || d.publishKey).map(d => d.missionId || d.artifactId));
  const missions = [...(data.missions || [])].sort((a,b)=>ts(b)-ts(a));
  const keepMission = new Set(missions.slice(0, keepMissions).map(m=>m.id));
  for (const m of missions) if (ts(m) >= cutoff || published.has(m.id) || ["running","queued"].includes(m.status)) keepMission.add(m.id);
  const out = { ...data };
  out.missions = missions.filter(m=>keepMission.has(m.id));
  out.artifacts = (data.artifacts||[]).filter(a=>keepMission.has(a.missionId)||published.has(a.id)||ts(a)>=cutoff);
  for (const c of ["missionEvents","runLog","checkpoints","whatsappMessages","whatsappOutbox","approvals","changeRequests"])
    if (Array.isArray(data[c])) out[c] = data[c].filter(r=>ts(r)>=cutoff && (!r.missionId || keepMission.has(r.missionId)));
  const counts = {};
  for (const c of Object.keys(data)) if (Array.isArray(data[c])) counts[c] = { before: data[c].length, after: (out[c]||[]).length, removed: data[c].length-(out[c]||[]).length };
  return { data: out, counts, keptMissions: keepMission.size };
}
