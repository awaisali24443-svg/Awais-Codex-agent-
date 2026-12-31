// Version restore + free stock packs/source log.
import { test } from "node:test";
import assert from "node:assert/strict";
import { publishArtifact, unpublishArtifact, restoreVersion, versionHistory, publishState, publishedArtifact }
  from "../modules/factories/deploy/publish.js";
import { STOCK_SOURCES, stockPackFor, stockSearchUrls, validateStockLog, formatStockLog, formatStockGuidance, selectDesign, formatDesignGuidance }
  from "../modules/templates/backend.js";

const mkStore = () => {
  const data = { artifacts: [
    { id: "a1", missionId: "m1", name: "index.html", version: 1, content: "<html>v1</html>", createdAt: "2026-12-31T01:00:00Z", summary: "first" },
    { id: "a2", missionId: "m1", name: "index.html", version: 2, content: "<html>v2 longer body</html>", createdAt: "2026-12-31T02:00:00Z", summary: "second" },
    { id: "x1", missionId: "m9", name: "other.html", version: 1, content: "<html>x</html>", createdAt: "2026-12-31T03:00:00Z" },
  ], deployments: [] };
  return { data,
    all: (c, f) => data[c].filter(f),
    get: (c, id) => data[c].find((r) => r.id === id) || null,
    insert: (c, rec) => { const r = { id: `d${data[c].length + 1}`, createdAt: new Date(Date.now() + data[c].length * 1000).toISOString(), ...rec }; data[c].push(r); return r; } };
};

test("restore: older version re-published, newer kept, markers correct", () => {
  const s = mkStore(); const a2 = s.get("artifacts", "a2");
  publishArtifact(s, a2);
  let h = versionHistory(s, a2);
  assert.equal(h.length, 2);
  assert.equal(h.find((v) => v.id === "a2").isPublished, true);
  assert.equal(h.find((v) => v.id === "a2").isCurrent, true);
  assert.equal(h.find((v) => v.id === "a1").isPublished, false);
  const rec = restoreVersion(s, a2, "a1");
  assert.equal(rec.restoredFromVersion, 1);
  assert.equal(publishState(s, a2).version, 1);
  h = versionHistory(s, a2);
  assert.equal(h.length, 2, "newer version stays in history");
  assert.equal(h.find((v) => v.id === "a1").isPublished, true);
  assert.equal(h.find((v) => v.id === "a2").isPublished, false);
});

test("restore: outside lineage refused; unpublish clears published marker", () => {
  const s = mkStore(); const a2 = s.get("artifacts", "a2");
  assert.throws(() => restoreVersion(s, a2, "x1"), /not in this app's history/);
  assert.throws(() => restoreVersion(s, a2, "nope"), /not in this app's history/);
  publishArtifact(s, a2); unpublishArtifact(s, a2);
  assert.equal(versionHistory(s, a2).some((v) => v.isPublished), false);
  assert.equal(publishState(s, a2).published, false);
});

test("stock: free sources only, packs per category, dashboard none", () => {
  assert.deepEqual(Object.keys(STOCK_SOURCES), ["pexels", "unsplash", "pixabay"]);
  assert.ok(stockPackFor("bakery").length >= 3);
  assert.deepEqual(stockPackFor("dashboard-crud"), []);
  const urls = stockSearchUrls("bakery");
  assert.ok(urls.every((u) => /^https:\/\/(www\.)?(pexels|unsplash|pixabay)\.com\//.test(u.url)));
  assert.match(formatStockGuidance("bakery"), /SOURCE LOG \(mandatory\)/);
  assert.match(formatStockGuidance("bakery"), /owner-supplied real photos FIRST/);
  assert.match(formatStockGuidance("dashboard-crud"), /no stock photos/);
});

test("stock log: valid entry passes, paid/wrong-host/missing fail", () => {
  const good = { source: "pexels", pageUrl: "https://www.pexels.com/photo/bread-123/", photographer: "A. Khan", usedIn: "hero", date: "2026-12-31" };
  assert.equal(validateStockLog(good).ok, true);
  assert.match(formatStockLog([good]), /A\. Khan via Pexels/);
  assert.equal(validateStockLog({ ...good, source: "shutterstock" }).ok, false);
  assert.equal(validateStockLog({ ...good, pageUrl: "https://example.com/x.jpg" }).ok, false);
  assert.equal(validateStockLog({ ...good, photographer: "" }).ok, false);
  assert.equal(validateStockLog({ ...good, pageUrl: "https://unsplash.com/photos/x", source: "unsplash", usedIn: "hero Unsplash+ premium" }).ok, false);
});

test("wiring: design guidance carries stock contract", () => {
  const g = formatDesignGuidance(selectDesign("bakery website fresh bread"));
  assert.match(g, /FREE STOCK PACK \(bakery\)/);
  assert.match(g, /no paid\/premium\/watermarked/);
});
