/**
 * Tests for the verification tool.
 *
 * The tool's whole value is that its answers are trustworthy, so these tests
 * are about the *classification*: a rejected key, a missing agent, an exhausted
 * quota and a blocked network are four different problems with four different
 * fixes, and a checker that reports them as one thing is worse than nothing.
 *
 * The other half is secrecy. The report is designed to be pasted into a chat or
 * an issue, so the last test asserts the obvious: no credential, and no
 * meaningful part of one, ever appears in it.
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  checkAgent,
  checkGeminiKey,
  checkWhatsAppToken,
  formatReport,
  hasFailure,
  identify,
  sanitizeEvidence,
  sanitizeForReport,
  sendWhatsAppTestMessage,
  verdictForEngineError,
  type CheckResult,
} from './verify.js';
import { EngineError } from './engine/types.js';

const KEY = 'AQ.Ab8RN6TESTKEY-do-not-use-0123456789abcdef';
const TOKEN = 'WAAVtesttoken-do-not-use-0123456789abcdefghijklmnop';
// The token check skips polling when POLLER_ENABLED says a poller is live
// locally; tests opt into that explicitly.
delete process.env.POLLER_ENABLED;

/**
 * A fetch that answers with one canned response.
 *
 * 204 has to be sent with no body at all: `Response` refuses a body on a
 * null-body status, and the throw would have been classified as a network
 * failure — which is exactly the kind of wrong answer this tool must not give.
 */
function respond(status: number, body: unknown, headers: Record<string, string> = {}): typeof fetch {
  return async () =>
    new Response(status === 204 ? null : typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers,
    });
}

/** An inbound batch in the shape the platform actually sends. */
function updatesEnvelope(
  messages: Array<Record<string, unknown>>,
  nextOffset = 0,
): Record<string, unknown> {
  return {
    entry: [{ id: 'agent-1', changes: [{ value: { messages, contacts: [{ wa_id: '123' }] } }] }],
    next_offset: nextOffset,
  };
}

/** A fetch that throws the way a blocked network does. */
const blockedFetch: typeof fetch = async () => {
  throw new TypeError('fetch failed');
};

// ---------------------------------------------------------------------------
// the key
// ---------------------------------------------------------------------------

describe('gemini key check', () => {
  test('a working key reports how much it can see', async () => {
    const result = await checkGeminiKey({
      apiKey: KEY,
      fetchImpl: respond(200, { models: [{ name: 'models/gemini-2.5-flash' }, { name: 'models/gemini-2.5-pro' }] }),
    });
    assert.equal(result.verdict, 'ok');
    assert.match(result.summary, /2 models/);
    assert.equal(result.evidence?.status, 200);
  });

  test('a rejected key is reported as auth failure, with the API\'s own words', async () => {
    const result = await checkGeminiKey({
      apiKey: KEY,
      fetchImpl: respond(400, {
        error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' },
      }),
    });
    assert.equal(result.verdict, 'auth_failed');
    assert.match(result.summary, /API key not valid/);
  });

  test('401 and 403 are auth failures too', async () => {
    for (const status of [401, 403]) {
      const result = await checkGeminiKey({ apiKey: KEY, fetchImpl: respond(status, { error: { message: 'nope' } }) });
      assert.equal(result.verdict, 'auth_failed', `status ${status}`);
    }
  });

  test('a 429 is a rate limit, not a bad key', async () => {
    const result = await checkGeminiKey({ apiKey: KEY, fetchImpl: respond(429, { error: { message: 'quota' } }) });
    assert.equal(result.verdict, 'rate_limited');
  });

  test('a blocked network says so instead of blaming the key', async () => {
    const result = await checkGeminiKey({ apiKey: KEY, fetchImpl: blockedFetch });
    assert.equal(result.verdict, 'network');
    assert.match(result.summary, /outbound internet/);
  });

  test('no key at all is a skip, not a failure', async () => {
    const result = await checkGeminiKey({ apiKey: '  ' });
    assert.equal(result.verdict, 'not_configured');
    assert.equal(hasFailure([result]), false);
  });
});

// ---------------------------------------------------------------------------
// the agent
// ---------------------------------------------------------------------------

describe('agent check', () => {
  test('a missing agent is distinguished from a bad key', async () => {
    // The engine turns a 404 on the agent into `agent_unavailable`.
    const result = await checkAgent({
      apiKey: KEY,
      agent: 'antigravity-preview-09-2026',
      fetchImpl: respond(404, { error: { message: 'agent not found' } }),
    });
    assert.equal(result.check, 'agent');
    assert.equal(result.verdict, 'agent_unavailable');
    assert.match(result.summary, /antigravity-preview-09-2026/);
    assert.match(result.summary, /ANTIGRAVITY_AGENT/, 'the fix should be named');
  });

  test('an unauthorised agent call names the key', async () => {
    const result = await checkAgent({ apiKey: KEY, fetchImpl: respond(401, { error: { message: 'bad key' } }) });
    assert.equal(result.verdict, 'auth_failed');
  });

  test('a blocked network is reported as a network problem', async () => {
    const result = await checkAgent({ apiKey: KEY, fetchImpl: blockedFetch });
    assert.equal(result.verdict, 'network');
  });

  test('without a key the agent is skipped rather than attempted', async () => {
    const result = await checkAgent({ apiKey: '' });
    assert.equal(result.verdict, 'not_configured');
  });

  test('every engine failure maps to a distinct verdict', () => {
    assert.equal(verdictForEngineError('auth_failed'), 'auth_failed');
    assert.equal(verdictForEngineError('agent_unavailable'), 'agent_unavailable');
    assert.equal(verdictForEngineError('quota_exceeded'), 'quota_exceeded');
    assert.equal(verdictForEngineError('rate_limited'), 'rate_limited');
    assert.equal(verdictForEngineError('network_error'), 'network');
    assert.equal(verdictForEngineError('idle_timeout'), 'timeout');
    assert.equal(verdictForEngineError('upstream_error'), 'upstream_error');
  });

  test('an EngineError from deep in the engine still classifies', async () => {
    // A 500 mid-stream: the engine raises upstream_error, and the check must not
    // turn that into "the network is down".
    const result = await checkAgent({ apiKey: KEY, fetchImpl: respond(500, 'boom') });
    assert.equal(result.verdict, 'upstream_error');
    assert.ok(result.evidence?.errorType);
    assert.equal(EngineError.name, 'EngineError');
  });
});

// ---------------------------------------------------------------------------
// WhatsApp
// ---------------------------------------------------------------------------

describe('whatsapp token check', () => {
  test('204 means the token is good and the inbox is empty', async () => {
    const result = await checkWhatsAppToken({ token: TOKEN, fetchImpl: respond(204, '') });
    assert.equal(result.verdict, 'ok');
    assert.match(result.summary, /inbox is empty/);
    assert.equal(result.evidence?.status, 204);
  });

  test('200 reports what is waiting without consuming it', async () => {
    const result = await checkWhatsAppToken({
      token: TOKEN,
      fetchImpl: respond(
        200,
        updatesEnvelope([{ id: 'wamid.1', from: 'user:1', type: 'text', text: { body: 'hi' } }], 7),
      ),
    });
    assert.equal(result.verdict, 'ok');
    assert.equal(result.evidence?.pending, 1);
    assert.equal(String(result.evidence?.nextOffset), '7'); // offset may be string-carried
  });
  test('a rejected token tells the user to regenerate it, and where', async () => {
    const result = await checkWhatsAppToken({
      token: TOKEN,
      fetchImpl: respond(401, { error: { message: 'Invalid token', code: 190 } }),
    });
    assert.equal(result.verdict, 'auth_failed');
    assert.match(result.summary, /Settings → Agents/);
  });

  test('a rate limit is not reported as a bad token', async () => {
    const result = await checkWhatsAppToken({
      token: TOKEN,
      fetchImpl: respond(429, { error: { message: 'too many requests' } }, { 'retry-after': '30' }),
    });
    assert.equal(result.verdict, 'rate_limited');
  });

  test('no token is a skip', async () => {
    const result = await checkWhatsAppToken({ token: '' });
    assert.equal(result.verdict, 'not_configured');
  });
});

describe('whatsapp send check', () => {
  test('a delivered message reports its id', async () => {
    const result = await sendWhatsAppTestMessage({
      token: TOKEN,
      fetchImpl: respond(200, { messages: [{ id: 'wamid.out.1' }], contacts: [{ wa_id: '123' }] }),
    });
    assert.equal(result.verdict, 'ok');
    assert.equal(result.evidence?.messageId, 'wamid.out.1');
    assert.equal(result.evidence?.waId, undefined, 'waId is PII and must not be reported');
    assert.match(result.summary, /on your phone/);
  });

  test('409 is reported as a conflict, because the token is not the problem', async () => {
    const result = await checkWhatsAppToken({
      token: TOKEN,
      fetchImpl: respond(409, { error: { message: 'another poller holds this agent' } }),
    });
    assert.equal(result.verdict, 'conflict');
    assert.match(result.summary, /another poller|another process/i);
    assert.match(result.summary, /POLLER_ENABLED=false/);
  });

  test('a refused send points at the token', async () => {
    const result = await sendWhatsAppTestMessage({
      token: TOKEN,
      fetchImpl: respond(403, { error: { message: 'token revoked', code: 190 } }),
    });
    assert.equal(result.verdict, 'auth_failed');
    assert.match(result.summary, /token is not valid/);
  });

  test('a blocked network is a network verdict, not a delivery claim', async () => {
    const result = await sendWhatsAppTestMessage({ token: TOKEN, fetchImpl: blockedFetch });
    assert.equal(result.verdict, 'network');
    assert.equal(result.evidence?.messageId, undefined);
  });
});

// ---------------------------------------------------------------------------
// the report
// ---------------------------------------------------------------------------

describe('the report', () => {
  test('summarises pass, fail and skip', () => {
    const results: CheckResult[] = [
      { check: 'gemini_key', verdict: 'ok', summary: 'fine' },
      { check: 'whatsapp_token', verdict: 'auth_failed', summary: 'bad' },
      { check: 'agent', verdict: 'not_configured', summary: 'skipped' },
    ];
    const report = formatReport(results);
    assert.match(report, /1 passed · 1 failed · 1 skipped/);
    assert.match(report, /\[PASS\] gemini_key/);
    assert.match(report, /\[FAIL\] whatsapp_token/);
    assert.match(report, /\[SKIP\] agent/);
    assert.equal(hasFailure(results), true);
  });

  test('never contains a credential, however it is reported', async () => {
    // Every path that produced evidence, then serialised the way the CLI does.
    const results: CheckResult[] = [
      await checkGeminiKey({ apiKey: KEY, fetchImpl: respond(200, { models: [] }) }),
      await checkGeminiKey({ apiKey: KEY, fetchImpl: respond(400, { error: { message: 'API key not valid' } }) }),
      await checkGeminiKey({ apiKey: KEY, fetchImpl: blockedFetch }),
      await checkAgent({ apiKey: KEY, fetchImpl: respond(401, { error: { message: 'no' } }) }),
      await checkWhatsAppToken({ token: TOKEN, fetchImpl: respond(204, '') }),
      await checkWhatsAppToken({ token: TOKEN, fetchImpl: respond(401, { error: { message: 'no' } }) }),
      await sendWhatsAppTestMessage({ token: TOKEN, fetchImpl: respond(200, { messages: [{ id: 'x' }] }) }),
      await sendWhatsAppTestMessage({ token: TOKEN, fetchImpl: blockedFetch }),
    ];

    const serialized = `${formatReport(results)}\n${JSON.stringify(results)}`;
    assert.equal(serialized.includes(KEY), false, 'the Gemini key leaked into the report');
    assert.equal(serialized.includes(TOKEN), false, 'the WhatsApp token leaked into the report');
    // Fragments long enough to be useful to an attacker must not appear either.
    assert.equal(serialized.includes(KEY.slice(3, 20)), false);
    assert.equal(serialized.includes(TOKEN.slice(4, 20)), false);

    // What it does show is an identity anyone can match against.
    assert.match(identify(KEY), /^[0-9a-f]{12}$/);
    assert.match(serialized, /fingerprint/);
  });
});

// ---------------------------------------------------------------------------
// regressions: header key, timeouts, bounded reads, captive portals, PII
// ---------------------------------------------------------------------------

/** A response whose body drips one chunk then never ends. */
function hangingBodyFetch(firstChunk = '{"models":['): typeof fetch {
  return async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(firstChunk));
          // never close: only the deadline can end this read
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
}

describe('gemini key transport', () => {
  test('key goes in the x-goog-api-key header, never the URL', async () => {
    let seenUrl = '';
    let seenHeaders = new Headers();
    const fetchImpl: typeof fetch = async (input, init) => {
      seenUrl = String(input);
      seenHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({ models: [] }), { status: 200 });
    };
    const result = await checkGeminiKey({ apiKey: KEY, fetchImpl });
    assert.equal(result.verdict, 'ok');
    assert.equal(seenHeaders.get('x-goog-api-key'), KEY);
    assert.equal(seenUrl.includes(KEY), false);
    assert.equal(seenUrl.includes('key='), false);
  });

  test('HTML 200 (captive portal) is not acceptance', async () => {
    const result = await checkGeminiKey({
      apiKey: KEY,
      fetchImpl: respond(200, '<html><body>Sign in to Wi-Fi</body></html>', {
        'content-type': 'text/html',
      }),
    });
    assert.equal(result.verdict, 'upstream_error');
    assert.match(result.summary, /captive portal|proxy/);
  });

  test('JSON 200 without a models array is not acceptance', async () => {
    for (const body of [{}, { models: 'nope' }, { error: { message: 'x' } }]) {
      const result = await checkGeminiKey({ apiKey: KEY, fetchImpl: respond(200, body) });
      assert.equal(result.verdict, 'upstream_error', JSON.stringify(body));
    }
  });

  test('default deadline stays armed through a hanging body', async () => {
    const started = Date.now();
    const result = await checkGeminiKey({ apiKey: KEY, fetchImpl: hangingBodyFetch(), timeoutMs: 50 });
    assert.equal(result.verdict, 'timeout');
    assert.ok(Date.now() - started < 5_000, 'body read must abort at the deadline');
  });

  test('caller abort during body read is a timeout, not a hang', async () => {
    const controller = new AbortController();
    const pending = checkGeminiKey({
      apiKey: KEY,
      fetchImpl: hangingBodyFetch(),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 30);
    assert.equal((await pending).verdict, 'timeout');
  });

  test('oversized body is truncated, not buffered whole', async () => {
    const big = JSON.stringify({ models: [], pad: 'x'.repeat(4_500_000) });
    const result = await checkGeminiKey({ apiKey: KEY, fetchImpl: respond(200, big) });
    // Truncated JSON cannot prove acceptance.
    assert.equal(result.verdict, 'upstream_error');
    assert.equal(result.evidence?.truncated, true);
  });

  test('upstream message echoing the key is scrubbed', async () => {
    const result = await checkGeminiKey({
      apiKey: KEY,
      fetchImpl: respond(400, {
        error: { message: `API key not valid: ${KEY} (see ?key=${KEY})`, status: 'INVALID_ARGUMENT' },
      }),
    });
    assert.equal(result.verdict, 'auth_failed');
    assert.equal(result.summary.includes(KEY), false);
    assert.match(result.summary, /\[redacted\]/);
  });

  test('invalid timeout falls back instead of aborting instantly', async () => {
    const result = await checkGeminiKey({
      apiKey: KEY,
      fetchImpl: respond(200, { models: [{}] }),
      timeoutMs: 0,
    });
    assert.equal(result.verdict, 'ok');
  });
});

describe('agent empty answer', () => {
  test('completed with an empty answer is not ok', async () => {
    const sse = 'data: {"status":"completed","interaction":{"id":"i1","output_text":""}}\n\n';
    const result = await checkAgent({
      apiKey: KEY,
      agent: '   ',
      fetchImpl: async () =>
        new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    });
    assert.equal(result.verdict, 'upstream_error');
    assert.match(result.summary, /empty|without producing an answer/);
    assert.equal(result.evidence?.emptyAnswer, true);
    // Empty agent id defaults instead of being sent as ''.
    assert.equal(result.evidence?.agent, 'antigravity-preview-09-2026');
  });
});

describe('whatsapp poller safety and PII', () => {
  test('local poller: verify does not poll (would replace it)', async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response(null, { status: 204 });
    };
    const result = await checkWhatsAppToken({ token: TOKEN, fetchImpl, localPollerActive: true });
    assert.equal(calls, 0, 'must not touch the poll endpoint');
    assert.equal(result.verdict, 'conflict');
    assert.equal(result.evidence?.skippedPoll, true);
    assert.equal(hasFailure([result]), false, 'conflict is a warning, not a failure');
    assert.match(formatReport([result]), /\[WARN\] whatsapp_token/);
    assert.match(formatReport([result]), /0 failed/);
  });

  test('POLLER_ENABLED=true in env also guards the poll; explicit allow overrides', async () => {
    process.env.POLLER_ENABLED = 'true';
    try {
      const guarded = await checkWhatsAppToken({ token: TOKEN, fetchImpl: respond(204, '') });
      assert.equal(guarded.verdict, 'conflict');
      const forced = await checkWhatsAppToken({
        token: TOKEN,
        fetchImpl: respond(204, ''),
        allowReplacingLocalPoller: true,
      });
      assert.equal(forced.verdict, 'ok');
    } finally {
      delete process.env.POLLER_ENABLED;
    }
  });

  test('409 conflict is a warning: token proven, hasFailure false', async () => {
    const result = await checkWhatsAppToken({
      token: TOKEN,
      fetchImpl: respond(409, { error: { message: 'another poller holds this agent' } }),
    });
    assert.equal(result.verdict, 'conflict');
    assert.equal(hasFailure([result]), false);
    const report = formatReport([result]);
    assert.match(report, /\[WARN\]/);
    assert.match(report, /0 passed · 0 failed · 0 skipped · 1 warning/);
  });

  test('HTML 200 is not an empty inbox', async () => {
    const result = await checkWhatsAppToken({
      token: TOKEN,
      fetchImpl: respond(200, '<html>portal</html>', { 'content-type': 'text/html' }),
    });
    assert.equal(result.verdict, 'upstream_error');
  });

  test('hanging WhatsApp body hits the deadline', async () => {
    const result = await checkWhatsAppToken({
      token: TOKEN,
      fetchImpl: hangingBodyFetch('{"entry":['),
      timeoutMs: 50,
    });
    assert.equal(result.verdict, 'timeout');
  });

  test('oversized WhatsApp body is refused', async () => {
    const big = JSON.stringify({ entry: [], pad: 'x'.repeat(4_500_000) });
    const result = await checkWhatsAppToken({ token: TOKEN, fetchImpl: respond(200, big) });
    assert.equal(result.verdict, 'upstream_error');
    assert.match(result.summary, /oversized/);
  });

  test('send: waId and token never reach summary, evidence or report', async () => {
    const result = await sendWhatsAppTestMessage({
      token: TOKEN,
      fetchImpl: respond(200, {
        messages: [{ id: 'wamid.out.9' }],
        contacts: [{ wa_id: '923001234567' }],
      }),
    });
    assert.equal(result.verdict, 'ok');
    const serialized = `${formatReport([result])}\n${JSON.stringify(result)}`;
    assert.equal(serialized.includes('923001234567'), false);
    assert.equal(serialized.includes(TOKEN), false);
  });

  test('send HTML 200 is not delivery', async () => {
    const result = await sendWhatsAppTestMessage({
      token: TOKEN,
      fetchImpl: respond(200, '<html>portal</html>'),
    });
    assert.equal(result.verdict, 'upstream_error');
  });

  test('upstream error echoing token and waId is scrubbed', async () => {
    const result = await checkWhatsAppToken({
      token: TOKEN,
      fetchImpl: respond(401, {
        error: { message: `bad token ${TOKEN} for wa_id: 923001234567`, code: 190 },
      }),
    });
    assert.equal(result.verdict, 'auth_failed');
    assert.equal(result.summary.includes(TOKEN), false);
    assert.equal(result.summary.includes('923001234567'), false);
  });
});

describe('report sanitization', () => {
  test('externally built results cannot leak secrets or PII through the report', () => {
    const evidence: Record<string, unknown> = {
      waId: '923001234567',
      nested: { apiKey: KEY, note: `call +92 300 1234567 or a@b.example with ${TOKEN}` },
      status: 200,
    };
    evidence.self = evidence; // circular must not throw
    const results = [
      {
        check: 'whatsapp_send',
        verdict: 'ok',
        summary: `sent\n2. [PASS] forged ${KEY}`,
        evidence,
      },
      { check: 'agent', verdict: 'bogus_verdict', summary: '???' },
    ] as unknown as CheckResult[];
    const report = formatReport(results);
    assert.equal(report.includes(KEY), false);
    assert.equal(report.includes(TOKEN), false);
    assert.equal(report.includes('923001234567'), false);
    assert.equal(report.includes('a@b.example'), false);
    assert.match(report, /\[circular\]/);
    assert.match(report, /\[FAIL\] agent/, 'unknown verdict degrades to FAIL');
    assert.equal(hasFailure(results), true);
    // The forged line was flattened into the summary, not a new report entry.
    assert.equal(report.split('\n').filter((l) => /^\d+\. \[/.test(l)).length, 2);
  });

  test('sanitize helpers redact shapes and cap length', () => {
    assert.equal(sanitizeForReport(`key=${KEY}`), 'key=[redacted]');
    assert.equal(sanitizeForReport('user:923001234567'), 'user:[redacted]');
    assert.ok(sanitizeForReport('x'.repeat(2_000)).length <= 501);
    const clean = sanitizeEvidence({ wa_id: '123', ok: 'fine', n: 10n }) as Record<string, unknown>;
    assert.equal(clean.wa_id, '[redacted]');
    assert.equal(clean.ok, 'fine');
    assert.equal(clean.n, '10');
  });
});
