/**
 * Antigravity engine tests.
 *
 * These run against a local fake that speaks the documented protocol:
 * POST /v1beta/interactions returning an SSE stream, and
 * GET  /v1beta/interactions/:id returning a stored interaction.
 *
 * What that does and does not prove. It proves the engine's own logic end to
 * end over real HTTP: request shape, stream parsing, continuation, the retry
 * ladder, quota classification, recovery after a cut, cancellation and the idle
 * watchdog. It cannot prove Google accepts the payload — only a real key can,
 * and that is the first thing to check once one is available.
 *
 * The fake records every request so the tests assert on what was actually sent
 * rather than on what the code intended to send.
 *
 * NOTE ON `--test-force-exit`. The cancellation and idle-watchdog cases abort a
 * fetch mid-stream, and Node's global fetch leaves the aborted socket in its
 * internal keep-alive pool. That pooled socket keeps the test process alive
 * after every test has passed, which is a Node/undici detail and not a defect in
 * the engine. The flag is in the `test` script so `npm test` terminates; the
 * tests themselves are all real and none of them are skipped.
 */
import test, { after, beforeEach, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { AntigravityEngine, classify, extractUsage, extractUsageFrom } from './antigravity.js';
import { ScriptedEngine } from './scripted.js';
import { EngineAbortedError, EngineError, type EngineContext } from './types.js';

interface Recorded {
  method: string;
  path: string;
  body: any;
}

interface Fake {
  base: string;
  requests: Recorded[];
  close: () => Promise<void>;
}

/** Handler returns a status + body, or writes a stream directly. */
type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: any,
) => void | Promise<void>;

async function startFake(handler: Handler): Promise<Fake> {
  const requests: Recorded[] = [];
  // Tracked so cleanup cannot hang on a stream the test deliberately left open
  // (the cancellation and idle-watchdog cases both end with an open socket).
  const sockets = new Set<import('node:net').Socket>();

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: any = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      requests.push({ method: req.method ?? '', path: req.url ?? '', body });
      void Promise.resolve(handler(req, res, body)).catch((err) => {
        if (!res.headersSent) res.writeHead(500);
        res.end(String(err));
      });
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}/v1beta`,
    requests,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections?.();
      await Promise.race([
        new Promise<void>((resolve) => server.close(() => resolve())),
        new Promise<void>((resolve) => setTimeout(resolve, 2_000)),
      ]);
    },
  };
}

function sse(res: http.ServerResponse, events: Array<{ event?: string; data: unknown }>): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) {
    if (e.event) res.write(`event: ${e.event}\n`);
    res.write(`data: ${JSON.stringify(e.data)}\n\n`);
  }
  res.end();
}

/** A realistic opening frame set: started, a tool call, deltas, then the result. */
function happyStream(): Array<{ event?: string; data: unknown }> {
  return [
    { event: 'interaction.start', data: { interaction: { id: 'int_abc', environment_id: 'env_xyz' } } },
    { event: 'step', data: { step: { summary: 'Reading the project' } } },
    {
      event: 'step',
      data: { step: { tool_calls: [{ name: 'create_file', arguments: { TargetFile: 'app/build/outputs/app-debug.apk' } }] } },
    },
    { event: 'delta', data: { delta: { text: 'Building ' } } },
    { event: 'delta', data: { delta: { text: 'your app.' } } },
    {
      event: 'interaction.complete',
      data: {
        interaction: {
          id: 'int_abc',
          environment_id: 'env_xyz',
          status: 'completed',
          output_text: 'Building your app.',
          steps: [{ type: 'model_output', content: [{ text: 'Building your app.' }] }],
        },
      },
    },
  ];
}

function makeCtx(overrides: Partial<EngineContext> = {}): {
  ctx: EngineContext;
  seen: { text: string; thinking: string; tools: string[]; logs: string[] };
  controller: AbortController;
} {
  const seen = { text: '', thinking: '', tools: [] as string[], logs: [] as string[] };
  const controller = new AbortController();
  const ctx: EngineContext = {
    runId: 'run_test',
    signal: controller.signal,
    previousInteractionId: null,
    environmentId: null,
    text: (c) => (seen.text += c),
    thinking: (c) => (seen.thinking += c),
    tool: (n) => seen.tools.push(n),
    toolResult: () => {},
    log: (m) => seen.logs.push(m),
    ...overrides,
  };
  return { ctx, seen, controller };
}

let fake: Fake;

function engineFor(base: string, extra: Partial<ConstructorParameters<typeof AntigravityEngine>[0]> = {}) {
  return new AntigravityEngine({
    apiKey: 'test-key',
    agent: 'antigravity-preview-09-2026',
    apiBase: base,
    retryDelayMs: 0,
    ...extra,
  });
}

beforeEach(async () => {
  if (fake) await fake.close();
});

// ---------------------------------------------------------------------------

describe('the request it sends', () => {
  test('posts a streaming agent interaction to the documented endpoint', async () => {
    fake = await startFake((_req, res) => sse(res, happyStream()));
    const engine = engineFor(fake.base);
    const { ctx } = makeCtx();

    await engine.run('build me an app', ctx);

    const post = fake.requests.find((r) => r.method === 'POST');
    assert.equal(post?.path, '/v1beta/interactions');
    assert.equal(post?.body.agent, 'antigravity-preview-09-2026');
    assert.equal(post?.body.stream, true);
    assert.deepEqual(post?.body.input, [{ type: 'text', text: 'build me an app' }]);
    assert.equal(post?.body.environment, 'remote');
  });

  test('sends the key as a header, never in the URL', async () => {
    fake = await startFake((_req, res) => sse(res, happyStream()));
    const { ctx } = makeCtx();

    let authHeader = '';
    const seenUrls: string[] = [];
    const spyingFetch: typeof fetch = (input, init) => {
      seenUrls.push(String(input));
      authHeader = String((init?.headers as Record<string, string>)?.['x-goog-api-key'] ?? '');
      return fetch(input, init);
    };
    const spyEngine = engineFor(fake.base, { fetchImpl: spyingFetch });

    await spyEngine.run('hello', ctx);
    assert.ok(seenUrls.every((u) => !u.includes('test-key')), 'the key must never be in a URL');
    assert.equal(authHeader, 'test-key');
    assert.ok(!fake.requests[0].path.includes('key='));
  });

  test('continues a sandbox when given one', async () => {
    fake = await startFake((_req, res) => sse(res, happyStream()));
    const engine = engineFor(fake.base);
    const { ctx } = makeCtx({ previousInteractionId: 'int_prev', environmentId: 'env_prev' });

    await engine.run('and now the icon', ctx);

    const body = fake.requests[0].body;
    assert.equal(body.previous_interaction_id, 'int_prev');
    assert.equal(body.environment, 'env_prev');
  });

  test('passes the token ceiling through when configured', async () => {
    fake = await startFake((_req, res) => sse(res, happyStream()));
    const engine = engineFor(fake.base, { maxTotalTokens: 50_000 });
    const { ctx } = makeCtx();

    await engine.run('anything', ctx);

    assert.deepEqual(fake.requests[0].body.agent_config, {
      type: 'antigravity',
      max_total_tokens: 50_000,
    });
  });
});

describe('reading the stream', () => {
  test('streams text, milestones and tool calls to the context', async () => {
    fake = await startFake((_req, res) => sse(res, happyStream()));
    const engine = engineFor(fake.base);
    const { ctx, seen } = makeCtx();

    const result = await engine.run('build me an app', ctx);

    assert.equal(result.text, 'Building your app.');
    assert.equal(result.interactionId, 'int_abc');
    assert.equal(result.environmentId, 'env_xyz');
    assert.equal(seen.text, 'Building your app.');
    assert.deepEqual(seen.tools, ['create_file']);
    assert.ok(seen.logs.some((l) => l.includes('Reading the project')));
  });

  test('reports a produced artifact', async () => {
    fake = await startFake((_req, res) => sse(res, happyStream()));
    const engine = engineFor(fake.base);
    const { ctx, seen } = makeCtx();

    await engine.run('build it', ctx);

    assert.ok(
      seen.logs.some((l) => l.includes('app-debug.apk')),
      `expected an artifact log, got ${JSON.stringify(seen.logs)}`,
    );
  });

  test('recovers the answer from steps when no deltas arrive', async () => {
    fake = await startFake((_req, res) =>
      sse(res, [
        { event: 'interaction.start', data: { interaction: { id: 'int_steps' } } },
        {
          event: 'interaction.complete',
          data: {
            interaction: {
              id: 'int_steps',
              status: 'completed',
              steps: [
                { type: 'model_output', content: 'part one ' },
                { type: 'model_output', content: [{ text: 'and part two' }] },
              ],
            },
          },
        },
      ]),
    );
    const engine = engineFor(fake.base);
    const { ctx } = makeCtx();

    const result = await engine.run('no deltas here', ctx);
    assert.equal(result.text, 'part one and part two');
  });

  test('the longer of streamed and final text wins', async () => {
    // The stream is cut after two chunks, but the stored interaction has the
    // whole answer. Returning the truncated version would lose the tail.
    fake = await startFake((_req, res) =>
      sse(res, [
        { event: 'interaction.start', data: { interaction: { id: 'int_long' } } },
        { event: 'delta', data: { delta: { text: 'Short.' } } },
        {
          event: 'interaction.complete',
          data: {
            interaction: {
              id: 'int_long',
              status: 'completed',
              output_text: 'Short. But the complete answer is much longer than that.',
            },
          },
        },
      ]),
    );
    const engine = engineFor(fake.base);
    const { ctx } = makeCtx();

    const result = await engine.run('length check', ctx);
    assert.match(result.text, /complete answer is much longer/);
  });

  test('survives malformed frames and unknown fields', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': a comment frame\n\n');
      res.write('data: {not json at all\n\n');
      res.write('data: [DONE]\n\n');
      res.write(`data: ${JSON.stringify({ something: 'unrecognised', nested: { deep: true } })}\n\n`);
      res.write(`data: ${JSON.stringify({ delta: { text: 'still here' }, extra: 1 })}\n\n`);
      res.write(
        `data: ${JSON.stringify({ interaction: { id: 'int_x', status: 'completed', output_text: 'still here' } })}\n\n`,
      );
      res.end();
    });
    const engine = engineFor(fake.base);
    const { ctx, seen } = makeCtx();

    const result = await engine.run('robustness', ctx);
    assert.equal(result.text, 'still here');
    assert.equal(seen.text, 'still here');
  });

  test('an interaction that produces nothing is reported, not silently empty', async () => {
    fake = await startFake((_req, res) => sse(res, [{ event: 'interaction.start', data: { interaction: { id: 'e' } } }]));
    const engine = engineFor(fake.base);
    const { ctx } = makeCtx();

    await assert.rejects(
      () => engine.run('nothing', ctx),
      (err: EngineError) => err.errorType === 'truncated',
    );
  });
});

describe('failures', () => {
  const statusCase = async (status: number, message: string, expected: string) => {
    fake = await startFake((_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message } }));
    });
    const engine = engineFor(fake.base);
    const { ctx } = makeCtx();
    await assert.rejects(
      () => engine.run('fail please', ctx),
      (err: EngineError) => err.errorType === expected,
    );
  };

  test('a rejected key is an auth failure', () => statusCase(401, 'API key not valid', 'auth_failed'));
  test('a forbidden key is an auth failure', () => statusCase(403, 'permission denied', 'auth_failed'));

  test('an exhausted daily quota is not retried', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message:
              "Quota exceeded for quota metric 'Generate requests per day per project per model-FreeTier'",
          },
        }),
      );
    });
    const engine = engineFor(fake.base);
    const { ctx } = makeCtx();

    await assert.rejects(
      () => engine.run('out of runs', ctx),
      (err: EngineError) => err.errorType === 'quota_exceeded' && err.retryable === false,
    );
    assert.equal(fake.requests.length, 1, 'a spent quota must never be retried');
  });

  test('being rate limited is retried once, as it is retry-safe', async () => {
    let calls = 0;
    fake = await startFake((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Resource exhausted: too many requests per minute' } }));
        return;
      }
      sse(res, happyStream());
    });
    const engine = engineFor(fake.base);
    const { ctx } = makeCtx();

    const result = await engine.run('rate limited', ctx);
    assert.equal(calls, 2);
    assert.equal(result.interactionId, 'int_abc');
  });

  test('a dead sandbox falls back to a fresh one', async () => {
    let calls = 0;
    fake = await startFake((_req, res, body) => {
      calls += 1;
      if (calls === 1) {
        assert.equal(body.environment, 'env_gone');
        assert.equal(body.previous_interaction_id, 'int_old');
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'environment not found' } }));
        return;
      }
      sse(res, happyStream());
    });
    const engine = engineFor(fake.base);
    const { ctx, seen } = makeCtx({ previousInteractionId: 'int_old', environmentId: 'env_gone' });

    const result = await engine.run('continue please', ctx);

    assert.equal(fake.requests.length, 2);
    const retry = fake.requests[1].body;
    assert.equal(retry.environment, 'remote', 'must fall back to a fresh sandbox');
    assert.equal(retry.previous_interaction_id, undefined, 'a dead sandbox cannot be continued');
    assert.equal(result.interactionId, 'int_abc');
    assert.ok(seen.logs.some((l) => /fresh one/i.test(l)));
  });

  test('an unknown-field rejection retries without the optional fields', async () => {
    let calls = 0;
    fake = await startFake((_req, res, body) => {
      calls += 1;
      if (calls === 1) {
        assert.ok(body.store !== undefined, 'store is sent on the first attempt');
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unknown field: store' } }));
        return;
      }
      assert.equal(body.store, undefined, 'the field the API rejected must be gone');
      sse(res, happyStream());
    });
    const engine = engineFor(fake.base);
    const { ctx } = makeCtx();

    await engine.run('compat check', ctx);
    assert.equal(calls, 2);
  });

  test('a network failure is classified, not thrown raw', async () => {
    const engine = engineFor('http://127.0.0.1:1/v1beta', { retryDelayMs: 0 });
    const { ctx } = makeCtx();

    await assert.rejects(
      () => engine.run('unreachable', ctx),
      (err: EngineError) => err.errorType === 'network_error',
    );
  });

  test('no key is an auth failure that says what to do', async () => {
    fake = await startFake((_req, res) => sse(res, happyStream()));
    const engine = engineFor(fake.base, { apiKey: '' });
    const { ctx } = makeCtx();

    await assert.rejects(
      () => engine.run('no key', ctx),
      (err: EngineError) => err.errorType === 'auth_failed' && /GEMINI_API_KEY/.test(err.message),
    );
    assert.equal(fake.requests.length, 0, 'it must not even try without a key');
  });
});

describe('recovery and cancellation', () => {
  test('a cut stream recovers the stored interaction instead of truncating', async () => {
    fake = await startFake((req, res) => {
      if (req.method === 'GET') {
        assert.match(req.url ?? '', /interactions\/int_cut$/);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'int_cut',
            status: 'completed',
            environment_id: 'env_cut',
            output_text: 'The complete answer, recovered.',
          }),
        );
        return;
      }
      // Open a stream, send a little, then destroy the socket mid-mission.
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ interaction: { id: 'int_cut' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ delta: { text: 'The complete ' } })}\n\n`);
      setTimeout(() => res.destroy(), 30);
    });
    const engine = engineFor(fake.base);
    const { ctx, seen } = makeCtx();

    const result = await engine.run('cut me off', ctx);

    assert.equal(result.text, 'The complete answer, recovered.');
    assert.equal(result.interactionId, 'int_cut');
    assert.equal(result.environmentId, 'env_cut');
    assert.ok(seen.logs.some((l) => /recovering/i.test(l)));
    assert.ok(fake.requests.some((r) => r.method === 'GET'));
  });

  test('if recovery fails the mission fails loudly rather than reporting a fragment', async () => {
    fake = await startFake((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(404).end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ interaction: { id: 'int_lost' } })}\n\n`);
      setTimeout(() => res.destroy(), 20);
    });
    const engine = engineFor(fake.base, { recoveryAttempts: 1 });
    const { ctx } = makeCtx();

    await assert.rejects(() => engine.run('lose me', ctx), (err: EngineError) =>
      ['network_error', 'truncated'].includes(err.errorType),
    );
  });

  test('cancelling stops the mission', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ interaction: { id: 'int_slow' }, delta: { text: 'starting ' } })}\n\n`);
      // Never ends on its own — only the abort can stop this.
    });
    const engine = engineFor(fake.base);
    const { ctx, controller } = makeCtx();

    const running = engine.run('cancel me', ctx);
    setTimeout(() => controller.abort(), 80);

    await assert.rejects(() => running, (err) => err instanceof EngineAbortedError);
  });

  test('a stalled agent is closed as idle_timeout, not left holding the slot', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ interaction: { id: 'int_stall' } })}\n\n`);
      // Then silence. No operator cancel — the watchdog must act.
    });
    const engine = engineFor(fake.base, { idleTimeoutMs: 300 });
    const { ctx } = makeCtx();

    await assert.rejects(
      () => engine.run('stall', ctx),
      (err: EngineError) => err.errorType === 'idle_timeout',
    );
  });
});

// ---------------------------------------------------------------------------
// Bugfix regressions: retry/double-pay rules, SSE EOF, terminal handling,
// watchdogs, bounds, duplicate cumulative events, token accounting, recovery
// criteria, and the scripted engine's errorType/speed/defaults.

describe('retry rules: never pay twice', () => {
  test('classify marks only 429/503 retryable', () => {
    assert.equal(classify(429, 'slow down').retryable, true);
    assert.equal(classify(503, 'unavailable').retryable, true);
    for (const status of [400, 401, 403, 404, 422, 500, 502, 504]) {
      assert.equal(classify(status, 'boom').retryable, false, `status ${status}`);
    }
  });

  test('a 502 is not retried: it may already have been paid for', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'bad gateway' } }));
    });
    const { ctx } = makeCtx();
    await assert.rejects(
      () => engineFor(fake.base).run('once only', ctx),
      (err: EngineError) => err.errorType === 'upstream_error' && err.retryable === false,
    );
    assert.equal(fake.requests.length, 1);
  });

  test('a 503 is retried exactly once', async () => {
    let calls = 0;
    fake = await startFake((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'unavailable' } }));
        return;
      }
      sse(res, happyStream());
    });
    const { ctx } = makeCtx();
    const result = await engineFor(fake.base).run('retry me', ctx);
    assert.equal(calls, 2);
    assert.equal(result.interactionId, 'int_abc');
  });

  test('a generic 400 on a continuation does not repost fresh', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid prompt: too long' } }));
    });
    const { ctx } = makeCtx({ previousInteractionId: 'int_old', environmentId: 'env_old' });
    await assert.rejects(
      () => engineFor(fake.base).run('continue', ctx),
      (err: EngineError) => err.errorType === 'invalid_request',
    );
    assert.equal(fake.requests.length, 1, 'an ambiguous 400 must never be reposted');
  });

  test('a 404 for the agent (not the sandbox) does not repost fresh', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'agent antigravity-preview-09-2026 not found' } }));
    });
    const { ctx } = makeCtx({ previousInteractionId: 'int_old', environmentId: 'env_old' });
    await assert.rejects(
      () => engineFor(fake.base).run('continue', ctx),
      (err: EngineError) => err.errorType === 'agent_unavailable',
    );
    assert.equal(fake.requests.length, 1);
  });

  test('an explicitly expired interaction falls back to a fresh sandbox', async () => {
    let calls = 0;
    fake = await startFake((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'previous_interaction_id has expired' } }));
        return;
      }
      sse(res, happyStream());
    });
    const { ctx } = makeCtx({ previousInteractionId: 'int_old', environmentId: 'env_old' });
    await engineFor(fake.base).run('continue', ctx);
    assert.equal(fake.requests.length, 2);
    assert.equal(fake.requests[1].body.environment, 'remote');
    assert.equal(fake.requests[1].body.previous_interaction_id, undefined);
  });

  test('an unknown essential field is not corrected by dropping optionals', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unknown field: input' } }));
    });
    const { ctx } = makeCtx();
    await assert.rejects(() => engineFor(fake.base).run('nope', ctx));
    assert.equal(fake.requests.length, 1);
  });

  test('a vague invalid-field complaint is not an unknown-field correction', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid value in field: store must be boolean' } }));
    });
    const { ctx } = makeCtx();
    await assert.rejects(() => engineFor(fake.base).run('nope', ctx));
    assert.equal(fake.requests.length, 1);
  });

  test('an unknown agent_config drops only agent_config, keeping store', async () => {
    let calls = 0;
    fake = await startFake((_req, res, body) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'Unsupported field: agent_config' } }));
        return;
      }
      assert.equal(body.agent_config, undefined);
      assert.equal(body.store, true, 'unnamed optional fields stay');
      sse(res, happyStream());
    });
    const { ctx } = makeCtx();
    await engineFor(fake.base, { maxTotalTokens: 1000 }).run('compat', ctx);
    assert.equal(calls, 2);
  });
});

describe('stream tail, terminal status, partial output', () => {
  test('a final SSE block without a trailing blank line is not dropped', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ interaction: { id: 'int_tail' } })}\n\n`);
      res.write(`data: ${JSON.stringify({ delta: { text: 'first ' } })}\n\n`);
      // No trailing blank line, and a multi-byte character at the very end.
      res.end(
        `data: ${JSON.stringify({
          interaction: { id: 'int_tail', status: 'completed', output_text: 'first tail 🚀' },
        })}`,
      );
    });
    const { ctx, seen } = makeCtx();
    const result = await engineFor(fake.base).run('tail', ctx);
    assert.equal(result.text, 'first tail 🚀');
    assert.equal(seen.text, 'first ');
  });

  test('status failed with text is a failure, and the partial text is preserved', async () => {
    fake = await startFake((_req, res) =>
      sse(res, [
        { data: { interaction: { id: 'int_f' } } },
        { data: { delta: { text: 'half an ans' } } },
        {
          data: {
            interaction: { id: 'int_f', status: 'failed', output_text: 'half an answer, then it died' },
          },
        },
      ]),
    );
    const { ctx, seen } = makeCtx();
    await assert.rejects(
      () => engineFor(fake.base).run('fail late', ctx),
      (err: EngineError) =>
        err.errorType === 'upstream_error' && err.partialText === 'half an answer, then it died',
    );
    // The authoritative tail was emitted so the executor's snapshot keeps it.
    assert.equal(seen.text, 'half an answer, then it died');
  });

  test('status cancelled is a failure, not a success or an operator cancel', async () => {
    fake = await startFake((_req, res) =>
      sse(res, [
        { data: { delta: { text: 'some text' } } },
        { data: { interaction: { id: 'int_c', status: 'cancelled' } } },
      ]),
    );
    const { ctx, seen } = makeCtx();
    await assert.rejects(
      () => engineFor(fake.base).run('cancelled upstream', ctx),
      (err: EngineError) => err.errorType === 'cancelled' && err.partialText === 'some text',
    );
    assert.equal(seen.text, 'some text');
  });

  test('an error frame preserves the partial output instead of discarding it', async () => {
    fake = await startFake((_req, res) =>
      sse(res, [
        { data: { interaction: { id: 'int_e', output_text: 'kept in full' } } },
        { data: { error: { message: 'sandbox exploded' } } },
      ]),
    );
    const { ctx, seen } = makeCtx();
    await assert.rejects(
      () => engineFor(fake.base).run('error frame', ctx),
      (err: EngineError) => err.message === 'sandbox exploded' && err.partialText === 'kept in full',
    );
    assert.equal(seen.text, 'kept in full');
  });

  test('cumulative tool calls and summaries are emitted exactly once', async () => {
    const stepFrame = (calls: unknown[]) => ({
      data: {
        step: { summary: 'Working', tool_calls: calls },
        interaction: {
          id: 'int_dup',
          steps: calls.map((c: any) => ({ type: 'tool_call', name: c.name, arguments: c.arguments })),
        },
      },
    });
    fake = await startFake((_req, res) =>
      sse(res, [
        stepFrame([{ name: 'read_file', arguments: { path: 'a.ts' } }]),
        stepFrame([
          { name: 'read_file', arguments: { path: 'a.ts' } },
          { name: 'write_file', arguments: { path: 'b.ts' } },
        ]),
        {
          data: {
            interaction: { id: 'int_dup', status: 'completed', output_text: 'done' },
          },
        },
      ]),
    );
    const { ctx, seen } = makeCtx();
    await engineFor(fake.base).run('dedupe', ctx);
    assert.deepEqual(seen.tools, ['read_file', 'write_file']);
    assert.equal(seen.logs.filter((l) => l === 'Working').length, 1);
  });
});

describe('watchdogs and bounds', () => {
  test('a trickling stream hits the total runtime ceiling, not the idle watchdog', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ interaction: { id: 'int_trickle' } })}\n\n`);
      const timer = setInterval(() => {
        res.write(`data: ${JSON.stringify({ delta: { text: '.' } })}\n\n`);
      }, 40);
      res.on('close', () => clearInterval(timer));
    });
    const { ctx } = makeCtx();
    await assert.rejects(
      () => engineFor(fake.base, { idleTimeoutMs: 60_000, maxRuntimeMs: 300 }).run('trickle', ctx),
      (err: EngineError) => err.errorType === 'timeout',
    );
  });

  test('an oversized incomplete frame is cut off with partial output kept', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ delta: { text: 'kept' } })}\n\n`);
      res.write(`data: ${'x'.repeat(5000)}`); // never terminated
    });
    const { ctx, seen } = makeCtx();
    await assert.rejects(
      () => engineFor(fake.base, { maxBufferedBytes: 1024 }).run('huge frame', ctx),
      (err: EngineError) => err.errorType === 'upstream_error' && err.partialText === 'kept',
    );
    assert.equal(seen.text, 'kept');
  });

  test('output beyond the character cap is truncated loudly, not buffered forever', async () => {
    fake = await startFake((_req, res) =>
      sse(res, [
        { data: { delta: { text: 'x'.repeat(100) } } },
        { data: { interaction: { id: 'int_big', status: 'completed', output_text: 'x'.repeat(100) } } },
      ]),
    );
    const { ctx, seen } = makeCtx();
    await assert.rejects(
      () => engineFor(fake.base, { maxOutputChars: 10 }).run('too long', ctx),
      (err: EngineError) => err.errorType === 'truncated' && err.partialText === 'x'.repeat(10),
    );
    assert.equal(seen.text, 'x'.repeat(10));
  });

  test('a huge error body is read bounded and reported short', async () => {
    fake = await startFake((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('e'.repeat(1024 * 1024));
    });
    const { ctx } = makeCtx();
    await assert.rejects(
      () => engineFor(fake.base).run('huge error', ctx),
      (err: EngineError) => err.errorType === 'upstream_error' && err.message.length < 1000,
    );
    assert.equal(fake.requests.length, 1);
  });

  test('invalid numeric options are rejected at construction', () => {
    assert.throws(() => engineFor('http://x', { idleTimeoutMs: 0 }), RangeError);
    assert.throws(() => engineFor('http://x', { maxRuntimeMs: Number.NaN }), RangeError);
    assert.throws(() => engineFor('http://x', { recoveryAttempts: -1 }), RangeError);
    assert.throws(() => engineFor('http://x', { retryDelayMs: -5 }), RangeError);
  });
});

describe('token accounting', () => {
  test('total_token_count is never recorded as output tokens', () => {
    assert.deepEqual(extractUsageFrom({ total_token_count: 900 }), {
      tokensIn: undefined,
      tokensOut: undefined,
    });
    assert.deepEqual(extractUsageFrom({ prompt_token_count: 600, total_token_count: 900 }), {
      tokensIn: 600,
      tokensOut: 300,
    });
    assert.deepEqual(
      extractUsageFrom({ input_tokens: 10, output_tokens: 5, total_token_count: 999 }),
      { tokensIn: 10, tokensOut: 5 },
    );
  });

  test('cumulative step usage takes the largest figure, never a sum or a step back', () => {
    const usage = extractUsage([
      { usage: { input_tokens: 100, output_tokens: 40 } },
      { usage: { input_tokens: 100, output_tokens: 40 } },
      { usage_metadata: { prompt_token_count: 120, candidates_token_count: 55 } },
    ]);
    assert.deepEqual(usage, { tokensIn: 120, tokensOut: 55 });
  });

  test('interaction-level usage reaches the result', async () => {
    fake = await startFake((_req, res) =>
      sse(res, [
        {
          data: {
            interaction: {
              id: 'int_tok',
              status: 'completed',
              output_text: 'counted',
              usage_metadata: { prompt_token_count: 700, total_token_count: 1000 },
            },
          },
        },
      ]),
    );
    const { ctx } = makeCtx();
    const result = await engineFor(fake.base).run('tokens', ctx);
    assert.equal(result.tokensIn, 700);
    assert.equal(result.tokensOut, 300);
  });
});

describe('recovery success criteria', () => {
  const cutStream = (id: string) => (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ interaction: { id } })}\n\n`);
    res.write(`data: ${JSON.stringify({ delta: { text: 'partial ' } })}\n\n`);
    setTimeout(() => res.destroy(), 20);
  };

  test('a failed stored interaction is not recovered as success', async () => {
    fake = await startFake((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'int_rf', status: 'failed', output_text: 'partial answer' }));
        return;
      }
      cutStream('int_rf')(req, res);
    });
    const { ctx, seen } = makeCtx();
    await assert.rejects(
      () => engineFor(fake.base).run('recover failed', ctx),
      (err: EngineError) => err.errorType === 'upstream_error' && err.partialText === 'partial answer',
    );
    assert.equal(seen.text, 'partial answer');
  });

  test('a still-running stored interaction is polled until it completes', async () => {
    let gets = 0;
    fake = await startFake((req, res) => {
      if (req.method === 'GET') {
        gets += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            gets < 2
              ? { id: 'int_rr', status: 'in_progress', output_text: 'partial ' }
              : { id: 'int_rr', status: 'completed', output_text: 'partial answer, complete' },
          ),
        );
        return;
      }
      cutStream('int_rr')(req, res);
    });
    const { ctx } = makeCtx();
    const result = await engineFor(fake.base).run('recover running', ctx);
    assert.equal(result.text, 'partial answer, complete');
    assert.ok(gets >= 2, 'must not return the running interaction early');
  });

  test('clean EOF with no terminal status is verified against the stored interaction', async () => {
    fake = await startFake((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'int_eof', status: 'completed', output_text: 'whole answer' }));
        return;
      }
      sse(res, [
        { data: { interaction: { id: 'int_eof' } } },
        { data: { delta: { text: 'whole ' } } },
      ]);
    });
    const { ctx, seen } = makeCtx();
    const result = await engineFor(fake.base).run('eof no status', ctx);
    assert.equal(result.text, 'whole answer');
    assert.equal(seen.text, 'whole answer');
  });

  test('clean EOF that recovery cannot confirm is truncated, with partial kept', async () => {
    fake = await startFake((req, res) => {
      if (req.method === 'GET') {
        res.writeHead(404).end('{}');
        return;
      }
      sse(res, [
        { data: { interaction: { id: 'int_lost2' } } },
        { data: { delta: { text: 'fragment' } } },
      ]);
    });
    const { ctx, seen } = makeCtx();
    await assert.rejects(
      () => engineFor(fake.base, { recoveryAttempts: 1 }).run('eof lost', ctx),
      (err: EngineError) => err.errorType === 'truncated' && err.partialText === 'fragment',
    );
    assert.equal(seen.text, 'fragment');
  });
});

describe('scripted engine', () => {
  test('errorType on a failing step is honoured', async () => {
    const engine = new ScriptedEngine({
      steps: [{ text: 'before ' }, { fail: 'quota gone', errorType: 'quota_exceeded' }],
      speed: 0,
    });
    const { ctx, seen } = makeCtx();
    await assert.rejects(
      () => engine.run('scripted fail', ctx),
      (err: EngineError) => err instanceof EngineError && err.errorType === 'quota_exceeded',
    );
    assert.equal(seen.text, 'before ');
  });

  test('a failing step without errorType stays a plain Error', async () => {
    const engine = new ScriptedEngine({ steps: [{ fail: 'plain boom' }], speed: 0 });
    const { ctx } = makeCtx();
    await assert.rejects(
      () => engine.run('scripted fail', ctx),
      (err: Error) => err.constructor === Error && err.message === 'plain boom',
    );
  });

  test('an unknown errorType is rejected at construction', () => {
    assert.throws(
      () => new ScriptedEngine({ steps: [{ fail: 'x', errorType: 'nope' as never }] }),
      TypeError,
    );
  });

  test('negative or NaN speed is rejected instead of silently disabling delays', () => {
    assert.throws(() => new ScriptedEngine({ speed: -1 }), RangeError);
    assert.throws(() => new ScriptedEngine({ speed: Number.NaN }), RangeError);
    assert.throws(() => new ScriptedEngine({ steps: [{ delayMs: -1 }] }), RangeError);
  });

  test('steps are copied: caller mutation after construction has no effect', async () => {
    const steps = [{ text: 'original', tool: 't', toolArgs: { path: 'a' } }];
    const engine = new ScriptedEngine({ steps, speed: 0 });
    steps[0].text = 'mutated';
    steps.push({ text: 'extra' } as never);
    const { ctx, seen } = makeCtx();
    const result = await engine.run('copy check', ctx);
    assert.equal(result.text, 'original');
    assert.deepEqual(seen.tools, ['t']);
  });

  test('the default script is not shared mutable state between engines', async () => {
    const a = new ScriptedEngine({ speed: 0 });
    const internals = a as unknown as { steps: Array<{ text?: string }> };
    internals.steps[0].text = 'tampered';
    internals.steps.length = 1;
    const b = new ScriptedEngine({ speed: 0 });
    const { ctx } = makeCtx();
    const result = await b.run('default script', ctx);
    assert.match(result.text, /scripted engine/);
    assert.match(result.text, /Nothing above it changes\./);
  });
});
