/**
 * Crypto tests — regression coverage for bug-report finding M23
 * (bugs-1-server.md #61): `openSecret` must not accept truncated GCM tags or
 * odd IV lengths from the database, fingerprints must not be an unsalted-hash
 * guessing oracle, and masks must not reveal prefix/suffix/length.
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  SecretDecryptionError,
  fingerprintOf,
  isMasterKey,
  maskSecret,
  openSecret,
  sealSecret,
} from './crypto.js';

const MASTER_KEY = 'a1b2c3d4'.repeat(8); // 64 hex characters
const OTHER_KEY = 'f0e1d2c3'.repeat(8);

describe('sealSecret / openSecret', () => {
  test('round-trips, including empty and non-ASCII plaintext', () => {
    for (const value of ['super-secret-value', '', 'tökén-🔑-值']) {
      const sealed = sealSecret(MASTER_KEY, 'gemini_api_key', value);
      assert.equal(openSecret(MASTER_KEY, 'gemini_api_key', sealed), value);
    }
  });

  test('writes a 12-byte IV and a full 16-byte tag', () => {
    const sealed = sealSecret(MASTER_KEY, 'gemini_api_key', 'value');
    assert.equal(Buffer.from(sealed.iv, 'base64').length, 12);
    assert.equal(Buffer.from(sealed.tag, 'base64').length, 16);
  });

  test('rejects a truncated tag, even a genuine prefix of the real tag', () => {
    const sealed = sealSecret(MASTER_KEY, 'gemini_api_key', 'value');
    const tag = Buffer.from(sealed.tag, 'base64');
    for (const length of [4, 8, 12, 15]) {
      assert.throws(
        () =>
          openSecret(MASTER_KEY, 'gemini_api_key', {
            ...sealed,
            tag: tag.subarray(0, length).toString('base64'),
          }),
        SecretDecryptionError,
        `tag truncated to ${length} bytes must be refused`,
      );
    }
  });

  test('rejects an over-long tag and odd IV lengths', () => {
    const sealed = sealSecret(MASTER_KEY, 'gemini_api_key', 'value');
    const tag = Buffer.from(sealed.tag, 'base64');
    assert.throws(
      () =>
        openSecret(MASTER_KEY, 'gemini_api_key', {
          ...sealed,
          tag: Buffer.concat([tag, Buffer.from([0])]).toString('base64'),
        }),
      SecretDecryptionError,
    );
    for (const length of [0, 8, 11, 13, 16, 32]) {
      assert.throws(
        () =>
          openSecret(MASTER_KEY, 'gemini_api_key', {
            ...sealed,
            iv: crypto.randomBytes(length).toString('base64'),
          }),
        SecretDecryptionError,
        `iv of ${length} bytes must be refused`,
      );
    }
  });

  test('rejects non-canonical base64 instead of silently ignoring junk', () => {
    const sealed = sealSecret(MASTER_KEY, 'gemini_api_key', 'value');
    const bad = [
      { ...sealed, tag: sealed.tag.replace(/=+$/, '') }, // missing padding
      { ...sealed, iv: `${sealed.iv.slice(0, -2)}!!` }, // junk characters
      { ...sealed, ciphertext: `${sealed.ciphertext}\n` }, // trailing whitespace
      { ...sealed, ciphertext: 'not base64 at all!' },
      { ...sealed, tag: '' },
      { ...sealed, iv: '' },
    ];
    for (const row of bad) {
      assert.throws(() => openSecret(MASTER_KEY, 'gemini_api_key', row), SecretDecryptionError);
    }
  });

  test('still refuses wrong key, tampered ciphertext/tag, and swapped secret name', () => {
    const sealed = sealSecret(MASTER_KEY, 'gemini_api_key', 'value');
    assert.throws(() => openSecret(OTHER_KEY, 'gemini_api_key', sealed), SecretDecryptionError);
    assert.throws(() => openSecret(MASTER_KEY, 'whatsapp_token', sealed), SecretDecryptionError);

    const ciphertext = Buffer.from(sealed.ciphertext, 'base64');
    ciphertext[0] ^= 0x01;
    assert.throws(
      () =>
        openSecret(MASTER_KEY, 'gemini_api_key', {
          ...sealed,
          ciphertext: ciphertext.toString('base64'),
        }),
      SecretDecryptionError,
    );
  });

  test('a malformed master key is a config error, not a decryption error', () => {
    const sealed = sealSecret(MASTER_KEY, 'gemini_api_key', 'value');
    for (const badKey of ['not-hex', '', MASTER_KEY.slice(0, 63)]) {
      assert.throws(
        () => openSecret(badKey, 'gemini_api_key', sealed),
        (err: Error) =>
          !(err instanceof SecretDecryptionError) && /64 hex characters/.test(err.message),
      );
      assert.throws(() => sealSecret(badKey, 'gemini_api_key', 'x'), /64 hex characters/);
    }
    assert.equal(isMasterKey(MASTER_KEY), true);
    assert.equal(isMasterKey(` ${MASTER_KEY} `), true);
    assert.equal(isMasterKey(''), false);
  });
});

describe('fingerprintOf', () => {
  const plainSha = (value: string) =>
    crypto.createHash('sha256').update(value, 'utf-8').digest('hex').slice(0, 12);

  test('is stable, short, and value-sensitive', () => {
    assert.match(fingerprintOf('some-secret'), /^[0-9a-f]{12}$/);
    assert.equal(fingerprintOf('some-secret'), fingerprintOf('some-secret'));
    assert.notEqual(fingerprintOf('some-secret'), fingerprintOf('other-secret'));
  });

  test('is not an unsalted SHA-256 an attacker can reproduce offline', () => {
    assert.notEqual(fingerprintOf('hunter2'), plainSha('hunter2'));
    assert.notEqual(fingerprintOf('hunter2', MASTER_KEY), plainSha('hunter2'));
  });

  test('keyed fingerprints are stable per master key and differ across keys', () => {
    assert.equal(fingerprintOf('hunter2', MASTER_KEY), fingerprintOf('hunter2', MASTER_KEY));
    assert.notEqual(fingerprintOf('hunter2', MASTER_KEY), fingerprintOf('hunter2', OTHER_KEY));
    assert.notEqual(fingerprintOf('hunter2', MASTER_KEY), fingerprintOf('hunter2'));
  });

  test('empty master key means "none available"; malformed throws', () => {
    assert.equal(fingerprintOf('hunter2', ''), fingerprintOf('hunter2'));
    assert.throws(() => fingerprintOf('hunter2', 'not-hex'), /64 hex characters/);
  });
});

describe('maskSecret', () => {
  test('reveals no prefix, suffix, or length at any size', () => {
    for (const value of ['', 'a', 'short', 'abcdefghijklmnop', 'x'.repeat(500)]) {
      assert.equal(maskSecret(value), '****');
    }
    assert.equal(maskSecret('abcdefghijklmnop').includes('abcd'), false);
    assert.equal(maskSecret('abcdefghijklmnop').includes('16'), false);
  });
});
