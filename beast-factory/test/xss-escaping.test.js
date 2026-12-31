// BUGFIX 5-02 (bugs-4 H3): stored-XSS escaping in board/projects/records.
// esc() is exercised for real (state.js imports cleanly in Node); the
// render/missions/projects/publish modules touch the DOM at import time,
// so their templates are pinned by source assertions: no raw id/count
// interpolation into innerHTML attributes or text, ids URL-encoded in
// API paths.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { esc, safeUrl, expandable } from "../public/app-js/state.js";

const src = (name) =>
  readFileSync(new URL(`../public/app-js/${name}`, import.meta.url), "utf8");
const render = src("render.js");
const missions = src("missions.js");
const projects = src("projects.js");
const publish = src("publish.js");

const PAYLOAD = `"><img src=x onerror=alert(1)>'&`;

test("esc neutralizes attribute-breakout and tag payloads", () => {
  const out = esc(PAYLOAD);
  assert.ok(!/[<>"']/.test(out), out);
  assert.equal(out, "&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&#39;&amp;");
  assert.equal(esc(null), "");
  assert.equal(esc(undefined), "");
  assert.equal(esc(0), "0");
  assert.equal(esc({ name: "<b>x</b>" }), "&lt;b&gt;x&lt;/b&gt;");
});

test("safeUrl only passes https, escaped; expandable escapes text", () => {
  assert.equal(safeUrl("javascript:alert(1)"), "#");
  assert.equal(safeUrl('https://x.test/"><svg>'), "https://x.test/&quot;&gt;&lt;svg&gt;");
  assert.ok(!expandable(PAYLOAD).includes("<img"));
});

test("missions: every data-* mission id and count is escaped", () => {
  assert.ok(!/data-[a-z-]+="\$\{m\.id\}/.test(missions), "raw m.id in data-*");
  assert.ok(missions.includes('data-run="${esc(m.id)}"'));
  assert.ok(missions.includes('data-orch-approve="${esc(m.id)}:${esc(st.n)}"'));
  assert.ok(missions.includes("Provider retry ${esc(count)}/${esc(cap)}"));
  assert.ok(missions.includes("attempt ${esc(st.attempts)}"));
  assert.ok(missions.includes("checked ${esc(st.progress.polls || 0)}"));
  // preview href: path segment encoded, not just HTML-escaped
  assert.ok(missions.includes('href="/preview/${esc(encodeURIComponent(reg.id))}"'));
  assert.ok(missions.includes("/api/missions/${encodeURIComponent(id)}/requeue"));
});

test("render: voice-note ids escaped, dataset ids URL-encoded in API paths", () => {
  assert.ok(render.includes('data-play="${esc(m.id)}:${esc(n.id)}"'));
  assert.ok(render.includes('id="audio-${esc(n.id)}"'));
  assert.ok(!/data-play="\$\{m\.id\}/.test(render));
  for (const frag of [
    "/api/missions/${encodeURIComponent(mid)}/voice-notes/${encodeURIComponent(nid)}",
    "/api/missions/${encodeURIComponent(b.dataset.verify)}/verify",
    "/api/missions/${encodeURIComponent(b.dataset.reject)}/verify",
    "/api/missions/${encodeURIComponent(mid)}/orchestration/approve",
    "/api/missions/${encodeURIComponent(b.dataset.poll)}/poll",
    "/api/missions/${encodeURIComponent(b.dataset.files)}/files",
  ]) assert.ok(render.includes(frag), frag);
});

test("projects: project/mission ids and counts escaped everywhere", () => {
  assert.ok(!/data-[a-z-]+="\$\{[mp]\.id\}/.test(projects), "raw id in data-*");
  assert.ok(!/id="crk?-\$\{p\.id\}"/.test(projects), "raw p.id in element id");
  for (const frag of [
    'data-pipe="${esc(p.id)}"', 'data-gate="${esc(p.id)}:spec"',
    'data-github-push="${esc(p.id)}"', 'data-report="${esc(p.id)}"',
    'data-handover="${esc(p.id)}"', 'data-cr="${esc(p.id)}"',
    'id="cr-${esc(p.id)}"', 'id="crk-${esc(p.id)}"',
    'data-worker-repair-project="${esc(m.id)}"',
    'data-recover-project="${esc(m.id)}"',
    "attempt ${esc(m.providerRetryCount || 0)}/${esc(m.providerRetryCap || 6)}",
    "/api/projects/${encodeURIComponent(repoProjectId)}/repo-edit",
    "/api/projects/${encodeURIComponent(b.dataset.pipe)}/run-pipeline",
    "/api/projects/${encodeURIComponent(pid)}/approve",
    "/api/projects/${encodeURIComponent(b.dataset.cr)}/change-requests",
  ]) assert.ok(projects.includes(frag), frag);
});

test("publish records: attacker-controlled record fields stay escaped", () => {
  for (const frag of [
    "${esc(rec.collection)}", "${esc(rec.status)}",
    "${esc(k)}: ${esc(v)}",
    'data-rec-status="${esc(rec.id)}"', 'data-rec-del="${esc(rec.id)}"',
    "/records/${encodeURIComponent(b.dataset.recDel)}",
    "/records/${encodeURIComponent(b.dataset.recStatus)}",
  ]) assert.ok(publish.includes(frag), frag);
});
