// Identity & Secrets Vault — UI lives in public/app-js/main.js (live controller; ESM cutover deferred by owner review, Helium agreed).
// This descriptor is served at /modules/auth-vault/ui.js for future extraction.
export const UI = { module: "auth-vault", surface: "login + key forms in public/app-js/main.js", controller: "public/app-js/main.js" };
