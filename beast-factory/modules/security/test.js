// Security — tests (run: node --test modules/security/test.js; not yet in
// the package.json suite glob, which is outside this module's ownership).
import { test } from "node:test";
import assert from "node:assert/strict";
import { redactSecrets, createRateLimiter } from "./backend.js";

const BASIC = Buffer.from("alice:s3cret-password").toString("base64");

test("redact: Authorization Basic/Bearer credentials, not just the scheme word", () => {
  for (const input of [
    `Authorization: Basic ${BASIC}`,
    `authorization: basic ${BASIC} retrying`,
    `proxy-authorization: Basic ${BASIC}`,
    `{"authorization":"Basic ${BASIC}","token_type":"Bearer"}`,
    `Authorization: Bearer abc.def-123_xyz`,
    `Authorization: Token abc123tokenvalue`,
  ]) {
    const out = redactSecrets(input);
    assert.ok(!out.includes(BASIC), `basic credential leaked: ${out}`);
    assert.ok(!out.includes("abc.def-123_xyz") && !out.includes("abc123tokenvalue"), `token leaked: ${out}`);
    assert.match(out, /\[redacted\]/);
  }
  // Trailing log context after a header survives.
  assert.ok(redactSecrets(`Authorization: Basic ${BASIC}, retrying`).includes("retrying"));
  // Digest proof params redacted, username segment eaten by header rule.
  const digest = redactSecrets(`Authorization: Digest username="alice", response="9f8e7d6c5b", nonce="abc123nonce"`);
  assert.ok(!digest.includes("9f8e7d6c5b") && !digest.includes("abc123nonce"), digest);
});

test("redact: Cookie / Set-Cookie in header, JSON, array, JS-object and assignment forms", () => {
  const cases = [
    "Cookie: session=abc123session; theme=dark\nnext line ok",
    "Set-Cookie: session=abc123session; HttpOnly; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT",
    JSON.stringify({ cookie: "session=abc123session; theme=dark", ok: true }),
    JSON.stringify({ "set-cookie": ["session=abc123session; HttpOnly", "other=zzz999"], ok: true }),
    "{ cookie: 'session=abc123session; theme=dark' }",
    "cookie=theme=dark; session=abc123session",
  ];
  for (const input of cases) {
    const out = redactSecrets(input);
    assert.ok(!out.includes("abc123session"), `cookie leaked: ${out}`);
    assert.ok(!out.includes("zzz999"), `cookie leaked: ${out}`);
  }
  assert.ok(redactSecrets(cases[0]).includes("next line ok"), "following line preserved");
  assert.equal(JSON.parse(redactSecrets(cases[2])).ok, true, "JSON stays parseable");
  assert.equal(JSON.parse(redactSecrets(cases[3])).ok, true, "JSON array form stays parseable");
});

test("redact: PEM private keys, terminated, truncated and JSON-escaped", () => {
  const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCfakefakefake";
  const pem = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
  assert.ok(!redactSecrets(`key:\n${pem}\ndone`).includes(body));
  assert.ok(redactSecrets(`key:\n${pem}\ndone`).includes("done"));
  const truncated = `-----BEGIN OPENSSH PRIVATE KEY-----\n${body}\n${body}`;
  assert.ok(!redactSecrets(truncated).includes(body), "truncated PEM leaked");
  const json = JSON.stringify({ private_key: pem, name: "keep-me" });
  const out = redactSecrets(json);
  assert.ok(!out.includes(body), out);
  assert.equal(JSON.parse(out).name, "keep-me", "JSON stays parseable, other fields kept");
  // Certificates are public: untouched.
  const cert = `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`;
  assert.equal(redactSecrets(cert), cert);
});

test("redact: common token formats (Meta/WhatsApp EAA, AWS, Stripe, Slack, Google, GitLab)", () => {
  const secrets = [
    "EAA" + "x".repeat(60), // WhatsApp / Meta
    "AKIA" + "A1".repeat(8), // AWS access key id (20 chars)
    "sk_live_" + "a".repeat(24), "rk_test_" + "b".repeat(24), "whsec_" + "c".repeat(24),
    "xoxb-1234567890-abcdefghij",
    "ya29." + "d".repeat(30), "GOCSPX-" + "e".repeat(20),
    "glpat-" + "f".repeat(20), "npm_" + "g".repeat(36),
    "SG." + "h".repeat(22) + "." + "i".repeat(43),
  ];
  for (const secret of secrets) {
    const out = redactSecrets(`failed with ${secret} oops`);
    assert.ok(!out.includes(secret), `leaked ${secret.slice(0, 12)}…: ${out}`);
    assert.ok(out.includes("oops"), "surrounding text preserved");
  }
});

test("redact: generic key= / sig=, URL userinfo, bounded Postgres URL", () => {
  assert.ok(!redactSecrets("GET /v1?key=AIzaSyFakeFakeFake123&page=2").includes("AIzaSy"));
  assert.ok(redactSecrets("GET /v1?key=longsecretvalue1&page=2").includes("page=2"));
  assert.ok(!redactSecrets("https://files.example/x?sig=abcdef123456&dl=1").includes("abcdef123456"));
  const url = redactSecrets("fetch https://alice:s3cret-password@api.example.com/v1 failed");
  assert.ok(!url.includes("s3cret-password") && url.includes("api.example.com"), url);
  // Postgres URL must not eat following JSON fields (bounded charset).
  const json = redactSecrets(JSON.stringify({ url: "postgres://u:p@host/db", name: "keep-me" }));
  assert.equal(JSON.parse(json).name, "keep-me", json);
  assert.ok(!json.includes("postgres://"), json);
});

test("redact: ordinary text and non-secret fields untouched", () => {
  assert.equal(redactSecrets("normal text 503 high demand"), "normal text 503 high demand");
  assert.equal(redactSecrets("the cookie recipe uses basic ingredients"), "the cookie recipe uses basic ingredients");
  const out = redactSecrets(JSON.stringify({ token_type: "Bearer", key: "name-field", name: "normal-name" }));
  assert.ok(out.includes('"token_type":"Bearer"') && out.includes("normal-name"), out);
  assert.equal(redactSecrets(null), "");
  assert.equal(redactSecrets(new Error("boom")), "boom");
});

test("rate limiter: key flooding cannot evict a drained victim bucket", () => {
  let t = 0;
  const lim = createRateLimiter({ capacity: 1, windowMs: 60_000, now: () => t, maxKeys: 3 });
  assert.equal(lim.take("victim").ok, true); // victim drained
  assert.equal(lim.take("a").ok, true);
  assert.equal(lim.take("b").ok, true); // table full, all drained
  // Flood of fresh keys: refused, victim bucket NOT evicted/reset.
  for (let i = 0; i < 20; i++) assert.equal(lim.take(`flood-${i}`).ok, false);
  assert.equal(lim.take("victim").ok, false, "victim allowance must not reset");
  // After the window, buckets refill and new keys are admitted again.
  t += 60_000;
  assert.equal(lim.take("fresh").ok, true);
  assert.equal(lim.take("victim").ok, true);
});

test("rate limiter: fully-refilled buckets are evictable; clock skew grants nothing", () => {
  let t = 0;
  const lim = createRateLimiter({ capacity: 2, windowMs: 60_000, now: () => t, maxKeys: 2 });
  assert.equal(lim.take("idle").ok, true); // 1 left
  assert.equal(lim.take("busy").ok, true);
  assert.equal(lim.take("busy").ok, true); // busy drained
  t += 30_000; // idle refills to full, busy back to 1
  assert.equal(lim.take("new").ok, true, "full bucket evicted to admit new key");
  assert.equal(lim.take("busy").ok, true, "busy bucket survived eviction");
  assert.equal(lim.take("busy").ok, false);
  t -= 10_000; // clock goes backwards: no negative refill, no crash
  assert.equal(lim.take("busy").ok, false);
});
