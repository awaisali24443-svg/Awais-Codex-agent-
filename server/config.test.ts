/**
 * Config validation tests — regression guard for the bug-hunt findings in
 * config.ts (C2 NODE_ENV typo / published session secret, H3 Gemini
 * chicken-and-egg, M7 silent readInt fallback, L4 ACCESS_KEY fallback and
 * plaintext API bases).
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import { loadConfig } from './config.js';

const KNOWN_DEFAULT = 'dev-only-insecure-session-secret-change-me';

/** The minimum a production deployment needs to boot. */
const productionEnv = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://u:p@ep-x-pooler.eu-central-1.aws.neon.tech/db?sslmode=require',
  SESSION_SECRET: 'a-production-session-secret-that-is-long-enough',
  MASTER_KEY: 'b'.repeat(64),
  ACCESS_KEY: 'an-access-key-long-enough-to-pass',
  GEMINI_API_KEY: 'gemini-key-for-tests',
  PORT: '10000',
} as NodeJS.ProcessEnv;

function env(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return overrides as NodeJS.ProcessEnv;
}

/** Run loadConfig capturing console.warn lines instead of printing them. */
function loadCapturingWarnings(input: NodeJS.ProcessEnv): {
  config: ReturnType<typeof loadConfig>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.join(' '));
  try {
    return { config: loadConfig(input), warnings };
  } finally {
    console.warn = original;
  }
}

describe('NODE_ENV validation (C2)', () => {
  test('a valid production environment passes', () => {
    const { config } = loadCapturingWarnings({ ...productionEnv });
    assert.equal(config.nodeEnv, 'production');
    assert.equal(config.isProduction, true);
    assert.equal(config.port, 10000);
  });

  for (const typo of ['prod', 'Production', 'PRODUCTION', 'staging', 'dev', 'production ']) {
    // Note: 'production ' is trimmed and therefore valid; keep it out below.
    if (typo === 'production ') continue;
    test(`unrecognised NODE_ENV=${typo} fails the boot`, () => {
      assert.throws(
        () => loadConfig({ ...productionEnv, NODE_ENV: typo }),
        /NODE_ENV must be "development", "test" or "production"/,
      );
    });
  }

  test('a NODE_ENV typo is treated as production for the other guards', () => {
    // Fail closed: the error must also name the production requirements the
    // typo would previously have skipped.
    assert.throws(
      () => loadConfig(env({ NODE_ENV: 'prod' })),
      (err: Error) =>
        /NODE_ENV must be/.test(err.message) &&
        /DATABASE_URL is required in production/.test(err.message) &&
        /SESSION_SECRET must be at least 32/.test(err.message) &&
        /MASTER_KEY is required in production/.test(err.message) &&
        /ACCESS_KEY must be at least 12/.test(err.message),
    );
  });

  test('surrounding whitespace is trimmed, not a typo', () => {
    const { config } = loadCapturingWarnings({ ...productionEnv, NODE_ENV: ' production ' });
    assert.equal(config.isProduction, true);
  });

  test('unset NODE_ENV is a local development run', () => {
    const { config } = loadCapturingWarnings(env({ ENGINE: 'scripted' }));
    assert.equal(config.nodeEnv, 'development');
    assert.equal(config.isProduction, false);
  });
});

describe('session secret (C2)', () => {
  test('production without SESSION_SECRET fails instead of using a default', () => {
    const { SESSION_SECRET: _omitted, ...rest } = productionEnv;
    assert.throws(() => loadConfig(env(rest)), /SESSION_SECRET must be at least 32/);
  });

  test('the published development default is rejected in production', () => {
    assert.throws(
      () => loadConfig({ ...productionEnv, SESSION_SECRET: KNOWN_DEFAULT }),
      /published development default/,
    );
  });

  test('the published development default is rejected in development too', () => {
    assert.throws(
      () => loadConfig(env({ NODE_ENV: 'development', SESSION_SECRET: KNOWN_DEFAULT })),
      /published development default/,
    );
  });

  test('development without SESSION_SECRET gets a random ephemeral secret', () => {
    const first = loadCapturingWarnings(env({ NODE_ENV: 'development', ENGINE: 'scripted' }));
    const second = loadCapturingWarnings(env({ NODE_ENV: 'test', ENGINE: 'scripted' }));
    assert.notEqual(first.config.sessionSecret, KNOWN_DEFAULT);
    assert.ok(first.config.sessionSecret.length >= 32);
    assert.notEqual(first.config.sessionSecret, second.config.sessionSecret);
    assert.ok(first.warnings.some((w) => /ephemeral secret/.test(w)));
  });

  test('a short SESSION_SECRET is rejected in every environment', () => {
    assert.throws(
      () => loadConfig(env({ NODE_ENV: 'test', SESSION_SECRET: 'short' })),
      /SESSION_SECRET is set but shorter than 32/,
    );
  });

  test('an all-zero MASTER_KEY placeholder is rejected', () => {
    assert.throws(
      () => loadConfig({ ...productionEnv, MASTER_KEY: '0'.repeat(64) }),
      /MASTER_KEY must not be all zeros/,
    );
  });
});

describe('Gemini key is not a boot requirement (H3)', () => {
  test('production antigravity boots without an env key, with a warning', () => {
    const { GEMINI_API_KEY: _omitted, ...rest } = productionEnv;
    const { config, warnings } = loadCapturingWarnings(env(rest));
    assert.equal(config.engineName, 'antigravity');
    assert.equal(config.geminiApiKey, '');
    assert.ok(warnings.some((w) => /GEMINI_API_KEY is not set/.test(w)));
  });

  test('scripted engine without a key does not warn about Gemini', () => {
    const { GEMINI_API_KEY: _omitted, ...rest } = productionEnv;
    const { warnings } = loadCapturingWarnings({ ...rest, ENGINE: 'scripted' });
    assert.ok(!warnings.some((w) => /GEMINI_API_KEY/.test(w)));
  });

  test('empty ENGINE= means the default engine', () => {
    const { config } = loadCapturingWarnings({ ...productionEnv, ENGINE: '' });
    assert.equal(config.engineName, 'antigravity');
  });
});

describe('strict numeric fields (M7)', () => {
  for (const bad of ['abc', '0', '65536', '-1', '3.5', '1e3', '0x10', '3000x']) {
    test(`PORT=${bad} is rejected`, () => {
      assert.throws(
        () => loadConfig({ ...productionEnv, PORT: bad }),
        /PORT must be (an integer )?between 1 and 65535/,
      );
    });
  }

  test('valid PORT and empty PORT (default) pass', () => {
    assert.equal(loadCapturingWarnings({ ...productionEnv, PORT: '8080' }).config.port, 8080);
    assert.equal(loadCapturingWarnings({ ...productionEnv, PORT: '' }).config.port, 3000);
  });

  for (const name of ['EVENT_RETENTION_DAYS', 'ARTIFACT_RETENTION_DAYS'] as const) {
    test(`negative ${name} is rejected (would prune everything)`, () => {
      assert.throws(
        () => loadConfig({ ...productionEnv, [name]: '-1' }),
        new RegExp(`${name} must be between 0 and 3650`),
      );
    });
    test(`garbage ${name} is rejected instead of falling back`, () => {
      assert.throws(
        () => loadConfig({ ...productionEnv, [name]: 'soon' }),
        new RegExp(`${name} must be an integer`),
      );
    });
  }

  test('explicit zero retention is allowed', () => {
    const { config } = loadCapturingWarnings({
      ...productionEnv,
      EVENT_RETENTION_DAYS: '0',
      ARTIFACT_RETENTION_DAYS: '0',
    });
    assert.equal(config.eventRetentionDays, 0);
    assert.equal(config.artifactRetentionDays, 0);
  });

  test('negative ANTIGRAVITY_MAX_TOKENS is rejected, not treated as uncapped', () => {
    assert.throws(
      () => loadConfig({ ...productionEnv, ANTIGRAVITY_MAX_TOKENS: '-5' }),
      /ANTIGRAVITY_MAX_TOKENS must be between 0 and 10000000/,
    );
    assert.equal(
      loadCapturingWarnings({ ...productionEnv, ANTIGRAVITY_MAX_TOKENS: '50000' }).config
        .antigravityMaxTokens,
      50000,
    );
    assert.equal(loadCapturingWarnings({ ...productionEnv }).config.antigravityMaxTokens, 0);
  });

  for (const bad of ['lots', '0', '10001', '1.5']) {
    test(`DAILY_RUN_BUDGET=${bad} is rejected`, () => {
      assert.throws(
        () => loadConfig({ ...productionEnv, DAILY_RUN_BUDGET: bad }),
        /DAILY_RUN_BUDGET must be (an integer )?between 1 and 10000/,
      );
    });
  }
});

describe('agent id (M7)', () => {
  test('explicitly blank ANTIGRAVITY_AGENT is rejected', () => {
    assert.throws(
      () => loadConfig({ ...productionEnv, ANTIGRAVITY_AGENT: '' }),
      /ANTIGRAVITY_AGENT must be an agent id/,
    );
    assert.throws(
      () => loadConfig({ ...productionEnv, ANTIGRAVITY_AGENT: '   ' }),
      /ANTIGRAVITY_AGENT must be an agent id/,
    );
  });

  test('an agent id with spaces is rejected', () => {
    assert.throws(
      () => loadConfig({ ...productionEnv, ANTIGRAVITY_AGENT: 'no spaces allowed' }),
      /ANTIGRAVITY_AGENT must be an agent id/,
    );
  });

  test('unset ANTIGRAVITY_AGENT gets the dated default', () => {
    assert.match(
      loadCapturingWarnings({ ...productionEnv }).config.antigravityAgent,
      /^antigravity-preview-\d{2}-\d{4}$/,
    );
  });
});

describe('access key fallback and warnings (L4)', () => {
  test("empty ACCESS_KEY='' does not block the OPERATOR_PASSWORD fallback", () => {
    const { config } = loadCapturingWarnings({
      ...productionEnv,
      ACCESS_KEY: '',
      OPERATOR_PASSWORD: 'legacy-operator-password',
    });
    assert.equal(config.accessKey, 'legacy-operator-password');
    assert.equal(config.authMode, 'key');
  });

  test('whitespace-only ACCESS_KEY also falls back', () => {
    const { config } = loadCapturingWarnings({
      ...productionEnv,
      ACCESS_KEY: '  ',
      OPERATOR_PASSWORD: 'legacy-operator-password',
    });
    assert.equal(config.accessKey, 'legacy-operator-password');
  });

  test('a short access key outside production boots with a warning', () => {
    const { config, warnings } = loadCapturingWarnings(
      env({ NODE_ENV: 'development', ENGINE: 'scripted', ACCESS_KEY: 'short' }),
    );
    assert.equal(config.authMode, 'key');
    assert.ok(warnings.some((w) => /ACCESS_KEY is shorter than 12/.test(w)));
  });

  test('empty AUTH_MODE= means unset (local open-with-warning still works)', () => {
    const { config } = loadCapturingWarnings(
      env({ NODE_ENV: 'development', ENGINE: 'scripted', AUTH_MODE: '' }),
    );
    assert.equal(config.authMode, 'open');
  });
});

describe('API base URL validation (M7/L4)', () => {
  test('https bases pass in production', () => {
    const { config } = loadCapturingWarnings({
      ...productionEnv,
      ANTIGRAVITY_API_BASE: 'https://generativelanguage.googleapis.com/v1beta',
      WHATSAPP_API_BASE: 'https://graph.example.com',
      APP_URL: 'https://app.example.com',
    });
    assert.equal(config.antigravityApiBase, 'https://generativelanguage.googleapis.com/v1beta');
  });

  test('plaintext http API base is a boot error in production', () => {
    assert.throws(
      () => loadConfig({ ...productionEnv, ANTIGRAVITY_API_BASE: 'http://api.example.com' }),
      /ANTIGRAVITY_API_BASE must use https in production/,
    );
    assert.throws(
      () => loadConfig({ ...productionEnv, WHATSAPP_API_BASE: 'http://api.example.com' }),
      /WHATSAPP_API_BASE must use https in production/,
    );
  });

  test('plaintext http to a remote host warns outside production', () => {
    const { config, warnings } = loadCapturingWarnings(
      env({
        NODE_ENV: 'development',
        ENGINE: 'scripted',
        ANTIGRAVITY_API_BASE: 'http://api.example.com',
      }),
    );
    assert.equal(config.antigravityApiBase, 'http://api.example.com');
    assert.ok(warnings.some((w) => /plaintext http/.test(w)));
  });

  test('loopback http fakes are allowed without a warning (tests)', () => {
    const { warnings } = loadCapturingWarnings(
      env({
        NODE_ENV: 'test',
        ENGINE: 'scripted',
        ANTIGRAVITY_API_BASE: 'http://127.0.0.1:9999',
        WHATSAPP_API_BASE: 'http://localhost:9998',
      }),
    );
    assert.ok(!warnings.some((w) => /plaintext http/.test(w)));
  });

  for (const [name, value] of [
    ['ANTIGRAVITY_API_BASE', 'not-a-url'],
    ['ANTIGRAVITY_API_BASE', 'ftp://api.example.com'],
    ['WHATSAPP_API_BASE', 'https://user:pass@api.example.com'],
    ['WHATSAPP_API_BASE', 'https://api.example.com/?token=x'],
    ['APP_URL', 'app.example.com'],
  ] as const) {
    test(`${name}=${value} is rejected`, () => {
      assert.throws(
        () => loadConfig({ ...productionEnv, [name]: value }),
        new RegExp(`${name} must`),
      );
    });
  }
});
