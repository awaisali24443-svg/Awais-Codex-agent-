// Shim — real code in modules/whatsapp/backend.js (Helium module layout, owner-merged).
// Contract: named exports only. backend.js has no default export, so
// `export *` loses nothing; consumers must use named imports (a default
// import here would silently be undefined — bugfix3, report L12).
export * from "../modules/whatsapp/backend.js";
