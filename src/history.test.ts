import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import * as Y from 'yjs';
import { setupHistory } from './history.ts';

test('history reconstructs versions, dedups no-ops, and counts char changes', () => {
  // Build one updateV2 blob per transaction (a transaction ≈ one webxdc batch).
  const src = new Y.Doc();
  const text = src.getText('codemirror');
  const updates: Uint8Array[] = [];
  src.on('updateV2', (u: Uint8Array) => updates.push(u));
  src.transact(() => text.insert(0, 'hello'));                       // -> "hello"
  src.transact(() => text.insert(5, ' world'));                      // -> "hello world"
  src.transact(() => { text.insert(11, 'X'); text.delete(11, 1); }); // no-op net
  src.transact(() => text.delete(5, 6));                             // -> "hello"
  assert.equal(updates.length, 4, 'four batches captured');

  const b64 = (u: Uint8Array): string => Buffer.from(u).toString('base64');

  // Fake webxdc: capture the wrapped listener + outgoing sends.
  let listener: ((u: { payload: Record<string, unknown> }) => void) | undefined;
  const sent: Array<{ payload: Record<string, unknown> }> = [];
  const real = {
    selfName: 'Alice',
    setUpdateListener: (cb: (u: { payload: Record<string, unknown> }) => void) => {
      listener = cb;
      return Promise.resolve();
    },
    sendUpdate: (u: { payload: Record<string, unknown> }) => { sent.push(u); },
  } as unknown as typeof window.webxdc;

  const history = setupHistory(real);

  // The provider registers its listener through the shim...
  history.webxdc.setUpdateListener(() => {});
  assert.ok(listener, 'listener registered through shim');

  // ...then the channel replays the stored update stream (incl. offline edits).
  const authors = ['Alice', 'Bob', 'Bob', 'Carol'];
  updates.forEach((u, i) => {
    listener!({ payload: { serializedYjsUpdate: b64(u), t: (i + 1) * 1000, author: authors[i] } });
  });

  const v = history.versions();
  // The no-op third batch is dropped; the other three remain.
  assert.deepEqual(v.map((e) => e.text), ['hello', 'hello world', 'hello'], 'texts reconstructed');
  assert.deepEqual(v.map((e) => e.author), ['Alice', 'Bob', 'Carol'], 'authors, no-op dropped');
  assert.deepEqual(v.map((e) => e.t), [1000, 2000, 4000], 'timestamps, no-op dropped');
  assert.deepEqual(v.map((e) => e.added), [5, 6, 0], 'chars added');
  assert.deepEqual(v.map((e) => e.removed), [0, 0, 6], 'chars removed');

  // Outgoing sends get stamped with author + a timestamp so the metadata travels.
  history.webxdc.sendUpdate({ payload: { serializedYjsUpdate: 'x' } } as never, '');
  assert.equal(sent.length, 1, 'send delegated to real webxdc');
  assert.equal(sent[0].payload.author, 'Alice', 'author injected on send');
  assert.equal(typeof sent[0].payload.t, 'number', 'timestamp injected on send');

  // markRestore tags exactly the next outgoing batch (one-shot).
  history.markRestore({ t: 1000, author: 'Alice' });
  history.webxdc.sendUpdate({ payload: { serializedYjsUpdate: 'y' } } as never, '');
  history.webxdc.sendUpdate({ payload: { serializedYjsUpdate: 'z' } } as never, '');
  assert.deepEqual(sent[1].payload.restoredFrom, { t: 1000, author: 'Alice' }, 'restore tag injected');
  assert.equal(sent[2].payload.restoredFrom, undefined, 'restore tag is one-shot');

  // An incoming restore batch surfaces its source in versions().
  src.transact(() => text.insert(5, '!')); // "hello" -> "hello!"
  listener!({ payload: {
    serializedYjsUpdate: b64(updates[4]), t: 5000, author: 'Alice',
    restoredFrom: { t: 1000, author: 'Alice' },
  } });
  const after = history.versions();
  const last = after[after.length - 1];
  assert.equal(last.text, 'hello!', 'restore batch reconstructed');
  assert.deepEqual(last.restoredFrom, { t: 1000, author: 'Alice' }, 'restoredFrom surfaced');
});

test('shim works over a real-client webxdc (read-only, non-configurable methods)', () => {
  // The real Delta Chat webxdc exposes setUpdateListener/sendUpdate as
  // non-writable, non-configurable data properties. A Proxy that returns a
  // different value for them violates a Proxy invariant and throws on a real
  // device (the dev mock's props are configurable, so it never showed up here).
  // This reproduces that shape and asserts the shim wraps it without throwing.
  let listener: ((u: { payload: Record<string, unknown> }) => void) | undefined;
  const sent: Array<{ payload: Record<string, unknown> }> = [];
  const real = {} as unknown as typeof window.webxdc;
  const lock = { writable: false, configurable: false, enumerable: true };
  Object.defineProperties(real, {
    selfName: { ...lock, value: 'Alice' },
    setUpdateListener: { ...lock, value: (cb: typeof listener) => { listener = cb; } },
    sendUpdate: { ...lock, value: (u: { payload: Record<string, unknown> }) => { sent.push(u); } },
  });
  Object.freeze(real);

  const history = setupHistory(real);
  // Reading + calling the overridden methods through the shim must not throw.
  history.webxdc.setUpdateListener(() => {});
  assert.ok(listener, 'listener registered through shim over a frozen webxdc');
  history.webxdc.sendUpdate({ payload: { serializedYjsUpdate: 'x' } } as never, '');
  assert.equal(sent[0].payload.author, 'Alice', 'author injected, delegated to frozen real');
});

// --- Robustness against the wire -------------------------------------------
// Records come off the webxdc channel, so a batch may be truncated or written
// by a different app/version sharing it. versions() is re-run on every update
// and on every render, so one bad record must not become permanent damage.

// Minimal fake webxdc, plus a `fire` that feeds one batch through the shim.
interface Fake {
  real: typeof window.webxdc;
  fire: (payload: Record<string, unknown>) => void;
}

function fakeWebxdc(): Fake {
  let listener: ((u: { payload: Record<string, unknown> }) => void) | undefined;
  const real = {
    selfName: 'Alice',
    setUpdateListener: (cb: (u: { payload: Record<string, unknown> }) => void) => {
      listener = cb;
      return Promise.resolve();
    },
    sendUpdate: () => {},
  } as unknown as typeof window.webxdc;
  return { real, fire: (payload) => listener!({ payload }) };
}

// One updateV2 blob per transaction, base64 as the provider serializes it.
function blobs(edits: Array<(t: Y.Text) => void>): string[] {
  const doc = new Y.Doc();
  const out: string[] = [];
  doc.on('updateV2', (u: Uint8Array) => out.push(Buffer.from(u).toString('base64')));
  for (const edit of edits) doc.transact(() => edit(doc.getText('codemirror')));
  return out;
}

test('a batch that cannot be decoded is skipped, not fatal for the timeline', () => {
  const [first, second] = blobs([
    (t) => t.insert(0, 'hello'),
    (t) => t.insert(5, ' world'),
  ]);
  const { real, fire } = fakeWebxdc();
  const history = setupHistory(real);
  history.webxdc.setUpdateListener(() => {});

  fire({ serializedYjsUpdate: first, t: 1, author: 'Alice' });
  fire({ serializedYjsUpdate: 'not!!valid!!base64', t: 2, author: 'Mallory' }); // junk bytes, yjs throws
  fire({ serializedYjsUpdate: Buffer.from([9, 9, 9, 9]).toString('base64'), t: 3 }); // yjs throws
  fire({ serializedYjsUpdate: second, t: 4, author: 'Bob' });

  const v = history.versions();
  assert.deepEqual(v.map((e) => e.text), ['hello', 'hello world'], 'good batches survive');
  assert.deepEqual(v.map((e) => e.author), ['Alice', 'Bob'], 'bad batches dropped');
});

test('a throwing onChange listener is contained and the rest still run', () => {
  // The history overlay renders from onChange. Notifying before handing the
  // update to the provider meant a render error swallowed the update entirely,
  // so the shared document stopped syncing until the app was restarted. The
  // provider now goes first, AND a failing listener no longer escapes into the
  // webxdc host's dispatch loop or skips the listeners queued behind it.
  const [blob] = blobs([(t) => t.insert(0, 'hi')]);
  const { real, fire } = fakeWebxdc();
  const history = setupHistory(real);
  const received: unknown[] = [];
  history.webxdc.setUpdateListener((u) => { received.push(u); });
  let reachedSecond = false;
  history.onChange(() => { throw new Error('render blew up'); });
  history.onChange(() => { reachedSecond = true; });

  assert.doesNotThrow(() => fire({ serializedYjsUpdate: blob, t: 1, author: 'Alice' }));
  assert.equal(received.length, 1, 'the provider still got the update');
  assert.equal(reachedSecond, true, 'a later listener is not skipped by the failing one');
  assert.deepEqual(history.versions().map((e) => e.text), ['hi'], 'and it was recorded');
});

test('metadata missing from a peer batch falls back instead of showing undefined', () => {
  const [blob] = blobs([(t) => t.insert(0, 'hi')]);
  const { real, fire } = fakeWebxdc();
  const history = setupHistory(real);
  history.webxdc.setUpdateListener(() => {});
  const before = Date.now();
  fire({ serializedYjsUpdate: blob }); // a batch from a version that stamped nothing

  const [v] = history.versions();
  assert.equal(v.author, 'unknown');
  assert.ok(v.t >= before, 'timestamped on receipt');
});

test('a non-Yjs payload on the same channel is ignored outright', () => {
  const { real, fire } = fakeWebxdc();
  const history = setupHistory(real);
  history.webxdc.setUpdateListener(() => {});
  fire({ hello: 'world' });
  fire({ serializedYjsUpdate: 42 }); // wrong type
  assert.deepEqual(history.versions(), []);
});

test('replayed() resolves on a client whose setUpdateListener returns void', () => {
  // The webxdc spec has it return a promise, but not every implementation does;
  // the draft restore is gated on this and must not hang.
  const real = {
    selfName: 'Alice',
    setUpdateListener: () => undefined,
    sendUpdate: () => {},
  } as unknown as typeof window.webxdc;
  const history = setupHistory(real);
  history.webxdc.setUpdateListener(() => {});
  return history.replayed(); // node:test fails the test if this never settles
});

test('selfName missing (a client that does not expose it) stamps "unknown"', () => {
  const sent: Array<{ payload: Record<string, unknown> }> = [];
  const real = {
    setUpdateListener: () => Promise.resolve(),
    sendUpdate: (u: { payload: Record<string, unknown> }) => { sent.push(u); },
  } as unknown as typeof window.webxdc;
  setupHistory(real).webxdc.sendUpdate({ payload: {} } as never, '');
  assert.equal(sent[0].payload.author, 'unknown');
});

test('a re-send claims nothing, leaves a pending restore tag alone, and its author gets the credit', () => {
  let listener: ((u: { payload: Record<string, unknown> }) => void) | undefined;
  const sent: Array<Record<string, unknown> & { payload: Record<string, unknown> }> = [];
  const history = setupHistory({
    selfName: 'Bob',
    setUpdateListener: (cb: typeof listener) => { listener = cb; return Promise.resolve(); },
    sendUpdate: (u: (typeof sent)[number]) => { sent.push(u); },
  } as unknown as typeof window.webxdc);
  history.webxdc.setUpdateListener(() => {});

  history.markRestore({ t: 1, author: 'Bob' });
  history.resend('blob', 'Notes');
  history.webxdc.sendUpdate({ payload: { serializedYjsUpdate: 'next' } } as never, '');
  assert.deepEqual(Object.keys(sent[0]).sort(), ['document', 'payload'], 'no info or summary');
  assert.equal(sent[0].document, 'Notes', 'the title stays current');
  assert.equal(sent[0].payload.resent, true);
  assert.equal(sent[0].payload.author, 'Bob');
  assert.equal(sent[0].payload.restoredFrom, undefined);
  assert.deepEqual(sent[1].payload.restoredFrom, { t: 1, author: 'Bob' }, 'the restore tag waits for the real edit');

  // Bob re-sends Carol's edit; her own batch lands after it.
  const src = new Y.Doc();
  const updates: Uint8Array[] = [];
  src.on('updateV2', (u: Uint8Array) => updates.push(u));
  src.getText('codemirror').insert(0, 'hi');
  const blob = Buffer.from(updates[0]).toString('base64');
  const who = (): Array<[string, number, boolean]> =>
    history.versions().map((v) => [v.author, v.t, v.resent === true]);

  listener!({ payload: { serializedYjsUpdate: blob, t: 2000, author: 'Bob', resent: true } });
  assert.deepEqual(who(), [['Bob', 2000, true]], 'shown as re-sent by Bob');
  listener!({ payload: { serializedYjsUpdate: blob, t: 1500, author: 'Dave', resent: true } });
  assert.deepEqual(who(), [['Bob', 2000, true]], 'another re-send credits nobody');
  listener!({ payload: { serializedYjsUpdate: blob, t: 1700, author: 'Erin', restoredFrom: { t: 2000, author: 'x' } } });
  assert.deepEqual(who(), [['Bob', 2000, true]], 'nor does restoring the version as it stands');
  listener!({ payload: { serializedYjsUpdate: blob, t: 1000, author: 'Carol' } });
  assert.deepEqual(who(), [['Carol', 1000, false]], 'the author, once her own send lands');
});

// A fake channel and `count` batches of random edits to one growing text,
// some of them no-ops, as the channel would replay them.
function randomLog(count: number, seed = 1): { deliver: (from: number, to: number) => void; history: ReturnType<typeof setupHistory> } {
  let s = seed;
  const rnd = (n: number): number => { s = (s * 16807) % 2147483647; return s % n; };
  const src = new Y.Doc();
  const text = src.getText('codemirror');
  const blobs: string[] = [];
  for (let i = 0; i < count; i++) {
    const parts: Uint8Array[] = [];
    const grab = (u: Uint8Array): void => { parts.push(u); };
    src.on('updateV2', grab);
    src.transact(() => {
      const kind = rnd(10);
      if (kind < 6 || text.length < 20) text.insert(rnd(text.length + 1), `word${i} `.repeat(1 + rnd(4)));
      else if (kind < 9) text.delete(rnd(text.length - 10), 1 + rnd(9));
      else { text.insert(0, 'x'); text.delete(0, 1); } // no-op net
    });
    src.off('updateV2', grab);
    blobs.push(Buffer.from(Y.mergeUpdatesV2(parts)).toString('base64'));
  }
  let listener: ((u: { payload: Record<string, unknown> }) => void) | undefined;
  const history = setupHistory({
    selfName: 'Alice',
    setUpdateListener: (cb: typeof listener) => { listener = cb; return Promise.resolve(); },
    sendUpdate: () => {},
  } as unknown as typeof window.webxdc);
  history.webxdc.setUpdateListener(() => {});
  const deliver = (from: number, to: number): void => {
    for (let i = from; i < to; i++) {
      listener!({ payload: { serializedYjsUpdate: blobs[i], t: i * 1000, author: i % 3 ? 'Bob' : 'Carol' } });
    }
  };
  return { deliver, history };
}

const plain = (v: ReturnType<ReturnType<typeof setupHistory>['versions']>): unknown[] =>
  v.map(({ t, author, text, added, removed }) => ({ t, author, text, added, removed }));

test('the timeline is the same whether read once at the end or as batches arrive', () => {
  const once = randomLog(400);
  once.deliver(0, 400);
  const expected = plain(once.history.versions());
  assert.ok(expected.length > 300, 'most batches are versions');

  const growing = randomLog(400);
  for (const [from, to] of [[0, 1], [1, 57], [57, 58], [58, 250], [250, 400]]) {
    growing.deliver(from, to);
    growing.history.versions(); // read in between, as the open panel does
  }
  assert.deepEqual(plain(growing.history.versions()), expected);
  // And in any order of reading the versions' texts.
  const v = growing.history.versions();
  for (const i of [399, 0, 200, 37, 38, 1, v.length - 1, 150]) {
    if (i < v.length) assert.equal(v[i].text, (expected[i] as { text: string }).text, `version ${i}`);
  }
});

test('reading the timeline again only does the new batches', () => {
  // Every read used to rebuild every version from the first batch: seconds
  // on a long-edited document, again for each batch arriving while the
  // panel is open.
  const { deliver, history } = randomLog(1500);
  deliver(0, 1499);
  let started = performance.now();
  history.versions();
  const first = performance.now() - started;
  deliver(1499, 1500);
  started = performance.now();
  const v = history.versions();
  const again = performance.now() - started;
  assert.ok(v.length > 1000);
  assert.ok(again * 20 < first, `first read ${first.toFixed(1)} ms, the next ${again.toFixed(1)} ms`);
});

test('commonEnds finds the same ends a character-by-character scan does', async () => {
  const { commonEnds } = await import('./history.ts');
  const naive = (a: string, b: string): { p: number; s: number } => {
    let p = 0;
    const min = Math.min(a.length, b.length);
    while (p < min && a[p] === b[p]) p++;
    let s = 0;
    while (s < min - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
    return { p, s };
  };
  let seed = 3;
  const rnd = (n: number): number => { seed = (seed * 16807) % 2147483647; return seed % n; };
  const base = Array.from({ length: 3000 }, () => 'ab\n'[rnd(3)]).join('');
  for (let i = 0; i < 300; i++) {
    const at = rnd(base.length);
    const cut = rnd(600);
    const next = base.slice(0, at) + 'ab'.repeat(rnd(300)) + base.slice(at + cut);
    assert.deepEqual(commonEnds(base, next), naive(base, next), `edit ${i}`);
    assert.deepEqual(commonEnds(next, base), naive(next, base), `edit ${i}, reversed`);
  }
  assert.deepEqual(commonEnds('', ''), { p: 0, s: 0 });
  assert.deepEqual(commonEnds('x'.repeat(1000), 'x'.repeat(1000)), { p: 1000, s: 0 });
});

test('a silent update reaches onSilent, stays out of the timeline, and carries no edit info', () => {
  let listener: ((u: { payload: Record<string, unknown> }) => void) | undefined;
  const sent: Array<Record<string, unknown>> = [];
  const real = {
    selfName: 'Alice',
    setUpdateListener: (cb: (u: { payload: Record<string, unknown> }) => void) => {
      listener = cb;
      return Promise.resolve();
    },
    sendUpdate: (u: Record<string, unknown>) => { sent.push(u); },
  } as unknown as typeof window.webxdc;
  const history = setupHistory(real);
  history.webxdc.setUpdateListener(() => {});
  const heard: Array<Record<string, unknown>> = [];
  history.onSilent((p) => heard.push(p));

  const readMode = { addr: 'alice@example.com', on: true };
  history.sendSilent({ readMode });
  assert.deepEqual(sent, [{ payload: { readMode } }], 'no info, summary, or timeline stamp');

  listener!({ payload: { readMode } });
  assert.deepEqual(heard, [{ readMode }]);
  assert.deepEqual(history.versions(), [], 'not a version');
});

test('silent updates replayed before onSilent is registered still reach it', () => {
  // The provider registers first and a messenger may replay synchronously
  // inside that call, before read mode has subscribed.
  const real = {
    selfName: 'Alice',
    setUpdateListener: (cb: (u: { payload: Record<string, unknown> }) => void) => {
      cb({ payload: { readMode: { n: 1 } } });
      cb({ payload: { readMode: { n: 2 } } });
      return Promise.resolve();
    },
    sendUpdate: () => {},
  } as unknown as typeof window.webxdc;
  const history = setupHistory(real);
  history.webxdc.setUpdateListener(() => {});
  const heard: Array<Record<string, unknown>> = [];
  history.onSilent((p) => heard.push(p));
  assert.deepEqual(heard, [{ readMode: { n: 1 } }, { readMode: { n: 2 } }], 'in the order received');
});

test('chatStateVector counts each client up to its first gap, pending batches and merged gaps included', () => {
  const alice = new Y.Doc();
  const bob = new Y.Doc();
  const at = alice.getText('codemirror');
  const batches: Uint8Array[] = [];
  const step = (doc: Y.Doc, edit: () => void): Uint8Array => {
    const sv = Y.encodeStateVector(doc);
    edit();
    return Y.encodeStateAsUpdateV2(doc, sv);
  };
  const a1 = step(alice, () => at.insert(0, 'ab'));     // alice 0..2
  const a2 = step(alice, () => at.insert(2, 'cd'));     // alice 2..4: lost
  const a3 = step(alice, () => at.insert(4, 'ef'));     // alice 4..6
  Y.applyUpdateV2(bob, Y.encodeStateAsUpdateV2(alice));
  const b1 = step(bob, () => bob.getText('codemirror').insert(6, 'g')); // bob 0..1, on top of all of alice's
  batches.push(a1, b1, Y.mergeUpdatesV2([a3]));
  // A merged batch across alice's gap holds a Skip where a2 is.
  batches.push(Y.mergeUpdatesV2([a1, a3]));

  let listener: ((u: { payload: Record<string, unknown> }) => void) | undefined;
  const history = setupHistory({
    selfName: 'Carol',
    setUpdateListener: (cb: typeof listener) => { listener = cb; return Promise.resolve(); },
    sendUpdate: () => {},
  } as unknown as typeof window.webxdc);
  history.webxdc.setUpdateListener(() => {});
  const b64 = (u: Uint8Array): string => Buffer.from(u).toString('base64');
  for (const u of batches) listener!({ payload: { serializedYjsUpdate: b64(u) } });

  const sv = history.chatStateVector();
  assert.equal(sv.get(alice.clientID), 2, 'alice stops at the lost batch, though a later one landed');
  assert.equal(sv.get(bob.clientID), 1, "bob's pending batch counts: the chat holds it");

  listener!({ payload: { serializedYjsUpdate: b64(a2) } }); // the lost batch turns up after all
  assert.equal(history.chatStateVector().get(alice.clientID), 6, 'the gap closes, ranges merge');
});
