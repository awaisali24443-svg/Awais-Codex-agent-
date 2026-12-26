// M1 Identity & Secrets Vault — per-cipher random salt v2 (repo fix kept;
// AI Studio static-salt copy NOT adopted). Legacy ciphers still decrypt.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
// ---- vault (global key only; per-factory keys are an INACTIVE phase) -----
// Per-cipher random salt (Helium defect fix 2026-12-26: static salt).
// New format v2.<salt>.<iv>.<tag>.<enc>; legacy 3-part ciphers (static
// salt "beast-factory-vault") still decrypt so existing vault keys migrate
// gracefully — they are re-encrypted in v2 format next time they are saved.
function vaultKey(secret, salt) { return scryptSync(secret, salt, 32); }
export function encryptSecret(plain, secret) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", vaultKey(secret, salt), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v2", salt.toString("base64"), iv.toString("base64"), c.getAuthTag().toString("base64"), enc.toString("base64")].join(".");
}
export function decryptSecret(cipher, secret) {
  const parts = String(cipher).split(".");
  const [salt, iv, tag, enc] = parts[0] === "v2"
    ? parts.slice(1).map((x) => Buffer.from(x, "base64"))
    : ["beast-factory-vault", ...parts.map((x) => Buffer.from(x, "base64"))];
  const d = createDecipheriv("aes-256-gcm", vaultKey(secret, salt), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(enc), d.final()]).toString("utf8");
}
export function resolveApiKey(store, env = process.env) {
  if (env.GEMINI_API_KEY) return { key: env.GEMINI_API_KEY, source: "env" };
  const cipher = store.data.settings.globalKeyCipher;
  if (cipher && env.BEAST_VAULT_SECRET) {
    try { return { key: decryptSecret(cipher, env.BEAST_VAULT_SECRET), source: "vault" }; } catch { return { key: null, source: "vault-error" }; }
  }
  return { key: null, source: "none" };
}


export function accessKeyOk(given, required) {
  if (!required || !given) return false;
  const a = Buffer.from(String(given)), b = Buffer.from(String(required));
  return a.length === b.length && timingSafeEqual(a, b);
}
