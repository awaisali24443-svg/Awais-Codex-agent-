// Main Office — factory backend. Report collection for the composition
// root (src/server.js); factory routes live in ./api.js via _runtime.js.
export function collectReports(store) {
  const byFactory = {};
  for (const m of store.all("missions")) {
    byFactory[m.factory] ??= { total:0, queued:0, running:0, verify:0, done:0, blocked:0, failed:0 };
    byFactory[m.factory].total++; if (byFactory[m.factory][m.status] != null) byFactory[m.factory][m.status]++;
  }
  return { factories: byFactory, missions: store.all("missions").length };
}
