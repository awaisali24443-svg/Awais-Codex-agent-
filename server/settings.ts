/**
 * Settings and secrets — the two tables that were created and then left empty.
 *
 * Both stores here own one idea: **the environment provides defaults, the
 * database provides overrides, and the running process is the only reader.**
 * There is no second configuration system and no shadow copy — a change made
 * through `/api/settings` is applied to the `AppConfig` object that the rest of
 * the server already reads, so the budget on `/api/budget`, the limit enforced
 * in `accept.ts` and the poller's answer to "how many left today" can never
 * disagree with each other.
 *
 * Secrets are the one thing that cannot be read back out. They are encrypted
 * with `MASTER_KEY` (see crypto.ts), never logged, and never returned by any
 * endpoint — the API will only ever tell you *whether* a value exists, whether
 * it came from the environment or the database, and a short fingerprint so you
 * can confirm you pasted the same key twice.
 *
 * Only names with a consumer are accepted. A general-purpose vault is a nice
 * idea and a great place for credentials to quietly rot; `KNOWN_SECRETS` lists
 * exactly the values something in this server actually reads, and anything else
 * is refused rather than stored.
 */
import type { AppConfig } from './config.js';
import type { Db } from './db.js';
import {
  SecretDecryptionError,
  fingerprintOf,
  isMasterKey,
  openSecret,
  sealSecret,
} from './crypto.js';

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

export const SETTING_KEYS = ['dailyRunBudget', 'antigravityAgent'] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

export type ValidationResult = { ok: true; value: number | string } | { ok: false; message: string };

export interface SettingSpec {
  key: SettingKey;
  label: string;
  description: string;
  /** The environment variable that supplies the default. Shown in the UI. */
  envVar: string;
  /** Where the current value came from. */
  validate(raw: unknown): ValidationResult;
  /** Write the value into the live config the rest of the server reads. */
  apply(config: AppConfig, value: number | string): void;
}

const intInRange = (raw: unknown, min: number, max: number): ValidationResult => {
  // Strict: no truncation (1.9), no exponent/hex forms (1e3, 0x10), and no
  // coercion of booleans/null/objects — a budget typed wrong must be refused,
  // not silently reinterpreted as a different limit.
  let value: number;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw)) return { ok: false, message: 'must be a whole number' };
    value = raw;
  } else if (typeof raw === 'string' && /^[+-]?\d+$/.test(raw.trim())) {
    value = Number(raw.trim());
  } else {
    return { ok: false, message: 'must be a whole number' };
  }
  if (value < min || value > max) return { ok: false, message: `must be between ${min} and ${max}` };
  return { ok: true, value };
};

/**
 * Serializes store mutations. Without it, two overlapping set/remove/clear
 * calls apply to the in-memory cache/config in DB-completion order, which can
 * differ from write order — memory then disagrees with the database (and the
 * WhatsApp poller syncs to a token that is no longer stored).
 */
class MutationQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn, fn);
    // Keep the chain alive after a failure without swallowing it for the caller.
    this.tail = result.catch(() => undefined);
    return result;
  }
}

export const SETTINGS: Record<SettingKey, SettingSpec> = {
  dailyRunBudget: {
    key: 'dailyRunBudget',
    label: 'Daily run budget',
    description:
      // Truthful to accept.ts/budget.ts, which claim only the per-kind bucket:
      // each channel gets this many runs. If a global bucket is added there,
      // restore "across every channel" here.
      'Hard cap on agent runs per day for each channel separately (web, WhatsApp and API ' +
      'each get this many). Takes effect on the next mission — no redeploy.',
    envVar: 'DAILY_RUN_BUDGET',
    validate: (raw) => intInRange(raw, 1, 10_000),
    apply: (config, value) => {
      config.dailyRunBudget = Number(value);
    },
  },
  antigravityAgent: {
    key: 'antigravityAgent',
    label: 'Agent version',
    description:
      'Which managed agent the engine calls, e.g. antigravity-preview-09-2026. ' +
      'The date suffix is updated by the provider, so this needs to be changeable without a deploy.',
    envVar: 'ANTIGRAVITY_AGENT',
    validate: (raw) => {
      if (typeof raw !== 'string') {
        return { ok: false, message: 'must be an agent id like antigravity-preview-09-2026' };
      }
      const value = raw.trim();
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{2,80}$/.test(value)) {
        return { ok: false, message: 'must be an agent id like antigravity-preview-09-2026' };
      }
      return { ok: true, value };
    },
    apply: (config, value) => {
      config.antigravityAgent = String(value);
    },
  },
};

export function isSettingKey(value: unknown): value is SettingKey {
  return typeof value === 'string' && (SETTING_KEYS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// secrets
// ---------------------------------------------------------------------------

export const SECRET_NAMES = ['gemini_api_key', 'whatsapp_token'] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

export interface SecretSpec {
  name: SecretName;
  label: string;
  description: string;
  envVar: string;
  usedBy: string;
}

export const KNOWN_SECRETS: Record<SecretName, SecretSpec> = {
  gemini_api_key: {
    name: 'gemini_api_key',
    label: 'Google AI Studio key',
    description: 'Authorises the Antigravity engine. Without it, every mission fails with auth_failed.',
    envVar: 'GEMINI_API_KEY',
    usedBy: 'server/engine/antigravity.ts',
  },
  whatsapp_token: {
    name: 'whatsapp_token',
    label: 'WhatsApp Agent Platform token',
    description: 'Lets the poller read and answer messages sent to the agent from your phone.',
    envVar: 'WHATSAPP_TOKEN',
    usedBy: 'server/whatsapp/poller.ts',
  },
};

export function isSecretName(value: unknown): value is SecretName {
  return typeof value === 'string' && (SECRET_NAMES as readonly string[]).includes(value);
}

/**
 * Every state a credential can be in. The browser app renders one label per
 * value, so this is a contract: adding a source here without teaching the UI
 * about it would leave a credential displaying as "not set" while it is set.
 * `web-app.test.ts` compares the two lists.
 */
export const SECRET_SOURCES = ['stored', 'environment', 'missing', 'unreadable'] as const;
export type SecretSource = (typeof SECRET_SOURCES)[number];

export interface SecretMetadata {
  name: SecretName;
  label: string;
  description: string;
  envVar: string;
  usedBy: string;
  /**
   * The *effective* source: where the value actually in use comes from. A
   * stored row that cannot be decrypted does not make this 'unreadable' when
   * an environment value is serving — that state is `storedUnreadable` below,
   * so the UI can say "working from environment, stored copy unreadable"
   * instead of claiming the credential is broken while the engine works.
   * 'unreadable' now means: a stored row exists, cannot be opened, and no
   * environment value is covering for it.
   */
  source: SecretSource;
  /** A stored row exists but could not be decrypted (e.g. MASTER_KEY changed). */
  storedUnreadable: boolean;
  /** Short hash of the value, for "did I paste the same key twice". Never the value. */
  fingerprint: string | null;
  updatedAt: string | null;
}

/** Refuse anything that looks like a pasted-with-newlines or absurdly long value. */
const MAX_SECRET_CHARS = 8_192;

export class SecretsStore {
  private cache = new Map<string, string>();
  private unreadable = new Set<string>();
  private updatedAt = new Map<string, string>();
  private readonly fallbacks: Partial<Record<SecretName, string>>;
  private readonly mutations = new MutationQueue();

  constructor(
    private readonly db: Db,
    private readonly masterKey: string,
    /** Environment-provided values, used when nothing is stored. */
    fallbacks: Partial<Record<SecretName, string>>,
  ) {
    // A whitespace-only env value is not a credential; treating it as one
    // reports source 'environment' while every call fails auth.
    this.fallbacks = {};
    for (const name of SECRET_NAMES) {
      const value = fallbacks[name]?.trim();
      if (value) this.fallbacks[name] = value;
    }
  }

  /**
   * Whether secrets can be written at all.
   *
   * A development boot without MASTER_KEY has no usable key — and encrypting
   * with a known placeholder would be worse than refusing, because the value
   * would *look* protected while being readable by anyone. So writes say so.
   */
  get encryptionAvailable(): boolean {
    return isMasterKey(this.masterKey);
  }

  /** Read every stored secret into memory, once, at boot. */
  load(): Promise<{ loaded: number; unreadable: string[]; unknown: string[] }> {
    return this.mutations.run(async () => {
      const rows = await this.db.query<{
        name: string;
        ciphertext: string;
        iv: string;
        tag: string;
        updated_at: string | Date;
      }>('SELECT name, ciphertext, iv, tag, updated_at FROM secrets');

      // Build the replacement state first and swap it in whole: a reload must
      // not leave stale cache/updatedAt entries for rows deleted or made
      // unreadable since the last load, and a failed query leaves the
      // previously working state untouched.
      const cache = new Map<string, string>();
      const unreadable = new Set<string>();
      const updatedAt = new Map<string, string>();
      const unknown: string[] = [];

      for (const row of rows) {
        if (!isSecretName(row.name)) {
          // Only names with a consumer are ever cached or served; a row from
          // a newer version / hand-edited DB is reported, never loaded.
          unknown.push(row.name);
          continue;
        }
        const stamp = isoOrNull(row.updated_at);
        if (stamp) updatedAt.set(row.name, stamp);
        if (!this.encryptionAvailable) {
          // Stored but unopenable without a usable MASTER_KEY — report it
          // rather than pretending nothing is stored.
          unreadable.add(row.name);
          continue;
        }
        try {
          const value = openSecret(this.masterKey, row.name, row);
          if (!value.trim()) throw new SecretDecryptionError(row.name, 'stored value is empty');
          cache.set(row.name, value);
        } catch (err) {
          // Almost always "MASTER_KEY changed". Report it and keep booting: the
          // server is perfectly usable with environment-provided credentials, and
          // refusing to start would turn a wrong key into an outage.
          unreadable.add(row.name);
          const reason = err instanceof SecretDecryptionError ? err.message : String(err);
          console.warn(`[secrets] ${reason}`);
        }
      }
      if (unknown.length > 0) {
        console.warn(`[secrets] ignoring stored rows with unknown names: ${unknown.join(', ')}`);
      }

      this.cache = cache;
      this.unreadable = unreadable;
      this.updatedAt = updatedAt;
      return { loaded: cache.size, unreadable: [...unreadable], unknown };
    });
  }

  get(name: SecretName): string {
    if (this.cache.has(name)) return this.cache.get(name) as string;
    return this.fallbacks[name] ?? '';
  }

  source(name: SecretName): SecretSource {
    if (this.cache.has(name)) return 'stored';
    if (this.fallbacks[name]) return 'environment';
    if (this.unreadable.has(name)) return 'unreadable';
    return 'missing';
  }

  describe(name: SecretName): SecretMetadata {
    const spec = KNOWN_SECRETS[name];
    const value = this.get(name);
    const hasStoredRow = this.cache.has(name) || this.unreadable.has(name);
    return {
      ...spec,
      source: this.source(name),
      storedUnreadable: this.unreadable.has(name),
      // Fingerprint of the effective value; `source` says whose it is, so an
      // environment fingerprint is never presented as the stored row's.
      fingerprint: value ? fingerprintOf(value) : null,
      updatedAt: hasStoredRow ? (this.updatedAt.get(name) ?? null) : null,
    };
  }

  list(): SecretMetadata[] {
    return SECRET_NAMES.map((name) => this.describe(name));
  }

  set(name: SecretName, rawValue: string): Promise<SecretMetadata> {
    return this.mutations.run(async () => {
      if (!isSecretName(name)) throw new SecretValueError(`unknown secret: ${String(name)}`);
      if (!this.encryptionAvailable) {
        throw new SecretsUnavailableError(
          'Storing secrets needs MASTER_KEY (64 hex characters — `openssl rand -hex 32`). ' +
            'Set it in the environment, restart, and try again.',
        );
      }
      if (typeof rawValue !== 'string') throw new SecretValueError('value must be a string');

      const value = rawValue.trim();
      if (!value) throw new SecretValueError('value must not be empty');
      if (value.length > MAX_SECRET_CHARS) {
        throw new SecretValueError(`value is ${value.length} characters; the limit is ${MAX_SECRET_CHARS}`);
      }
      // Leading/trailing whitespace is copy-paste debris (trimmed above);
      // control characters *inside* the value mean a multi-line paste, which
      // would later break Authorization headers — refuse it here, loudly.
      if (/[\u0000-\u001f\u007f]/.test(value)) {
        throw new SecretValueError('value must be a single line with no control characters');
      }

      const sealed = sealSecret(this.masterKey, name, value);
      const rows = await this.db.query<{ updated_at: string | Date }>(
        `INSERT INTO secrets (name, ciphertext, iv, tag)
              VALUES ($1, $2, $3, $4)
         ON CONFLICT (name) DO UPDATE
                SET ciphertext = EXCLUDED.ciphertext,
                    iv = EXCLUDED.iv,
                    tag = EXCLUDED.tag,
                    updated_at = now()
          RETURNING updated_at`,
        [name, sealed.ciphertext, sealed.iv, sealed.tag],
      );

      this.cache.set(name, value);
      this.unreadable.delete(name);
      const stamp = rows[0]?.updated_at ? isoOrNull(rows[0].updated_at) : null;
      if (stamp) this.updatedAt.set(name, stamp);
      else this.updatedAt.delete(name);

      // The value itself never reaches a log line — only which credential changed.
      console.log(`[secrets] ${name} updated (stored, encrypted)`);
      return this.describe(name);
    });
  }

  /** Remove the stored copy. An environment variable, if set, takes over again. */
  remove(name: SecretName): Promise<{ removed: boolean; source: SecretSource }> {
    return this.mutations.run(async () => {
      if (!isSecretName(name)) throw new SecretValueError(`unknown secret: ${String(name)}`);
      const rows = await this.db.query<{ name: string }>(
        'DELETE FROM secrets WHERE name = $1 RETURNING name',
        [name],
      );
      this.cache.delete(name);
      this.unreadable.delete(name);
      this.updatedAt.delete(name);

      const removed = rows.length > 0;
      if (removed) console.log(`[secrets] ${name} removed (falls back to ${KNOWN_SECRETS[name].envVar})`);
      return { removed, source: this.source(name) };
    });
  }
}

function isoOrNull(value: string | Date): string | null {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export class SecretsUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretsUnavailableError';
  }
}

export class SecretValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretValueError';
  }
}

/**
 * Build both stores from the pieces that are always at hand.
 *
 * The environment values that seeded `config` become the fallbacks, so the
 * store is never the *only* place a credential can live — an environment
 * variable keeps working with nothing in the database, which is what makes this
 * an upgrade rather than a migration.
 *
 * Constructing is not loading: call `settings.load()` and `secrets.load()` to
 * apply what is in the database. The boot sequence does; tests that only need
 * the environment values can skip it.
 */
export function createStores(db: Db, config: AppConfig): {
  settings: SettingsStore;
  secrets: SecretsStore;
} {
  return {
    settings: new SettingsStore(db, config),
    secrets: new SecretsStore(db, config.masterKey, {
      gemini_api_key: config.geminiApiKey,
      whatsapp_token: config.whatsappToken,
    }),
  };
}

// ---------------------------------------------------------------------------
// settings store
// ---------------------------------------------------------------------------

interface SettingRow {
  key: string;
  value: unknown;
}

export class SettingsStore {
  /** What the environment asked for, so clearing a setting restores it. */
  private readonly defaults = new Map<SettingKey, number | string>();
  private readonly stored = new Map<SettingKey, number | string>();
  private readonly mutations = new MutationQueue();

  constructor(
    private readonly db: Db,
    private readonly config: AppConfig,
  ) {
    for (const key of SETTING_KEYS) {
      this.defaults.set(key, key === 'dailyRunBudget' ? config.dailyRunBudget : config.antigravityAgent);
    }
  }

  /** Read overrides and apply them to the live config. */
  load(): Promise<{ applied: number; rejected: string[] }> {
    return this.mutations.run(async () => {
      const rows = await this.db.query<SettingRow>('SELECT key, value FROM settings');
      const rejected: string[] = [];
      const stored = new Map<SettingKey, number | string>();

      for (const row of rows) {
        if (!isSettingKey(row.key)) {
          // A row from a newer version (or a hand-edited database). Leave it in
          // place — deleting other people's data because we do not recognise it
          // is not a decision a settings loader should make.
          rejected.push(row.key);
          continue;
        }
        const spec = SETTINGS[row.key];
        const parsed = spec.validate(parseJsonValue(row.value));
        if (!parsed.ok) {
          rejected.push(`${row.key} (${parsed.message})`);
          continue;
        }
        stored.set(row.key, parsed.value);
      }

      // Reset to environment defaults before applying: an override deleted or
      // invalidated externally since the last load must stop applying, not
      // linger in config while source() reports 'environment'. Done only
      // after the query succeeds, so a DB failure keeps the working config.
      this.stored.clear();
      for (const key of SETTING_KEYS) {
        SETTINGS[key].apply(this.config, this.defaults.get(key) as number | string);
      }
      for (const [key, value] of stored) {
        this.stored.set(key, value);
        SETTINGS[key].apply(this.config, value);
      }

      return { applied: this.stored.size, rejected };
    });
  }

  get(key: SettingKey): number | string {
    return this.stored.get(key) ?? (this.defaults.get(key) as number | string);
  }

  source(key: SettingKey): 'stored' | 'environment' {
    return this.stored.has(key) ? 'stored' : 'environment';
  }

  set(key: SettingKey, raw: unknown): Promise<number | string> {
    return this.mutations.run(async () => {
      if (!isSettingKey(key)) throw new SettingValueError(`unknown setting: ${String(key)}`);
      const spec = SETTINGS[key];
      const parsed = spec.validate(raw);
      if (!parsed.ok) throw new SettingValueError(parsed.message);

      await this.db.query(
        `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, JSON.stringify(parsed.value)],
      );

      this.stored.set(key, parsed.value);
      spec.apply(this.config, parsed.value);
      console.log(`[settings] ${key} = ${String(parsed.value)} (applied live)`);
      return parsed.value;
    });
  }

  /** Forget the override; the environment default applies again immediately. */
  clear(key: SettingKey): Promise<number | string> {
    return this.mutations.run(async () => {
      if (!isSettingKey(key)) throw new SettingValueError(`unknown setting: ${String(key)}`);
      await this.db.query('DELETE FROM settings WHERE key = $1', [key]);
      this.stored.delete(key);

      const fallback = this.defaults.get(key) as number | string;
      SETTINGS[key].apply(this.config, fallback);
      return fallback;
    });
  }

  list(): Array<{
    key: SettingKey;
    label: string;
    description: string;
    envVar: string;
    value: number | string;
    defaultValue: number | string;
    source: 'stored' | 'environment';
  }> {
    return SETTING_KEYS.map((key) => ({
      key,
      label: SETTINGS[key].label,
      description: SETTINGS[key].description,
      envVar: SETTINGS[key].envVar,
      value: this.get(key),
      defaultValue: this.defaults.get(key) as number | string,
      source: this.source(key),
    }));
  }
}

export class SettingValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SettingValueError';
  }
}

/**
 * `jsonb` comes back parsed from both drivers, but a value written as a JSON
 * string by hand (or by an older tool) arrives as text — accept both.
 */
function parseJsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
