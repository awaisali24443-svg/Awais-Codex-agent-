/**
 * Markdown → WhatsApp tests.
 *
 * The rule being protected: a reply that looks *right* in the chat. WhatsApp
 * has no escape character and no tables, so the failure modes are visible and
 * embarrassing — literal asterisks around every bold word, code with its `*`
 * eaten, a link the reader cannot tap. Every test here is one of those.
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import { toWhatsAppText } from './format.js';
import { WhatsAppSender } from './sender.js';
import { relayRun } from './relay.js';
import type { WhatsAppClient } from './api.js';
import type { Db } from '../db.js';
import type { EventBus, StreamEvent } from '../events.js';
import type { Run } from '../runs.js';

describe('inline formatting', () => {
  test('turns double asterisks into WhatsApp bold', () => {
    assert.equal(toWhatsAppText('**Total:** $42'), '*Total:* $42');
  });

  test('turns underscores bold into asterisk bold', () => {
    assert.equal(toWhatsAppText('__Careful__'), '*Careful*');
  });

  test('leaves bold bold — it must not become italic', () => {
    // The bug this guards: once `**x**` becomes `*x*`, a later italic pass
    // would rewrite it again into `_x_` and the emphasis silently changes.
    assert.equal(toWhatsAppText('a **b** c'), 'a *b* c');
    assert.equal(toWhatsAppText('**one** and **two**'), '*one* and *two*');
  });

  test('converts Markdown italic to WhatsApp italic', () => {
    assert.equal(toWhatsAppText('this is *emphasised* text'), 'this is _emphasised_ text');
  });

  test('converts strikethrough', () => {
    assert.equal(toWhatsAppText('~~gone~~'), '~gone~');
  });

  test('leaves arithmetic alone', () => {
    assert.equal(toWhatsAppText('2 * 3 * 4 is 24'), '2 * 3 * 4 is 24');
  });
});

describe('code', () => {
  test('keeps inline code verbatim', () => {
    assert.equal(toWhatsAppText('use `npm run build` now'), 'use `npm run build` now');
  });

  test('keeps a fenced block verbatim, asterisks included', () => {
    const source = 'Try:\n\n```python\ndef f(**kwargs):\n    return kwargs * 2\n```\n';
    const out = toWhatsAppText(source);

    assert.match(out, /def f\(\*\*kwargs\):/, 'code must survive untouched');
    assert.match(out, /kwargs \* 2/);
    assert.match(out, /^```/m, 'the fence itself stays, which is what WhatsApp renders as a block');
  });

  test('drops the language tag WhatsApp cannot render', () => {
    const out = toWhatsAppText('```bash\nls -la\n```');
    assert.equal(out, '```\nls -la\n```');
  });
});

describe('structure', () => {
  test('turns a heading into bold, since WhatsApp has no headings', () => {
    assert.equal(toWhatsAppText('## Results'), '*Results*');
  });

  test('keeps list markers, converting the emphasis inside them', () => {
    assert.equal(toWhatsAppText('- **Fast** build\n- Slow build'), '- *Fast* build\n- Slow build');
  });

  test('keeps numbered lists', () => {
    assert.equal(toWhatsAppText('1. first\n2. second'), '1. first\n2. second');
  });

  test('reduces a link to its text and URL so it stays tappable', () => {
    assert.equal(
      toWhatsAppText('See [the docs](https://example.com/x) for more'),
      'See the docs (https://example.com/x) for more',
    );
  });

  test('does not repeat a URL that is also the link text', () => {
    assert.equal(toWhatsAppText('[https://example.com](https://example.com)'), 'https://example.com');
  });

  test('flattens a table row instead of shipping pipes', () => {
    const out = toWhatsAppText('| Name | Size |\n| --- | --- |\n| app.apk | 4 MB |');

    assert.equal(out.includes('|'), false, 'no pipes survive');
    assert.match(out, /Name · Size/);
    assert.match(out, /app\.apk · 4 MB/);
  });

  test('turns a horizontal rule into a divider', () => {
    assert.equal(toWhatsAppText('above\n\n---\n\nbelow'), 'above\n\n———\n\nbelow');
  });

  test('keeps block quotes, which WhatsApp already understands', () => {
    assert.equal(toWhatsAppText('> quoted line'), '> quoted line');
  });

  test('collapses runs of blank lines a model likes to emit', () => {
    assert.equal(toWhatsAppText('one\n\n\n\n\ntwo'), 'one\n\ntwo');
  });
});

describe('safety', () => {
  test('empty input produces empty output', () => {
    assert.equal(toWhatsAppText(''), '');
    assert.equal(toWhatsAppText('   \n  '), '');
    assert.equal(toWhatsAppText(undefined as unknown as string), '');
  });

  test('plain prose is returned untouched', () => {
    const prose = 'I built the calculator app and left it in /workspace. Want me to package it?';
    assert.equal(toWhatsAppText(prose), prose);
  });

  test('a realistic answer converts in one pass', () => {
    const answer = [
      '## Done',
      '',
      'I built **app-debug.apk**. Steps:',
      '',
      '1. Scaffolded the Gradle project',
      '2. Ran `./gradlew assembleDebug`',
      '',
      '```\nBUILD SUCCESSFUL in 42s\n```',
      '',
      '| File | Size |',
      '| --- | --- |',
      '| app-debug.apk | 4.2 MB |',
      '',
      'See [the build log](https://example.com/log).',
    ].join('\n');

    const out = toWhatsAppText(answer);

    assert.match(out, /^\*Done\*$/m);
    assert.match(out, /I built \*app-debug\.apk\*\./);
    assert.match(out, /`\.\/gradlew assembleDebug`/);
    assert.match(out, /BUILD SUCCESSFUL in 42s/);
    assert.match(out, /app-debug\.apk · 4\.2 MB/);
    assert.match(out, /the build log \(https:\/\/example\.com\/log\)/);
    assert.equal(out.includes('**'), false, 'no Markdown bold is left behind');
    assert.equal(out.includes('##'), false, 'no heading markers are left behind');
  });
});

describe('format edge cases (finding 68)', () => {
  test('literal placeholder-shaped text cannot collide with protected code', () => {
    const out = toWhatsAppText('keep \u00000\u0000 and \u00001\u0001 literal\n\n```\n**code**\n```\n\nand **bold**');
    assert.match(out, /keep \u00000\u0000 and \u00001\u0001 literal/);
    assert.match(out, /\*\*code\*\*/);
    assert.match(out, /and \*bold\*/);
  });

  test('unclosed fence protects the rest and is closed on the way out', () => {
    const out = toWhatsAppText('before\n\n```python\nx = **not bold**');
    assert.equal(out, 'before\n\n```\nx = **not bold**\n```');
  });

  test('nested and tilde fences keep their content verbatim', () => {
    const nested = toWhatsAppText('````md\n```js\nconst a = **b**;\n```\n````');
    assert.match(nested, /```js\nconst a = \*\*b\*\*;\n```/);
    assert.equal(toWhatsAppText('~~~sh\necho **hi**\n~~~'), '```\necho **hi**\n```');
  });

  test('double-backtick spans are protected and collapsed', () => {
    assert.equal(toWhatsAppText('use ``**not bold**`` here'), 'use `**not bold**` here');
    assert.equal(toWhatsAppText('a ``tick ` inside`` b'), 'a ``tick ` inside`` b');
  });

  test('heading and blockquote bodies get inline conversion', () => {
    assert.equal(toWhatsAppText('## **Results** ##'), '*Results*');
    assert.equal(toWhatsAppText('## Plain *title*'), '*Plain _title_*');
    assert.equal(toWhatsAppText('> **quoted** and [a link](https://example.com)'), '> *quoted* and a link (https://example.com)');
  });

  test('table empty cells keep their column; outer pipes are optional', () => {
    assert.equal(
      toWhatsAppText('| A | B | C |\n| --- | --- | --- |\n| 1 |  | 3 |'),
      'A · B · C\n1 ·  · 3',
    );
    assert.equal(toWhatsAppText('Name | Size\n--- | ---\napp | 4 MB'), 'Name · Size\napp · 4 MB');
    assert.equal(toWhatsAppText('| a \\| b | c |\n| --- | --- |\n| 1 | 2 |'), 'a | b · c\n1 · 2');
    assert.equal(toWhatsAppText('prose with a | pipe stays'), 'prose with a | pipe stays');
  });

  test('snake_case identifiers are not emphasis', () => {
    assert.equal(toWhatsAppText('call __snake_case__ and a__b__c now'), 'call __snake_case__ and a__b__c now');
    assert.equal(toWhatsAppText('__Careful__ now'), '*Careful* now');
  });

  test('image, mailto, titled, reference and autolinks reduce cleanly', () => {
    assert.equal(toWhatsAppText('![diagram](https://example.com/d.png)'), 'diagram (https://example.com/d.png)');
    assert.equal(toWhatsAppText('![](https://example.com/d.png)'), 'https://example.com/d.png');
    assert.equal(toWhatsAppText('mail [me](mailto:a@example.com)'), 'mail me (a@example.com)');
    assert.equal(toWhatsAppText('[a@example.com](mailto:a@example.com)'), 'a@example.com');
    assert.equal(toWhatsAppText('[docs](https://example.com/x "The docs")'), 'docs (https://example.com/x)');
    assert.equal(toWhatsAppText('[wiki](https://example.com/wiki/X_(y))'), 'wiki (https://example.com/wiki/X_(y))');
    assert.equal(
      toWhatsAppText('see [the docs][d]\n\n[d]: https://example.com/docs'),
      'see the docs (https://example.com/docs)',
    );
    assert.equal(toWhatsAppText('go <https://example.com/x> or <a@example.com>'), 'go https://example.com/x or a@example.com');
  });

  test('task list items and escaped punctuation', () => {
    assert.equal(toWhatsAppText('- [x] done\n- [ ] todo'), '☑ done\n☐ todo');
    assert.equal(toWhatsAppText('literal \\**not bold\\**'), 'literal **not bold**');
  });
});

// ---------------------------------------------------------------------------
// Sender (finding 53). Fakes only; no platform, no timers beyond a few ms.
// ---------------------------------------------------------------------------

interface FakeClient {
  calls: string[];
  reads: string[];
  sendText: (body: string) => Promise<{ messageId: string; waId: null }>;
  markRead: (id: string) => Promise<void>;
}

function fakeClient(behaviour: (body: string, call: number) => Promise<void> = async () => {}): FakeClient {
  const fake: FakeClient = {
    calls: [],
    reads: [],
    async sendText(body: string) {
      fake.calls.push(body);
      await behaviour(body, fake.calls.length);
      return { messageId: `m${fake.calls.length}`, waId: null };
    },
    async markRead(id: string) {
      fake.reads.push(id);
    },
  };
  return fake;
}

const asClient = (fake: FakeClient): WhatsAppClient => fake as unknown as WhatsAppClient;
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('sender queueing and failure semantics', () => {
  test('concurrent long messages never interleave chunks', async () => {
    const client = fakeClient(async (_body, call) => delay(call === 1 ? 25 : 1));
    const sender = new WhatsAppSender(asClient(client), () => {}, { maxSendsPerMinute: Infinity });
    const [a, b] = await Promise.all([
      sender.send('A'.repeat(5_000)),
      sender.send('B'.repeat(5_000)),
    ]);
    assert.equal(a, true);
    assert.equal(b, true);
    assert.deepEqual(
      client.calls.map((c) => c[0]),
      ['A', 'A', 'B', 'B'],
    );
  });

  test('stops at the first failed chunk; identical retry resumes without duplicates', async () => {
    let failSecondChunk = true;
    const client = fakeClient(async (body) => {
      if (failSecondChunk && body.startsWith('B')) throw new Error('platform down');
    });
    const sender = new WhatsAppSender(asClient(client), () => {}, { maxSendsPerMinute: Infinity });
    // Two chunks: 4096 A's then B's. A third chunk must never be attempted.
    const text = `${'A'.repeat(4_096)}${'B'.repeat(4_096)}${'C'.repeat(10)}`;
    assert.equal(await sender.send(text), false);
    assert.deepEqual(client.calls.map((c) => c[0]), ['A', 'B'], 'chunk C is not sent after B fails');

    failSecondChunk = false;
    assert.equal(await sender.send(text), true);
    assert.deepEqual(
      client.calls.map((c) => c[0]),
      ['A', 'B', 'B', 'C'],
      'retry resumes at B; delivered chunk A is not duplicated',
    );
  });

  test('empty text is not delivered and sends nothing', async () => {
    const client = fakeClient();
    const sender = new WhatsAppSender(asClient(client));
    assert.equal(await sender.send(''), false);
    assert.equal(await sender.send('   \n '), false);
    assert.equal(client.calls.length, 0);
    assert.equal(sender.sent, 0);
  });

  test('markRead is queued but not counted as a sent message', async () => {
    const client = fakeClient();
    const sender = new WhatsAppSender(asClient(client), () => {}, { maxSendsPerMinute: Infinity });
    assert.equal(await sender.markRead('wamid.1', { typing: true }), true);
    assert.equal(await sender.markRead(''), false);
    assert.deepEqual(client.reads, ['wamid.1']);
    assert.equal(sender.sent, 0);
    assert.equal(sender.readReceipts, 1);
  });

  test('a throwing log callback cannot break the swallow-errors contract', async () => {
    const client = fakeClient(async () => {
      throw 'not even an Error';
    });
    const sender = new WhatsAppSender(
      asClient(client),
      () => {
        throw new Error('logger exploded');
      },
      { maxSendsPerMinute: Infinity },
    );
    assert.equal(await sender.send('hello'), false);
    assert.equal(sender.failures, 1);
    assert.equal(sender.error, 'not even an Error');
  });

  test('enforces the sends-per-minute cap inside the queue', async () => {
    let now = 0;
    const sentAt: number[] = [];
    const client = fakeClient(async () => {
      sentAt.push(now);
    });
    const sender = new WhatsAppSender(asClient(client), () => {}, {
      maxSendsPerMinute: 2,
      rateWindowMs: 60_000,
      now: () => now,
      sleep: async (ms: number) => {
        now += ms;
      },
    });
    await Promise.all([sender.send('one'), sender.send('two'), sender.send('three')]);
    assert.deepEqual(sentAt, [0, 0, 60_000], 'third send waits for the window to slide');
  });
});

// ---------------------------------------------------------------------------
// Relay (finding 54): send failure, re-watch, and always resolving.
// ---------------------------------------------------------------------------

function fakeRun(status: Run['status']): Run {
  return {
    id: 'run_1',
    conversationId: null,
    kind: 'whatsapp',
    prompt: 'do it',
    status,
    engine: 'scripted',
    interactionId: null,
    environmentId: null,
    previousInteractionId: null,
    errorType: null,
    errorMessage: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
  };
}

interface RelayHarness {
  deps: Parameters<typeof relayRun>[0];
  sent: string[];
  state: { status: Run['status']; text: string; failDb: boolean };
  emit: (event: StreamEvent) => void;
}

function relayHarness(
  sendBehaviour: (text: string, call: number) => Promise<boolean> = async () => true,
): RelayHarness {
  const state = { status: 'running' as Run['status'], text: 'the answer', failDb: false };
  const sent: string[] = [];
  let listener: ((event: StreamEvent) => void) | null = null;

  const db = {
    async query(sql: string) {
      if (state.failDb) throw new Error('db down');
      if (sql.includes('run_events')) return [{ text: state.text }];
      return [
        {
          id: 'run_1',
          conversation_id: null,
          kind: 'whatsapp',
          prompt: 'do it',
          status: state.status,
          engine: 'scripted',
          interaction_id: null,
          environment_id: null,
          previous_interaction_id: null,
          error_type: null,
          error_message: null,
          started_at: new Date(),
          finished_at: null,
        },
      ];
    },
  } as unknown as Db;

  const bus = {
    subscribe(_runId: string, fn: (event: StreamEvent) => void) {
      listener = fn;
      return () => {
        listener = null;
      };
    },
  } as unknown as EventBus;

  const send = {
    async send(text: string) {
      sent.push(text);
      return await sendBehaviour(text, sent.length);
    },
  } as unknown as WhatsAppSender;

  return {
    deps: {
      db,
      bus,
      send,
      progressAfterMs: 60_000,
      maxWaitMs: 30,
      statusPollMs: 10,
      deliveryAttempts: 2,
      deliveryRetryMs: 1,
    },
    sent,
    state,
    emit: (event) => listener?.(event),
  };
}

async function withTimeout<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  return await Promise.race([
    promise,
    delay(ms).then(() => {
      throw new Error('relay promise never resolved');
    }),
  ]);
}

describe('relay delivery semantics', () => {
  test('undelivered closing message resolves detached, never terminal', async () => {
    const h = relayHarness(async () => false);
    h.state.status = 'completed';
    const result = await withTimeout(relayRun(h.deps, fakeRun('completed')));
    assert.equal(result.outcome, 'detached', 'caller must leave the wamid unprocessed');
    assert.equal(result.delivered, false);
    assert.equal(h.sent.length, 2, 'delivery was retried before giving up');
  });

  test('closing delivery retries and then reports the terminal outcome', async () => {
    const h = relayHarness(async (_text, call) => call > 1);
    h.state.status = 'completed';
    const result = await withTimeout(relayRun(h.deps, fakeRun('completed')));
    assert.deepEqual(result, { outcome: 'completed', text: 'the answer', delivered: true });
  });

  test('a run outliving a watch segment is re-watched until it completes', async () => {
    const h = relayHarness();
    const promise = relayRun(h.deps, fakeRun('running'));
    // No terminal event is ever published; the durable status flips long
    // after the first 30ms segment. The old relay resolved `detached` here
    // and the answer was never delivered until a reboot.
    await delay(75);
    h.state.status = 'completed';
    const result = await withTimeout(promise);
    assert.equal(result.outcome, 'completed');
    assert.equal(result.delivered, true);
    assert.deepEqual(h.sent, ['the answer']);
  });

  test('finish-path DB/send rejections still resolve the relay promise', async () => {
    const h = relayHarness(async () => {
      throw new Error('sender exploded');
    });
    const promise = relayRun(h.deps, fakeRun('running'));
    await delay(5);
    h.emit({ type: 'text.snapshot', payload: { text: 'partial answer' } });
    h.state.failDb = true;
    h.emit({ type: 'run.completed', payload: {} });
    const result = await withTimeout(promise);
    assert.equal(result.outcome, 'detached');
    assert.equal(result.delivered, false);
    assert.equal(result.text, 'partial answer');
  });
});
