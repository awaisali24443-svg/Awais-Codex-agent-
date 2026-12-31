// Ingest curated orchestration skills (LOCAL ONLY, no push).
// Source list is web-derived data: fetched SKILL.md files are cached as
// prompt templates only. Nothing fetched is executed, imported, or followed
// as instructions by this script — it only downloads raw markdown text.
// Fallback: fetch fail / rate-limit -> keep existing cache if present,
// otherwise skip + flag in the registry. Never crashes on a single entry.
// Usage: node scripts/ingest-skills.mjs [path-to-source-list.md]
// Test/ops overrides (defaults unchanged): INGEST_SKILLS_SOURCE,
// INGEST_SKILLS_REGISTRY, INGEST_SKILLS_DIR. A missing/unreadable/empty
// source ABORTS non-zero and leaves the existing registry untouched —
// it must never wipe data/skills_registry.json and exit 0.
import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = process.argv[2]
  ? resolve(process.argv[2])
  : process.env.INGEST_SKILLS_SOURCE
    ? resolve(process.env.INGEST_SKILLS_SOURCE)
    : resolve(APP_ROOT, "../user/files/Github_Orchestration_Skills_100plus.md");
const SKILLS_DIR = process.env.INGEST_SKILLS_DIR
  ? resolve(process.env.INGEST_SKILLS_DIR)
  : join(APP_ROOT, "skills");
const REGISTRY_PATH = process.env.INGEST_SKILLS_REGISTRY
  ? resolve(process.env.INGEST_SKILLS_REGISTRY)
  : join(APP_ROOT, "data", "skills_registry.json");

// Curated orchestration core (~25 of 152): supervisor/orchestrate,
// plan-delegate, parallel dispatch, subagent-driven, handoff/multi-agent
// patterns, circuit breaker, decomposition/dependency, routing, human-in-loop.
// `match` is a substring of the source-list URL; category drives triggers.
export const CURATED = [
  { match: "sickn33/agentic-awesome-skills/blob/main/skills/orchestrate/", category: "orchestration" },
  { match: "duyet/claude-plugins/blob/master/orchestration/skills/orchestration/", category: "orchestration" },
  { match: "sickn33/agentic-awesome-skills/blob/main/skills/agent-orchestrator/", category: "routing" },
  { match: "amitvijapur/orchestrator/blob/main/SKILL.md", category: "routing" },
  { match: "oaustegard/claude-skills/blob/main/orchestrating-skills/", category: "orchestration" },
  { match: "obra/superpowers/blob/main/skills/dispatching-parallel-agents/", category: "parallel-dispatch" },
  { match: "obra/superpowers/blob/main/skills/subagent-driven-development/", category: "subagent-driven" },
  { match: "sickn33/antigravity-awesome-skills/blob/main/skills/subagent-orchestrator/", category: "subagent-driven" },
  { match: "affaan-m/ECC/blob/main/skills/parallel-execution-optimizer/", category: "parallel-dispatch" },
  { match: "sickn33/agentic-awesome-skills/blob/main/plugins/agentic-awesome-skills-claude/skills/multi-agent-patterns/", category: "multi-agent-patterns" },
  { match: "qodex-ai/ai-agent-skills/blob/main/skills/multi-agent-orchestration/", category: "multi-agent-patterns" },
  { match: "ivanrvpereira/.agents/blob/main/skills/on-demand/supervisor/", category: "supervisor" },
  { match: "enuno/claude-command-and-control/blob/main/skills-templates/orchestration/circuit-breaker-skill.md", category: "resilience" },
  { match: "enuno/claude-command-and-control/blob/main/skills-templates/orchestration/task-dependency-resolver-skill.md", category: "task-decomposition" },
  { match: "addyosmani/agent-skills/blob/main/skills/planning-and-task-breakdown/", category: "task-decomposition" },
  { match: "duyet/codex-claude-plugins/blob/master/team-agents/skills/task-decomposition/", category: "task-decomposition" },
  { match: "interjc/subagent-team-skills/blob/main/skills/agent-handover/", category: "handoff" },
  { match: "flyeric0212/agent-skills/blob/main/skills/handoff/", category: "handoff" },
  { match: "vibeeval/vibecosystem/blob/main/skills/agent-context-isolation/", category: "context-isolation" },
  { match: "Liber1917/skill-router/blob/main/SKILL.md", category: "routing" },
  { match: "paruff/uFawkesAI/blob/main/.agents/skills/model-routing/", category: "routing" },
  { match: "cobusgreyling/agent-skills/blob/main/skills/human-in-the-loop/", category: "human-in-the-loop" },
  { match: "mohitagw15856/pm-claude-skills/blob/main/skills/human-in-the-loop-design/", category: "human-in-the-loop" },
  // Repo-root links (no SKILL.md path): flagged manual-review, never fetched blindly.
  { match: "amitchhatbar11/plan-and-delegate-skill", category: "plan-delegate" },
  { match: "veritas501/agent-handoff", category: "handoff" },
];

const CATEGORY_KEYWORDS = {
  "orchestration": ["orchestrate", "coordinate", "delegate", "subagent", "parallel", "multi-agent", "plan"],
  "routing": ["route", "routing", "select", "skill", "model", "dispatch", "assign"],
  "parallel-dispatch": ["parallel", "concurrent", "dispatch", "independent", "fan-out", "worktree"],
  "subagent-driven": ["subagent", "delegate", "task", "review", "implement"],
  "multi-agent-patterns": ["multi-agent", "supervisor", "swarm", "handoff", "pattern", "agents"],
  "supervisor": ["supervisor", "coordinate", "route", "worker", "monitor"],
  "resilience": ["circuit-breaker", "failure", "retry", "fallback", "resilience", "cascade"],
  "task-decomposition": ["decompose", "breakdown", "dependency", "dependencies", "plan", "tasks", "split"],
  "handoff": ["handoff", "handover", "context", "checkpoint", "session", "transfer"],
  "context-isolation": ["context", "isolation", "background", "transcript"],
  "human-in-the-loop": ["human", "approval", "gate", "review", "permission", "confirm"],
  "plan-delegate": ["plan", "delegate", "review", "cheaper"],
};

const STOP = new Set("the a an and or of to for with in on by from into per via using use when this that are is be as at it its".split(" "));
export const tokenize = (s) =>
  [...new Set(String(s || "").toLowerCase().replace(/[^a-z0-9-]+/g, " ").split(/\s+/)
    .map((t) => t.replace(/^-+|-+$/g, "")).filter((t) => t.length > 2 && !STOP.has(t)))];

export const cleanId = (label, url) => {
  const base = String(label || "").replace(/`/g, "").trim();
  const slug = base.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (slug) return slug.slice(0, 80);
  try { return new URL(url).pathname.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80); }
  catch { return "skill"; }
};

// github.com/<owner>/<repo>/blob/<branch>/<path>.md -> raw.githubusercontent.com/...
export const toRawUrl = (url) => {
  const m = String(url || "").match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+?)(?:\?.*)?$/);
  if (!m) return null;
  if (!/\.md$/i.test(m[3])) return null; // only markdown skill files are fetched
  return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`;
};

export function parseSourceList(md) {
  const rows = [];
  for (const line of String(md || "").split(/\r?\n/)) {
    if (!line.trim().startsWith("|")) continue;
    const cells = line.split("|").map((c) => c.trim());
    // | # | label | description | url |
    if (cells.length < 5 || !/^\d+$/.test(cells[1])) continue;
    const url = (cells[4].match(/https?:\/\/\S+/) || [])[0]?.replace(/[)>.,]+$/, "");
    if (!url) continue;
    rows.push({ n: Number(cells[1]), label: cells[2].replace(/`/g, ""), description: cells[3], url });
  }
  return rows;
}

export function parseFrontmatter(md) {
  const out = {};
  const m = String(md || "").match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
      if (kv) out[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  if (!out.name) {
    const h = String(md || "").match(/^#\s+(.+)$/m);
    if (h) out.name = h[1].trim();
  }
  if (!out.description) {
    const body = String(md || "").replace(/^---[\s\S]*?---/, "");
    const para = body.split(/\r?\n/).map((l) => l.trim())
      .find((l) => l && !l.startsWith("#") && !l.startsWith("```") && !l.startsWith("|"));
    if (para) out.description = para.slice(0, 300);
  }
  return out;
}

const exists = async (p) => { try { await access(p); return true; } catch { return false; } };

async function main() {
  // Validate the source BEFORE creating/writing anything: a missing,
  // unreadable or empty source aborts (caller exits non-zero) with the
  // existing registry byte-for-byte untouched.
  let rows;
  try { rows = parseSourceList(await readFile(SOURCE, "utf8")); }
  catch (e) { throw new Error(`source list unreadable (${SOURCE}): ${e.message} — registry left untouched`); }
  if (!rows.length)
    throw new Error(`source list empty / no skill rows parsed (${SOURCE}) — registry left untouched`);
  if (!CURATED.some((want) => rows.some((r) => r.url.includes(want.match))))
    throw new Error(`source list has ${rows.length} row(s) but none match the curated set (${SOURCE}) — registry left untouched`);
  await mkdir(SKILLS_DIR, { recursive: true });
  await mkdir(dirname(REGISTRY_PATH), { recursive: true });

  const skills = [], skipped = [], seen = new Set();
  for (const want of CURATED) {
    const row = rows.find((r) => r.url.includes(want.match));
    if (!row) {
      skipped.push({ match: want.match, category: want.category, status: "skipped", error: "not found in source list" });
      continue;
    }
    const id = cleanId(row.label, row.url);
    if (seen.has(id)) { skipped.push({ id, source_url: row.url, status: "skipped", error: "duplicate id" }); continue; }
    seen.add(id);
    const localPath = `skills/${id}.md`;
    const absPath = join(SKILLS_DIR, `${id}.md`); // honours INGEST_SKILLS_DIR override
    const entry = {
      id, name: row.label, description: row.description, triggers: [],
      category: want.category, local_path: localPath, source_url: row.url, status: "skipped",
    };
    const raw = toRawUrl(row.url);
    if (!raw) { // repo root / non-markdown: manual review, do not fetch blindly
      entry.status = "manual-review"; entry.local_path = null;
      entry.error = "no SKILL.md/.md blob path in source link; needs manual review before caching";
      skills.push(entry); continue;
    }
    let text = null, fetchError = null;
    try {
      const res = await fetch(raw, { headers: { "user-agent": "WAIS-Studio-skill-ingest (local cache)" }, signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}${res.status === 429 ? " (rate-limited)" : ""}`);
      text = await res.text();
      if (!text.trim()) throw new Error("empty response");
      await writeFile(absPath, text, "utf8");
    } catch (e) {
      fetchError = e.message;
      if (await exists(absPath)) { // keep cached copy, flag honestly
        try { text = await readFile(absPath, "utf8"); } catch { text = null; }
        if (text) entry.error = `fetch failed (${fetchError}); kept existing cache`;
      }
    }
    if (text) {
      const fm = parseFrontmatter(text);
      if (fm.name) entry.name = fm.name;
      if (fm.description) entry.description = fm.description;
      entry.status = "cached";
    } else {
      entry.status = "skipped"; entry.local_path = null;
      entry.error = `fetch failed: ${fetchError}`;
      skipped.push({ id, source_url: row.url, status: "skipped", error: entry.error });
    }
    entry.triggers = [...new Set([
      ...tokenize(`${entry.name} ${entry.category}`),
      ...(CATEGORY_KEYWORDS[want.category] || []),
      ...tokenize(entry.description).slice(0, 12),
    ])].slice(0, 24);
    skills.push(entry);
    console.log(`${entry.status.padEnd(13)} ${id}${entry.error ? ` — ${entry.error}` : ""}`);
  }

  const registry = { generated: new Date().toISOString(), source_list: SOURCE, curated: CURATED.length, skills, skipped };
  await writeFile(REGISTRY_PATH, JSON.stringify(registry, null, 2) + "\n", "utf8");
  const count = (s) => skills.filter((x) => x.status === s).length;
  console.log(`\nregistry: ${REGISTRY_PATH}`);
  console.log(`cached=${count("cached")} manual-review=${count("manual-review")} skipped=${count("skipped") + skipped.filter((s) => !s.id).length} total-curated=${CURATED.length} source-rows=${rows.length}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`ingest failed (registry may be stale): ${e.message}`); process.exitCode = 1; });
}
