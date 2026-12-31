// Pipeline GitHub push gate + push (split from backend.js; backend.js re-exports).
import { pushProjectToGitHub, githubConfigured } from "../github/backend.js";
import { isPipelineMission, hasApproval } from "./projects.js";
import { projectArtifactBodies } from "./handover.js";
const safePushPath = (name, used) => {
  let path = String(name || "artifact").replace(/\\/g, "/").split("/")
    .filter((seg) => seg && seg !== "." && seg !== "..").join("/") || "artifact.txt";
  if (!/\.[a-z0-9]+$/i.test(path)) path += ".txt";
  if (["readme.md", "wais-artifacts.md"].includes(path.toLowerCase())) path = `artifacts/${path}`;
  if (used.has(path.toLowerCase())) {
    const dot = path.lastIndexOf("."), stem = dot > 0 ? path.slice(0, dot) : path, ext = dot > 0 ? path.slice(dot) : "";
    let n = 2; while (used.has(`${stem}-${n}${ext}`.toLowerCase())) n++;
    path = `${stem}-${n}${ext}`;
  }
  used.add(path.toLowerCase());
  return path;
};
export function pushGateMissing(store, projectId) {
  const missing = [];
  if (!hasApproval(store, projectId, "spec")) missing.push("spec approval");
  // EVERY non-superseded pipeline mission per factory must be done
  // (audit P1 f1): one done mission must not mask a blocked/failed/
  // queued/verify/running duplicate of the same stage. Superseded is
  // the terminal status set by supersedeMission (with supersededBy/
  // supersededReason recorded) — those duplicates never block.
  for (const factory of ["code", "qa", "security", "video", "deploy"]) {
    const ms = store.all("missions", (m) => m.projectId === projectId && m.factory === factory
      && isPipelineMission(m) && m.status !== "superseded");
    if (!ms.length) { missing.push(`${factory} not verified (no mission)`); continue; }
    const unfinished = ms.filter((m) => m.status !== "done");
    if (unfinished.length) {
      missing.push(`${factory} not verified (${unfinished.length} of ${ms.length} pipeline mission(s) not done: `
        + `${unfinished.map((m) => `"${m.title || m.id}" ${m.status}`).join(", ")})`);
      continue;
    }
    if (factory === "code") {
      const { bodies } = projectArtifactBodies(store, projectId);
      const codeIds = new Set(ms.map((m) => m.id));
      if (!bodies.some((a) => codeIds.has(a.missionId)))
        missing.push("code artifact body missing (summary-only — regenerate the real file)");
    }
  }
  return missing;
}
export async function pushProjectArtifactsToGitHub(store, projectId, opts = {}) {
  const p = store.get("projects", projectId);
  if (!p) { const e = new Error("project not found"); e.statusCode = 404; throw e; }
  const missingMissions = pushGateMissing(store, projectId);
  let files = Array.isArray(opts.files) && opts.files.length ? opts.files : null;
  let summaryOnly = false, artifactWarnings = [];
  if (!files) {
    const done = store.all("missions", (m) => m.projectId === projectId && m.status === "done" && m.evidence);
    const { bodies, summaryOnly: summaryArts } = projectArtifactBodies(store, projectId);
    summaryOnly = bodies.length === 0;
    artifactWarnings = summaryArts.map((a) => `${a.name}: summary-only, no file body stored — not pushed as a file`);
    const realPush = !opts.dryRun && githubConfigured(opts.env || process.env);
    if (realPush && summaryOnly && hasApproval(store, projectId, "deploy")) {
      const e = new Error(`push blocked: no real artifact bodies to push — verified missions are summary-only (${artifactWarnings.join("; ") || "no artifacts registered"}). Regenerate the real files first; a README/summary bundle will not be pushed as if it were the product (dry-run preview is available, labelled summary-only)`);
      e.statusCode = 409; e.code = "summary_only_artifacts"; e.missing = missingMissions; throw e;
    }
    if (!done.length && !opts.dryRun) {
      if (missingMissions.length && hasApproval(store, projectId, "deploy")) {
        const e = new Error(`push gate incomplete: ${missingMissions.join("; ")} — verify those missions before a real push (dry-run preview is available)`);
        e.statusCode = 409; e.code = "push_gate_incomplete"; e.missing = missingMissions; throw e;
      }
      if (hasApproval(store, projectId, "deploy")) {
        const e = new Error("no verified artifacts to push: complete and verify missions first");
        e.statusCode = 409; throw e;
      }
    }
    const client = store.get("clients", p.clientId);
    const used = new Set(["readme.md", "wais-artifacts.md"]);
    const realFiles = bodies.map((a) => ({ path: safePushPath(a.name, used), content: a.content }));
    files = [
      { path: "README.md", content: `# ${p.name}\n\nClient: ${client?.name || ""}\nBuilt with WAIS Studio. Features: ${(p.intake?.features || []).join(", ")}\n\n${summaryOnly ? "WARNING: summary-only — no real artifact file bodies are included in this bundle yet. WAIS-ARTIFACTS.md is a summary index, not the product.\n" : `Real artifact files included: ${realFiles.map((f) => f.path).join(", ")}. WAIS-ARTIFACTS.md is the summary index.\n`}\nDeploy needs Awais approval. Secrets live in server env only, never in this repo.\n` },
      { path: "WAIS-ARTIFACTS.md", content: `# WAIS artifacts index (summaries only — real files are pushed separately)\n\n` + (done.length ? done.map((m) =>
        `## ${m.factory}: ${m.title}\n\n${m.evidence.summary || ""}\n\n${(m.evidence.artifacts || []).map((a) => `- ${typeof a === "string" ? a : a?.name || "artifact"}`).join("\n")}`).join("\n\n") : "No verified artifacts yet — partial preview only.")
        + (artifactWarnings.length ? `\n\nSummary-only (no body, not pushed as files):\n${artifactWarnings.map((w) => `- ${w}`).join("\n")}` : "") + "\n" },
      ...realFiles,
    ];
  }
  return pushProjectToGitHub(store, projectId, { ...opts, files, missingMissions, hasDeployApproval: hasApproval,
    summaryOnly, artifactWarnings });
}
