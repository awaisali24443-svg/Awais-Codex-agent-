// Regenerate index-data.js from the verified catalog.
// Usage: node modules/templates/build-index.mjs <path-to-catalog.json>
// Curated subset: max 6/category, source-diverse, license-unverified
// sources excluded. Metadata only — never template code or URLs.
import { readFileSync, writeFileSync } from "node:fs";
const EXCLUDED = new Set(["uiuxlabz"]); // no LICENSE file verified
const PRIO = { freeframe: 0, "scala-sites": 1, screenery: 2, openlanding: 3, hyperui: 4, merakiui: 5, tailblocks: 6, kitbase: 7, "ln-dev7": 8, paulledemon: 9, novpix: 10, startbootstrap: 11, singles: 12, "100-free-admin-dashboards": 13 };
const catalog = JSON.parse(readFileSync(process.argv[2], "utf8"));
const items = catalog.entries.filter((i) => !EXCLUDED.has(i.source));
const by = new Map();
for (const i of items) by.set(i.category, [...(by.get(i.category) || []), i]);
const rows = [];
for (const cat of [...by.keys()].sort()) {
  const cand = by.get(cat).sort((a, b) =>
    (a.sections?.length ? 0 : 1) - (b.sections?.length ? 0 : 1) ||
    (PRIO[a.source] ?? 9) - (PRIO[b.source] ?? 9) || a.id.localeCompare(b.id));
  const picked = [], perSource = {};
  for (const i of cand) {
    if (picked.length >= 6) break;
    if ((perSource[i.source] = (perSource[i.source] || 0) + 1) > 2) continue;
    picked.push(i);
  }
  for (const i of cand) { if (picked.length >= 6) break; if (!picked.includes(i)) picked.push(i); }
  for (const i of picked) rows.push([i.id, i.name.slice(0, 60), cat, i.source,
    (i.style_tags || []).join(",").slice(0, 80), (i.sections || []).join(",").slice(0, 120)]);
}
const out = "// GENERATED metadata index — do not hand-edit. Regenerate: node modules/templates/build-index.mjs <catalog.json>\n" +
  `// Curated subset of the verified template catalog (${catalog.count} entries; ${catalog.count - items.length} license-unverified excluded).\n` +
  "// Metadata/recipes ONLY: no template code, no URLs copied into generation; sources MIT-verified.\n" +
  `export const CATALOG_TOTAL = ${items.length};\n` +
  `export const TEMPLATE_INDEX = ${JSON.stringify(rows)};\n`;
writeFileSync(new URL("./index-data.js", import.meta.url), out);
console.log(`${rows.length} rows, ${by.size} categories, ${out.length} bytes`);
