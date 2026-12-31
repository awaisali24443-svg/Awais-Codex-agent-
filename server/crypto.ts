/**
 * Encryption for the `secrets` table.
 *
 * AES-256-GCM, with the *name* of the secret bound in as associated data. That
 * last part is the whole reason this is a module rather than five lines in the
 * route handler: without it, an attacker (or a bug) could copy the ciphertext of
 * `gemini_api_key` into the `whatsapp_token` row and the decryption would still
 * succeed — the store would happily hand one credential to the other consumer.
 * Binding the name makes a swapped row fail authentication.
 *
 * Shapes match the columns the schema already had: base64 ciphertext, base64 IV,
 * base64 tag. Nothing here knows about HTTP, the database, or the settings UI.
 *
 * The master key is 32 bytes of hex (`openssl rand -hex 32`). It is the one
 * value that cannot live in the database — losing it loses every stored secret,
 * which is why `openSecret` failures are reported as "the key changed" rather
 * than as a corruption, and why the store treats them as an empty value instead
 * of crashing a boot.
 */
import crypto from 'node:crypto';

/** Domain separator, so a ciphertext from another feature cannot be replayed here. */
const AAD_PREFIX = 'awais-codex:secret:';

export const MASTER_KEY_BYTES = 32;
const IV_BYTES = 12;
/** Full-length GCM tag. Anything shorter is a weakened authentication check. */
const TAG_BYTES = 16;

/** 64 hex characters — the only shape `loadConfig` accepts. */
export function isMasterKey(value: string): boolean {
  return typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value.trim());
}

export interface SealedSecret {
  ciphertext: string;
  iv: string;
  tag: string;
}

export class SecretDecryptionError extends Error {
  constructor(readonly secretName: string, cause?: unknown) {
    super(
      `Could not decrypt the stored secret "${secretName}". ` +
        'This normally means MASTER_KEY changed since it was saved. ' +
        'Re-enter the value (or restore the old MASTER_KEY) to fix it.',
    );
    this.name = 'SecretDecryptionError';
    this.cause = cause;
  }
}

function keyFrom(masterKeyHex: string): Buffer {
  const hex = typeof masterKeyHex === 'string' ? masterKeyHex.trim() : '';
  if (!isMasterKey(hex)) {
    throw new Error('MASTER_KEY must be 64 hex characters — e.g. `openssl rand -hex 32`');
  }
  return Buffer.from(hex, 'hex');
}

function associatedData(secretName: string): Buffer {
  return Buffer.from(`${AAD_PREFIX}${secretName}`, 'utf-8');
}

export function sealSecret(masterKeyHex: string, secretName: string, plaintext: string): SealedSecret {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFrom(masterKeyHex), iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(associatedData(secretName));

  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf-8'), cipher.final()]);

  return {
    ciphertext: ciphertext.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

/**
 * Strict base64: `Buffer.from(value, 'base64')` silently ignores characters
 * outside the alphabet and tolerates missing padding, so a tampered or
 * truncated database row would decode to *something* instead of failing.
 * Require the canonical encoding `sealSecret` writes (round-trip equality).
 */
function decodeBase64Strict(value: string, field: string): Buffer {
  if (
    typeof value !== 'string' ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new Error(`stored secret has a malformed ${field} (not canonical base64)`);
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) {
    throw new Error(`stored secret has a malformed ${field} (not canonical base64)`);
  }
  return decoded;
}

export function openSecret(masterKeyHex: string, secretName: string, sealed: SealedSecret): string {
  // A malformed master key is a configuration error, not a decryption
  // failure — surface it as itself instead of "the key changed".
  const key = keyFrom(masterKeyHex);
  try {
    const iv = decodeBase64Strict(sealed.iv, 'iv');
    const tag = decodeBase64Strict(sealed.tag, 'tag');
    const ciphertext = decodeBase64Strict(sealed.ciphertext, 'ciphertext');
    // Never let a stored row choose weaker parameters than sealSecret wrote:
    // a truncated tag is a truncated authentication check, and a non-12-byte
    // IV is not a shape this module ever produces.
    if (iv.length !== IV_BYTES) {
      throw new Error(`stored secret has a ${iv.length}-byte iv; expected ${IV_BYTES}`);
    }
    if (tag.length !== TAG_BYTES) {
      throw new Error(`stored secret has a ${tag.length}-byte tag; expected ${TAG_BYTES}`);
    }

    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(associatedData(secretName));
    decipher.setAuthTag(tag);

    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf-8');
  } catch (err) {
    throw new SecretDecryptionError(secretName, err);
  }
}

/**
 * Fallback HMAC key for fingerprints when no master key is available to the
 * caller. Random per process and never persisted or exposed, so a leaked
 * fingerprint cannot be checked against guessed values offline. The trade-off
 * is that unkeyed fingerprints change across restarts; callers that hold the
 * master key should pass it (see below) for a stable label.
 */
const PROCESS_FINGERPRINT_KEY = crypto.randomBytes(32);

/**
 * A short, non-reversible label for a stored value ("a1b2c3d4e5f6").
 *
 * Its purpose is to answer "is the key I just pasted the same one that is
 * already in there?" without ever sending the value back to a browser.
 *
 * This is a truncated HMAC-SHA-256, *not* a plain hash: an unsalted SHA-256
 * of a low-entropy secret is an offline guessing oracle for anyone who sees
 * the fingerprint. Pass `masterKeyHex` where the caller has it — the HMAC key
 * is then derived from the master key under its own domain separator, so the
 * label is stable across restarts and still unguessable without the master
 * key. Without it (or with an empty string, e.g. no MASTER_KEY configured),
 * a per-process random key is used and the label is stable only for the
 * life of the process. A non-empty but malformed master key throws rather
 * than silently downgrading.
 */
export function fingerprintOf(plaintext: string, masterKeyHex?: string): string {
  let hmacKey = PROCESS_FINGERPRINT_KEY;
  if (typeof masterKeyHex === 'string' && masterKeyHex.trim() !== '') {
    hmacKey = crypto
      .createHmac('sha256', keyFrom(masterKeyHex))
      .update('awais-codex:fingerprint-key:v1', 'utf-8')
      .digest();
  }
  return crypto
    .createHmac('sha256', hmacKey)
    .update(`awais-codex:fingerprint:v1\0${plaintext}`, 'utf-8')
    .digest('hex')
    .slice(0, 12);
}

/**
 * Masked display form for logs. Never used for storage — a secret is either
 * encrypted or absent, never truncated-then-kept.
 *
 * Deliberately reveals nothing: no prefix, no suffix, no length. The old
 * `abcd…yz (16 chars)` form, printed next to a fingerprint, narrowed an
 * attacker's guess space for low-entropy secrets for no operational gain —
 * `fingerprintOf` already answers "which value is this?".
 */
export function maskSecret(plaintext: string): string {
  void plaintext;
  return '****';
}
