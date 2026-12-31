// Shim — real code in modules/pipeline/backend.js (Helium module layout, owner-merged)
// Named exports only: the target module has no default export, so a
// default import fails loudly at link time (never silently undefined).
export * from "../modules/pipeline/backend.js";
