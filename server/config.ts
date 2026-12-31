/**
 * Boot-time environment validation.
 *
 * Fails fast with an actionable message instead of throwing `undefined` deep in
 * a request handler. No dependency: a small typed schema checker.
 *
 * Fail-closed rules (bug hunt C2/H3/M7/L4):
 *  - An unrecognised NODE_ENV is a boot error and is treated as production
 *    while collecting the remaining problems, so a typo (`prod`,
 *    `Production`, `staging`) can never skip the production guards or fall
 *    back to a known session secret.
 *  - There is no published default session secret. Production must supply
 *    one; development/test get a fresh random ephemeral secret per boot.
 *  - Every numeric field is parsed strictly (no silent fallback, truncation,
 *    `1e3`/`0x10`) and range-checked.
 *  - API base URLs are validated; keys are never sent over plaintext http
 *    to a non-loopback host in production.
 */
import { randomBytes } from 'node:crypto';

export interface AppConfig {
  nodeEnv: 'development' | 'test' | 'production';
  isProduction: boolean;
  port: number;

  /** Postgres connection string. Empty -> PGlite (dev/test only). */
  databaseUrl: string;
  /**
   * Key for signing session cookies. In development/test, when SESSION_SECRET
   * is unset this is a random ephemeral value generated at boot (sessions do
   * not survive a restart) — never a known constant from this source file.
   */
  sessionSecret: string;
  /** Master key for AES-256-GCM encryption of stored secrets. */
  masterKey: string;

  /** Google AI Studio key for the Antigravity agent. Optional: the UI can supply one. */
  geminiApiKey: string;
  /** WhatsApp Agent Platform token. Optional: the feature is a limited beta. */
  whatsappToken: string;
  /** Override the WhatsApp Agent Platform base (tests point this at a fake). */
  whatsappApiBase: string;

  /** Which engine executes runs. */
  engineName: 'scripted' | 'antigravity';
  /** Antigravity managed-agent id. Date-stamped, so it must be updatable. */
  antigravityAgent: string;
  /** Override the API base (tests point this at a local fake). */
  antigravityApiBase: string;
  /** Optional hard token ceiling for one interaction. 0 = uncapped. */
  antigravityMaxTokens: number;

  /**
   * What the operator asked for, from POLLER_ENABLED:
   *
   *   'auto' (default) - poll whenever a token is available, from the
   *                      environment or from Settings. Pasting the agent's API
   *                      key is the whole setup step.
   *   'on'             - the same, but a token must be reachable at boot.
   *   'off'            - never poll. Exactly one process may long-poll an
   *                      agent, so this is how a second host stays quiet.
   */
  pollerMode: 'auto' | 'on' | 'off';
  /**
   * Resolved state: whether the poller should be running *now*. Kept up to date
   * by the WhatsApp service as tokens come and go, so it answers "is polling
   * happening" rather than "was a variable set".
   */
  pollerEnabled: boolean;
  /**
   * 'key'  - the API needs a session, obtained once from a ?k= link.
   * 'open' - no check at all. Public internet plus a spendable daily quota.
   */
  authMode: 'key' | 'open';
  /** The secret in the access link. Not a password: nothing ever prompts for it. */
  accessKey: string;
  /** Hard daily cap on agent runs — the free tier allows ~100/day. */
  dailyRunBudget: number;
  /** Days to keep replayable run events (Neon free tier is 0.5 GB). */
  eventRetentionDays: number;
  /** Days to keep artifact files on the ephemeral disk before pruning. */
  artifactRetentionDays: number;

  appUrl: string;
}

class ConfigError extends Error {
  constructor(problems: string[]) {
    super(
      'Invalid environment configuration:\n' +
        problems.map((p) => `  - ${p}`).join('\n') +
        '\n\nSee .env.example for the full list.',
    );
    this.name = 'ConfigError';
  }
}

/**
 * The session secret older versions defaulted to. It is published in this
 * repository's history, so it must never be accepted as a real secret in any
 * environment — anyone could forge a session cookie with it.
 */
const KNOWN_PUBLISHED_SESSION_SECRET = 'dev-only-insecure-session-secret-change-me';

const NODE_ENVS = ['development', 'test', 'production'] as const;

/**
 * Strict integer field: unset/empty -> fallback; anything else must be a
 * plain decimal integer within [min, max]. Garbage (`abc`), floats (`1.9`),
 * exponents (`1e3`) and hex (`0x10`) are boot errors, never silently
 * truncated or replaced with the fallback.
 */
function readInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
  problems: string[],
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) {
    problems.push(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
    return fallback;
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    problems.push(`${name} must be between ${min} and ${max} (got ${trimmed})`);
    return fallback;
  }
  return value;
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
}

/**
 * Validate an optional base/app URL. Returns the trimmed value ('' when
 * unset). A key-bearing API base must be https, except for a loopback fake
 * in development/test; plaintext http to a remote host is a boot error in
 * production and a loud warning elsewhere. Credentials, query strings and
 * fragments in a base URL are rejected: they leak into logs and break the
 * `${base}/path` concatenation callers rely on.
 */
function readUrl(
  env: NodeJS.ProcessEnv,
  name: string,
  isProduction: boolean,
  problems: string[],
  warnings: string[],
): string {
  const value = (env[name] ?? '').trim();
  if (!value) return '';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    problems.push(`${name} must be a valid http(s) URL (got "${value}")`);
    return value;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    problems.push(`${name} must use https (got "${url.protocol}//…")`);
    return value;
  }
  if (url.username || url.password) {
    problems.push(`${name} must not contain credentials`);
  }
  if (url.search || url.hash) {
    problems.push(`${name} must not contain a query string or fragment`);
  }
  if (url.protocol === 'http:' && !isLoopbackHost(url.hostname)) {
    if (isProduction) {
      problems.push(
        `${name} must use https in production — API keys would otherwise be sent in plaintext to ${url.hostname}`,
      );
    } else {
      warnings.push(
        `[config] ${name} uses plaintext http to a non-loopback host (${url.hostname}) — API keys sent there are not encrypted`,
      );
    }
  }
  return value;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const problems: string[] = [];
  const warnings: string[] = [];

  /**
   * NODE_ENV is whitelisted, never cast. Unset/empty means a local run
   * (development); any other unrecognised value — `prod`, `Production`,
   * `staging`, a stray space inside the word — fails the boot and is treated
   * as production while the rest of the checks run, so the error message
   * lists every production requirement the typo would have skipped.
   */
  const nodeEnvRaw = (env.NODE_ENV ?? '').trim();
  let nodeEnv: AppConfig['nodeEnv'];
  if (nodeEnvRaw === '') {
    nodeEnv = 'development';
  } else if ((NODE_ENVS as readonly string[]).includes(nodeEnvRaw)) {
    nodeEnv = nodeEnvRaw as AppConfig['nodeEnv'];
  } else {
    problems.push(
      `NODE_ENV must be "development", "test" or "production" (got "${env.NODE_ENV}") — ` +
        'refusing to guess, because guessing wrong would skip the production safety checks',
    );
    nodeEnv = 'production';
  }
  const isProduction = nodeEnv === 'production';

  const databaseUrl = (env.DATABASE_URL ?? '').trim();
  const sessionSecret = (env.SESSION_SECRET ?? '').trim();
  const masterKey = (env.MASTER_KEY ?? '').trim();

  if (isProduction && !databaseUrl) {
    problems.push(
      'DATABASE_URL is required in production — Render\'s free disk is ephemeral, so SQLite/JSON files lose data on every spin-down',
    );
  }
  if (sessionSecret === KNOWN_PUBLISHED_SESSION_SECRET) {
    problems.push(
      'SESSION_SECRET is set to the old published development default — anyone can forge a ' +
        'session cookie with it. Generate a real one with `openssl rand -base64 48`.',
    );
  } else if (isProduction && sessionSecret.length < 32) {
    problems.push('SESSION_SECRET must be at least 32 characters in production');
  } else if (!isProduction && sessionSecret && sessionSecret.length < 32) {
    problems.push('SESSION_SECRET is set but shorter than 32 characters');
  }
  if (isProduction && !masterKey) {
    problems.push('MASTER_KEY is required in production (encrypts stored API tokens)');
  }
  if (masterKey && !/^[0-9a-fA-F]{64}$/.test(masterKey)) {
    problems.push('MASTER_KEY must be 64 hex characters (32 bytes) — e.g. `openssl rand -hex 32`');
  } else if (masterKey && /^0+$/.test(masterKey)) {
    problems.push(
      'MASTER_KEY must not be all zeros — that is a published placeholder, not a key. ' +
        'Generate one with `openssl rand -hex 32`.',
    );
  }

  // Numeric fields, all strict and range-checked. A negative retention would
  // make the boot prune delete everything; a bad PORT must fail here with a
  // named variable, not as a listen() crash.
  const port = readInt(env, 'PORT', 3000, 1, 65_535, problems);
  const dailyRunBudget = readInt(env, 'DAILY_RUN_BUDGET', 100, 1, 10_000, problems);
  const antigravityMaxTokens = readInt(env, 'ANTIGRAVITY_MAX_TOKENS', 0, 0, 10_000_000, problems);
  const eventRetentionDays = readInt(env, 'EVENT_RETENTION_DAYS', 14, 0, 3650, problems);
  const artifactRetentionDays = readInt(env, 'ARTIFACT_RETENTION_DAYS', 7, 0, 3650, problems);

  /**
   * Polling is opt-*out*, not opt-in. The agent's API key is the only thing the
   * WhatsApp third-party-agent feature asks for: the user generates it in the
   * app (Settings -> Agents -> Chat info -> API key) and pastes it in. Requiring
   * a second environment variable on top of that would be a setup step that
   * exists only in our implementation.
   */
  const pollerRaw = (env.POLLER_ENABLED ?? '').trim().toLowerCase();
  let pollerMode: AppConfig['pollerMode'] = 'auto';
  if (['1', 'true', 'yes', 'on'].includes(pollerRaw)) pollerMode = 'on';
  else if (['0', 'false', 'no', 'off'].includes(pollerRaw)) pollerMode = 'off';
  else if (pollerRaw !== '') {
    problems.push(`POLLER_ENABLED must be true/false (got "${env.POLLER_ENABLED}")`);
  }

  const hasEnvToken = Boolean((env.WHATSAPP_TOKEN ?? '').trim());
  /**
   * A poller with no token would hammer the platform with unauthenticated
   * requests, so this is worth failing over — but "no token in the environment"
   * is not the same as "no token": the encrypted store can hold one, and that
   * store needs MASTER_KEY to exist at all. So the hard failure stays where the
   * answer is knowable here — explicitly requested, and no token reachable from
   * either place. Otherwise the service waits for a key to be stored, and says
   * so on /readyz rather than at 3am.
   */
  if (pollerMode === 'on' && !hasEnvToken && !masterKey) {
    problems.push(
      'POLLER_ENABLED=true but WHATSAPP_TOKEN is empty and MASTER_KEY is not set — ' +
        'the poller would spin. Set WHATSAPP_TOKEN, or set MASTER_KEY and store the ' +
        'agent API key in Settings.',
    );
  }

  // The real engine is the default: silently running the scripted one in
  // production would look like the agent working while nothing real ever ran.
  // An empty ENGINE= (common in copied .env files) means unset, like POLLER_ENABLED.
  const engineRaw = (env.ENGINE ?? '').trim().toLowerCase() || 'antigravity';
  if (engineRaw !== 'scripted' && engineRaw !== 'antigravity') {
    problems.push(`ENGINE must be "scripted" or "antigravity" (got "${engineRaw}")`);
  }

  /**
   * The agent id is date-stamped and required by every real run. An explicitly
   * blank ANTIGRAVITY_AGENT= must not silently become '' (every mission then
   * fails upstream); unset gets the current default. The charset mirrors the
   * Settings validator so env and stored values obey the same rule.
   */
  const antigravityAgentRaw = env.ANTIGRAVITY_AGENT;
  const antigravityAgent =
    antigravityAgentRaw === undefined ? 'antigravity-preview-09-2026' : antigravityAgentRaw.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{2,80}$/.test(antigravityAgent)) {
    problems.push(
      `ANTIGRAVITY_AGENT must be an agent id like antigravity-preview-09-2026 (got "${antigravityAgentRaw ?? ''}")`,
    );
  }

  const geminiApiKey = (env.GEMINI_API_KEY ?? '').trim();
  if (engineRaw === 'antigravity' && !geminiApiKey) {
    /**
     * Not a boot failure, even in production: the designed setup flow is
     * pasting the key into Settings (stored encrypted against MASTER_KEY),
     * and refusing to boot without an env key makes that UI unreachable on a
     * fresh deploy — a chicken-and-egg lockout. Boot, warn loudly, and let
     * missions fail with auth_failed until a key exists in either place.
     */
    warnings.push(
      '[config] GEMINI_API_KEY is not set in the environment — missions will fail until a key ' +
        'is stored in Settings (or GEMINI_API_KEY is set).',
    );
  }

  const authRaw = (env.AUTH_MODE ?? '').trim().toLowerCase() || 'key';
  if (authRaw !== 'key' && authRaw !== 'open') {
    problems.push(`AUTH_MODE must be "key" or "open" (got "${authRaw}")`);
  }
  let authMode: AppConfig['authMode'] = authRaw === 'open' ? 'open' : 'key';

  // ACCESS_KEY is the name that matches what this is now. OPERATOR_PASSWORD is
  // still read so an environment configured earlier keeps working. An empty
  // ACCESS_KEY= counts as unset and must not block the fallback.
  const accessKey = (env.ACCESS_KEY ?? '').trim() || (env.OPERATOR_PASSWORD ?? '').trim();
  if (isProduction && authMode === 'key' && accessKey.length < 12) {
    problems.push(
      'ACCESS_KEY must be at least 12 characters in production — it is the only thing between ' +
        'the public internet and your daily run quota. Generate one with `openssl rand -hex 24`.',
    );
  } else if (!isProduction && authMode === 'key' && accessKey.length > 0 && accessKey.length < 12) {
    warnings.push(
      '[config] ACCESS_KEY is shorter than 12 characters — fine on localhost, but anyone who ' +
        'can reach this URL can guess it. Use at least 12 characters outside local development.',
    );
  }

  /**
   * A key mode with no key is a locked door with no handle.
   *
   * `checkAccessKey` compares against an empty expected value and returns false
   * for everything, so every request is refused and the sign-in screen can
   * never be passed — `npm run dev` serves an app nobody can enter. Production
   * is already covered above; this is the local case, where the honest fix is
   * to open the door *loudly* rather than make someone debug a 401 on their own
   * machine. Asking for key mode explicitly still gets you an error, so this
   * can never quietly downgrade a deployment that meant to be protected.
   */
  if (!isProduction && authMode === 'key' && accessKey.length === 0) {
    if ((env.AUTH_MODE ?? '').trim() !== '') {
      problems.push(
        'AUTH_MODE=key needs ACCESS_KEY — set one, or use AUTH_MODE=open for a local run',
      );
    } else {
      warnings.push(
        '[config] ACCESS_KEY is not set — development is running OPEN. Set ACCESS_KEY to require the ?k= link.',
      );
      authMode = 'open';
    }
  }

  if (authMode === 'open' && !isProduction) {
    warnings.push(
      '[config] AUTH_MODE=open — anyone who finds this URL can run missions and spend the daily quota',
    );
  }

  const whatsappApiBase = readUrl(env, 'WHATSAPP_API_BASE', isProduction, problems, warnings);
  const antigravityApiBase = readUrl(env, 'ANTIGRAVITY_API_BASE', isProduction, problems, warnings);
  const appUrl = readUrl(env, 'APP_URL', isProduction, problems, warnings);

  if (problems.length > 0) throw new ConfigError(problems);

  for (const warning of warnings) console.warn(warning);

  /**
   * No known default secret, in any environment. Production already failed
   * above without a real one; development/test get a fresh random secret per
   * boot so a session cookie can never be forged from this source file. The
   * trade-off is honest: local sessions do not survive a restart unless
   * SESSION_SECRET is set.
   */
  let resolvedSessionSecret = sessionSecret;
  if (!resolvedSessionSecret) {
    resolvedSessionSecret = randomBytes(32).toString('hex');
    console.warn(
      '[config] SESSION_SECRET is not set — using a random ephemeral secret for this boot; ' +
        'sessions will not survive a restart. Set SESSION_SECRET to keep them.',
    );
  }

  return {
    nodeEnv,
    isProduction,
    port,
    databaseUrl,
    sessionSecret: resolvedSessionSecret,
    /**
     * Empty when unset, rather than a placeholder of zeros.
     *
     * A fake key would make `sealSecret` succeed and the `secrets` table look
     * populated while every value in it was readable by anyone holding this
     * source file. An empty key says "encryption is unavailable", which is a
     * state the store can report honestly and the API can refuse writes over.
     */
    masterKey,
    geminiApiKey,
    whatsappToken: (env.WHATSAPP_TOKEN ?? '').trim(),
    whatsappApiBase,
    engineName: engineRaw === 'scripted' ? 'scripted' : 'antigravity',
    antigravityAgent,
    antigravityApiBase,
    antigravityMaxTokens,
    pollerMode,
    // Resolved for real by the WhatsApp service once secrets are loaded; this is
    // the honest answer available at this point: a token is reachable and
    // polling was not switched off.
    pollerEnabled: pollerMode !== 'off' && hasEnvToken,
    authMode,
    accessKey,
    dailyRunBudget,
    eventRetentionDays,
    artifactRetentionDays,
    appUrl,
  };
}
