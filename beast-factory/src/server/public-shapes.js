// Public response shapes: lease tokens / artifact bodies never leave
// the server (split from src/server.js).

// Public mission shape: lease token never leaves the server.
export const publicMission = (m) => {
  if (!m || typeof m !== "object") return m;
  const { lease, ...rest } = m;
  // Strip artifact BODIES from mission shapes: evidence/orchestration
  // bodies live in the artifact registry (preview/download by id).
  // Inlining them made every /api/state poll carry the full files.
  const stripBodies = (arts) => Array.isArray(arts)
    ? arts.map((a) => a && typeof a === "object" && typeof a.content === "string"
        ? { name: a.name, summary: a.summary || "", bytes: Buffer.byteLength(a.content), hasContent: Boolean(a.content) } : a)
    : arts;
  if (rest.evidence?.artifacts) rest.evidence = { ...rest.evidence, artifacts: stripBodies(rest.evidence.artifacts) };
  if (rest.orchestration?.steps) rest.orchestration = { ...rest.orchestration,
    steps: rest.orchestration.steps.map(({ artifactBodies, ...st }) => ({ ...st,
      artifactBodies: stripBodies(artifactBodies || []) })) };
  return { ...rest, lease: lease ? { owner: lease.owner, fence: lease.fence, expiresAt: lease.expiresAt, heartbeatAt: lease.heartbeatAt } : null };
};
// Deep-strip lease tokens from factory/team response shapes.
export const stripLeaseTokens = (v) => {
  if (Array.isArray(v)) return v.map(stripLeaseTokens);
  if (v && typeof v === "object") {
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === "lease" && val && typeof val === "object") {
        const { token, ...lease } = val; out[k] = lease;
      } else out[k] = stripLeaseTokens(val);
    }
    return out;
  }
  return v;
};
export const publicEvidence = (ev) => {
  if (!ev || typeof ev !== "object" || !Array.isArray(ev.artifacts)) return ev || null;
  return { ...ev, artifacts: ev.artifacts.map((a) => a && typeof a === "object" && typeof a.content === "string"
    ? { name: a.name, summary: a.summary || "", bytes: Buffer.byteLength(a.content), hasContent: Boolean(a.content) } : a) };
};
