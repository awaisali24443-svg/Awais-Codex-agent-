/**
 * EventBus tests — refcounted duplicate subscriptions, non-Error throws,
 * listener cap, and channel cleanup (BUG-REPORT L5, bugs-1 #62).
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';

import { EventBus, type StreamEvent } from './events.js';

const ev = (type = 'x'): StreamEvent => ({ seq: 1, type, payload: {} });

describe('EventBus delivery', () => {
  test('delivers to subscribers of the channel only', () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.subscribe('run-a', (e) => seen.push(`a:${e.type}`));
    bus.subscribe('run-b', (e) => seen.push(`b:${e.type}`));
    bus.publish('run-a', ev('hello'));
    bus.publish('run-missing', ev('nobody'));
    assert.deepEqual(seen, ['a:hello']);
  });

  test('publishTransient carries no seq', () => {
    const bus = new EventBus();
    let got: StreamEvent | undefined;
    bus.subscribe('r', (e) => { got = e; });
    bus.publishTransient('r', 'text.delta', { chunk: 'hi' });
    assert.equal(got?.type, 'text.delta');
    assert.equal(got?.seq, undefined);
    assert.deepEqual(got?.payload, { chunk: 'hi' });
  });

  test('unsubscribe stops delivery, is idempotent, and frees the channel', () => {
    const bus = new EventBus();
    let calls = 0;
    const off = bus.subscribe('r', () => { calls += 1; });
    bus.publish('r', ev());
    off();
    off();
    bus.publish('r', ev());
    assert.equal(calls, 1);
    assert.equal(bus.subscriberCount('r'), 0);
    assert.equal(bus.channelCount, 0, 'empty channel must not leak');
  });
});

describe('duplicate subscriptions of the same listener (L5)', () => {
  test('each subscription is delivered and unsubscribed independently', () => {
    const bus = new EventBus();
    let calls = 0;
    const listener = () => { calls += 1; };
    const off1 = bus.subscribe('r', listener);
    const off2 = bus.subscribe('r', listener);
    assert.equal(bus.subscriberCount('r'), 2);

    bus.publish('r', ev());
    assert.equal(calls, 2, 'one invocation per subscription');

    off1();
    assert.equal(bus.subscriberCount('r'), 1);
    bus.publish('r', ev());
    assert.equal(calls, 3, 'first unsubscribe must not kill the second subscription');

    off1(); // idempotent: must not eat the remaining subscription
    bus.publish('r', ev());
    assert.equal(calls, 4);

    off2();
    assert.equal(bus.subscriberCount('r'), 0);
    assert.equal(bus.channelCount, 0);
    bus.publish('r', ev());
    assert.equal(calls, 4);
  });
});

describe('throwing listeners (L5 / bugs-1 #62)', () => {
  const thrown: Array<[string, unknown]> = [
    ['Error', new Error('boom')],
    ['null', null],
    ['undefined', undefined],
    ['string', 'boom'],
    ['number', 42],
    ['symbol', Symbol('boom')],
    ['null-prototype object', Object.create(null)],
    ['throwing toString', { toString() { throw new Error('nope'); } }],
    ['Error with throwing message getter', Object.defineProperty(new Error(), 'message', {
      get() { throw new Error('nope'); },
    })],
  ];

  for (const [label, value] of thrown) {
    test(`throwing ${label} does not break publish or later listeners`, () => {
      const bus = new EventBus();
      const seen: string[] = [];
      bus.subscribe('r', () => { seen.push('before'); });
      bus.subscribe('r', () => { throw value; });
      bus.subscribe('r', () => { seen.push('after'); });

      const original = console.error;
      console.error = () => {};
      try {
        assert.doesNotThrow(() => bus.publish('r', ev()));
      } finally {
        console.error = original;
      }
      assert.deepEqual(seen, ['before', 'after']);
    });
  }

  test('a throwing duplicate subscription still gets its other invocation', () => {
    const bus = new EventBus();
    let calls = 0;
    const listener = () => { calls += 1; throw null; };
    bus.subscribe('r', listener);
    bus.subscribe('r', listener);
    const original = console.error;
    console.error = () => {};
    try {
      bus.publish('r', ev());
    } finally {
      console.error = original;
    }
    assert.equal(calls, 2);
  });
});

describe('publish snapshot semantics', () => {
  test('unsubscribing during publish does not affect the in-flight event', () => {
    const bus = new EventBus();
    const seen: string[] = [];
    let offB = () => {};
    bus.subscribe('r', () => { seen.push('a'); offB(); });
    offB = bus.subscribe('r', () => { seen.push('b'); });
    bus.publish('r', ev());
    assert.deepEqual(seen, ['a', 'b']);
    bus.publish('r', ev());
    assert.deepEqual(seen, ['a', 'b', 'a']);
  });

  test('subscribing during publish does not receive the in-flight event', () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.subscribe('r', () => {
      seen.push('a');
      bus.subscribe('r', () => { seen.push('late'); });
    });
    bus.publish('r', ev());
    assert.deepEqual(seen, ['a']);
  });
});

describe('max listeners per channel (bugs-1 #62)', () => {
  test('subscribe past the cap throws RangeError and registers nothing', () => {
    const bus = new EventBus({ maxListenersPerChannel: 2 });
    const off1 = bus.subscribe('r', () => {});
    bus.subscribe('r', () => {});
    assert.throws(() => bus.subscribe('r', () => {}), RangeError);
    assert.equal(bus.subscriberCount('r'), 2);
    // Other channels are unaffected.
    bus.subscribe('other', () => {});
    assert.equal(bus.subscriberCount('other'), 1);
    // Freeing a slot allows subscribing again.
    off1();
    bus.subscribe('r', () => {});
    assert.equal(bus.subscriberCount('r'), 2);
  });

  test('repeat subscriptions of one listener count toward the cap', () => {
    const bus = new EventBus({ maxListenersPerChannel: 2 });
    const listener = () => {};
    bus.subscribe('r', listener);
    bus.subscribe('r', listener);
    assert.throws(() => bus.subscribe('r', listener), RangeError);
    assert.equal(bus.subscriberCount('r'), 2);
  });

  test('default cap is finite; Infinity disables it', () => {
    const bus = new EventBus();
    for (let i = 0; i < 100; i += 1) bus.subscribe('r', () => {});
    assert.throws(() => bus.subscribe('r', () => {}), RangeError);

    const uncapped = new EventBus({ maxListenersPerChannel: Infinity });
    for (let i = 0; i < 150; i += 1) uncapped.subscribe('r', () => {});
    assert.equal(uncapped.subscriberCount('r'), 150);
  });

  test('invalid cap values are rejected at construction', () => {
    for (const bad of [0, -1, 1.5, NaN]) {
      assert.throws(() => new EventBus({ maxListenersPerChannel: bad }), RangeError);
    }
  });
});

describe('subscribe argument validation', () => {
  test('non-function listener / empty runId throw and leak no channel', () => {
    const bus = new EventBus();
    assert.throws(
      () => bus.subscribe('r', null as unknown as () => void),
      TypeError,
    );
    assert.throws(() => bus.subscribe('', () => {}), TypeError);
    assert.equal(bus.channelCount, 0);
  });
});
