import test from "node:test";
import { readAppJs } from "./app-js-source.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { liveThinkingWriter } from "../modules/workers/backend.js";
import { previewAssert } from "../modules/orchestration/better.js";

test("thinking writer: no forced flush, throttled (DB quota)", () => {
  const src = readFileSync(new URL("../modules/workers/provider-call.js", import.meta.url), "utf8");
  const writer = src.slice(src.indexOf("liveThinkingWriter"), src.indexOf("mockEvidence"));
  assert.doesNotMatch(writer, /\.flush\(/, "thinking tick must not force whole-document DB write");
  let updates = 0;
  const engine = { store: { update: () => { updates++; }, get: () => null, flush: () => { throw new Error("flush called"); } } };
  const w = liveThinkingWriter(engine, "m1", "model");
  for (let i = 0; i < 20; i++) w("thinking " + i);
  assert.equal(updates, 1, "burst coalesced to one write");
});

test("sandbox poll: adaptive interval, persist throttled, lease heartbeat rare", () => {
  const src = readFileSync(new URL("../modules/workers/poll.js", import.meta.url), "utf8");
  assert.match(src, /age < 30000 \? 1500/, "fast early poll");
  assert.match(src, /lastPersistAt >= 15000/, "progress persist throttled");
  assert.match(src, /expiresAt - Date\.now\(\) < 10000/, "heartbeat only near lease expiry");
});

test("QA: broken in-page anchor + missing meta description caught", () => {
  const page = `<html lang="en"><head><title>Shop</title><meta name="viewport" content="width=device-width"></head>
  <body><h1>Shop</h1><nav><a href="#menu">Menu</a><a href="#missing">Gone</a></nav>
  <section id="menu">${"Fresh food daily. ".repeat(10)}</section></body></html>`;
  const r = previewAssert([{ name: "index.html", content: page }]);
  assert.ok(r.findings.some((f) => f.check === "preview-assert:anchor-targets"));
  assert.ok(r.findings.some((f) => f.check === "preview-assert:meta-description"));
  const good = page.replace('href="#missing"', 'href="#menu"')
    .replace("<title>", '<meta name="description" content="Best shop in town, fresh daily"><title>');
  const r2 = previewAssert([{ name: "index.html", content: good }]);
  assert.ok(!r2.findings.some((f) => /anchor|meta-description/.test(f.check)));
});

test("UI: sandbox progress in plain words with last-check time", () => {
  const js = readAppJs();
  assert.match(js, /checked \$\{esc\(st\.progress\.polls/); // polls count is esc()'d like every interpolated value
  assert.doesNotMatch(js, /· polls \$\{st\.progress/);
});
