// Shim — real code in modules/storage/backend.js (Helium module layout, owner-merged)
// Named exports only: the target module has no default export, so a
// default import fails loudly at link time (never silently undefined).
// db.js and pg-store.js are intentional aliases of the same storage
// module (JSON Store + Postgres store live together there).
export * from "../modules/storage/backend.js";
