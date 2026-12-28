// Evals / traces / cost (sprint 2026-12-28 P5). Deterministic scoring
// from recorded evidence — no model call, no invented numbers. Cost is
// the quota-ledger estimate already recorded per model call.
export function runTrace(store, mission) {
  const events = (store.data.missionEvents || [])
    .filter((e) => e.missionId === mission.id)
    .sort((a, b) => (a.seq || 0) - (b.seq || 0));
  const quota = store.all("quotaLedger", (q) => q.missionId === mission.id && q.status !== "released");
  const timeline = events.map((e) => ({
    seq: e.seq, at: e.createdAt || null, type: e.type,
    agent: e.factory || e.agent || mission.factory || null,
    detail: e.detail || e.summary || e.reason || "",
    durationMs: e.durationMs ?? null, error: e.error || null,
  }));
  if (!timeline.length && mission.evidence)
    timeline.push({ seq: 1, at: mission.updatedAt || mission.createdAt || null, type: "evidence",
      agent: mission.factory, detail: mission.evidence.summary || "", durationMs: null, error: null });
  const byAgent = {};
  for (const q of quota) {
    const agent = q.factory || mission.factory || "unknown";
    byAgent[agent] = byAgent[agent] || { calls: 0, estTokens: 0, estCostUsd: 0 };
    byAgent[agent].calls++; byAgent[agent].estTokens += q.estTokens || 0;
    byAgent[agent].estCostUsd = Number((byAgent[agent].estCostUsd + (q.estCostUsd || 0)).toFixed(6));
  }
  return { missionId: mission.id, timeline,
    cost: { calls: quota.length, estTokens: quota.reduce((s, q) => s + (q.estTokens || 0), 0),
      estCostUsd: Number(quota.reduce((s, q) => s + (q.estCostUsd || 0), 0).toFixed(6)), byAgent,
      note: "Estimate from the quota ledger; free-tier calls cost 0." } };
}
const has = (v) => Array.isArray(v) ? v.length > 0 : Boolean(v);
export function evalChecklist(store, mission) {
  const ev = mission.evidence || {};
  const arts = store.all("artifacts", (a) => a.missionId === mission.id);
  const bodyArts = arts.filter((a) => a.content && !a.summaryOnly);
  const html = bodyArts.find((a) => /\.html?$/i.test(a.name) || /<html[\s>]/i.test(a.content || ""));
  const items = [
    { key: "instruction_following", label: "Instruction following",
      pass: Boolean(ev.summary) && mission.status !== "failed",
      detail: ev.summary ? "evidence summary recorded" : "no evidence summary" },
    { key: "completeness", label: "Completeness",
      pass: has(ev.evidence) && (arts.length ? bodyArts.length > 0 : has(ev.artifacts)),
      detail: arts.length ? `${bodyArts.length}/${arts.length} artifacts have file bodies` : "no artifacts recorded" },
    { key: "visual_quality", label: "Visual quality",
      pass: html ? /<style|style=|class=/.test(html.content) : null,
      detail: html ? "HTML artifact carries styling (preview to judge look)" : "no HTML artifact — not applicable" },
    { key: "code_validity", label: "Code validity",
      pass: html ? /<!doctype html|<html[\s>]/i.test(html.content) && /<\/html>/i.test(html.content) : null,
      detail: html ? "complete HTML document structure" : "no HTML artifact — not applicable" },
    { key: "safety_approval", label: "Safety / approval compliance",
      pass: !/sk-|api[_-]?key\s*[:=]/i.test(JSON.stringify(ev)),
      detail: "no secret pattern in evidence; gates/approvals recorded in trace" },
  ];
  const scored = items.filter((i) => i.pass !== null);
  const score = scored.length ? Math.round(100 * scored.filter((i) => i.pass).length / scored.length) : null;
  return { items, score, scored: scored.length };
}
export function finalReportMarkdown(store, mission) {
  const trace = runTrace(store, mission), evals = evalChecklist(store, mission);
  const arts = store.all("artifacts", (a) => a.missionId === mission.id);
  return [
    `# WAIS Studio run report — ${mission.title}`, "",
    `- Mission: ${mission.id} · Specialist: ${mission.factory} · Status: ${mission.status}`,
    `- Objective: ${mission.objective || ""}`,
    `- Eval score: ${evals.score ?? "n/a"}/100 (${evals.scored} checks scored)`,
    `- Cost estimate: ${trace.cost.calls} model call(s), ~${trace.cost.estTokens} tokens, $${trace.cost.estCostUsd} (ledger estimate)`, "",
    "## Summary", mission.evidence?.summary || "(no evidence summary)", "",
    "## Artifacts",
    ...(arts.length ? arts.map((a) => `- ${a.name} v${a.version || 1} — ${a.bytes ?? 0} bytes${a.summaryOnly || !a.content ? " (summary-only, no file body)" : ""} sha256:${String(a.sha256 || "").slice(0, 16)}…`) : ["- (none)"]), "",
    "## Eval checklist",
    ...evals.items.map((i) => `- [${i.pass === null ? "n/a" : i.pass ? "x" : " "}] ${i.label}: ${i.detail}`), "",
    "## Timeline",
    ...(trace.timeline.length ? trace.timeline.map((t) => `- ${t.at || ""} ${t.type} (${t.agent || "-"}) ${t.detail}${t.error ? ` ERROR: ${t.error}` : ""}`) : ["- (no events recorded)"]), "",
    "## Cost by agent",
    ...(Object.entries(trace.cost.byAgent).length
      ? Object.entries(trace.cost.byAgent).map(([a, c]) => `- ${a}: ${c.calls} call(s), ~${c.estTokens} tokens, $${c.estCostUsd}`)
      : ["- (no model calls recorded for this mission)"]), "",
    "## Risks", ...((mission.evidence?.risks || []).map((r) => `- ${r}`) || []),
    mission.evidence?.next ? `\nNext: ${mission.evidence.next}` : "", "",
  ].join("\n");
}
