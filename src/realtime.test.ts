import { test, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import * as Y from 'yjs';
import { Awareness, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { connectRealtime } from './realtime.ts';

// Tier 2: realtime transport behaviour, driven through the public
// `connectRealtime` with a MOCK webxdc. Wire framing: one tag byte, then the
// body; tag 0 = DOC, tag 1 = AWARENESS; the listener reads `data[0]` and
// `data.subarray(1)`. No production code is touched.

type Listener = (data: Uint8Array) => void;

// An Awareness runs a setInterval until destroy(); left running, it keeps this
// file's test process alive forever.
const live: Awareness[] = [];
const track = (a: Awareness): Awareness => (live.push(a), a);
afterEach(() => live.splice(0).forEach((a) => a.destroy()));

interface Harness {
  ydoc: Y.Doc;
  awareness: Awareness;
  sent: Uint8Array[];
  fire: Listener; // the listener connectRealtime registered
}

// Fresh mock window + ydoc/awareness per test so global state can't bleed.
// `withChannel: false` simulates a viewer without the experimental realtime API.
// `text` is the document as it stands when the peer connects.
function setup(withChannel = true, text = ''): Harness {
  const sent: Uint8Array[] = [];
  let listener: Listener = () => {};
  const channel = {
    setListener: (l: Listener) => { listener = l; },
    send: (d: Uint8Array) => { sent.push(d); },
    leave: () => {},
  };
  const webxdc = {
    selfAddr: 'alice@example.com',
    selfName: 'Alice',
    ...(withChannel ? { joinRealtimeChannel: () => channel } : {}),
  };
  (globalThis as unknown as { window: { webxdc: typeof window.webxdc } }).window = {
    webxdc: webxdc as unknown as typeof window.webxdc,
  };

  const ydoc = new Y.Doc();
  ydoc.getText('codemirror').insert(0, text);
  const awareness = track(new Awareness(ydoc));
  connectRealtime(ydoc, awareness);
  return { ydoc, awareness, sent, fire: (data) => listener(data) };
}

const tagCount = (sent: Uint8Array[], tag: number): number =>
  sent.filter((f) => f[0] === tag).length;

test('connect sends a DOC catch-up frame for late joiners', () => {
  const { sent } = setup();
  assert.equal(sent[0][0], 0); // leading byte 0 = DOC
});

test('a local document edit re-broadcasts as a DOC frame', () => {
  const { ydoc, sent } = setup();
  const before = tagCount(sent, 0);
  ydoc.getText('codemirror').insert(0, 'hi');
  assert.ok(tagCount(sent, 0) > before, 'a new DOC frame was sent');
  assert.equal(sent[sent.length - 1][0], 0); // latest frame is DOC
});

test('an incoming DOC frame is applied but not echoed back', () => {
  const { ydoc, sent, fire } = setup();
  const other = new Y.Doc();
  other.getText('codemirror').insert(0, 'remote');
  const frame = Uint8Array.of(0, ...Y.encodeStateAsUpdate(other));

  const before = sent.length;
  fire(frame);

  assert.equal(ydoc.getText('codemirror').toString(), 'remote'); // applied
  assert.equal(sent.length, before); // echo suppressed (origin === channel)
});

test('an incoming DOC frame applies with the provider ignore-origin (ydoc.clientID)', () => {
  // The persistent y-webxdc provider skips updates whose origin is
  // ydoc.clientID; anything else it queues and re-publishes to the chat with a
  // notification. Received realtime frames must carry that sentinel, or every
  // receiver "notifies" when a peer merely opens the app (catch-up blast).
  const { ydoc, fire } = setup();
  const other = new Y.Doc();
  other.getText('codemirror').insert(0, 'remote');
  let origin: unknown;
  ydoc.on('update', (_u: Uint8Array, o: unknown) => { origin = o; });

  fire(Uint8Array.of(0, ...Y.encodeStateAsUpdate(other)));
  assert.equal(origin, ydoc.clientID);
});

test('an awareness change is sent as an AWARENESS frame', () => {
  const { awareness, sent } = setup();
  const before = tagCount(sent, 1);
  awareness.setLocalStateField('cursor', { x: 1 });
  assert.ok(tagCount(sent, 1) > before, 'a tag-1 AWARENESS frame was sent');
});

test('an incoming AWARENESS frame is routed without throwing', () => {
  const { awareness, fire } = setup();
  const peerDoc = new Y.Doc();
  const peer = track(new Awareness(peerDoc));
  peer.setLocalStateField('user', { name: 'Bob' });
  const frame = Uint8Array.of(1, ...encodeAwarenessUpdate(peer, [peer.clientID]));

  assert.doesNotThrow(() => fire(frame));
  assert.ok(awareness.getStates().has(peer.clientID)); // peer state landed
});

test('without joinRealtimeChannel, connect is a no-op and sends nothing', () => {
  const { sent } = setup(false);
  assert.equal(sent.length, 0);
});

// --- Malformed frames -------------------------------------------------------
// The realtime channel is ephemeral and unauthenticated: anything a peer (or a
// future/older version of the app) puts on it lands in the decoders directly.

test('a truncated or foreign frame is dropped, not thrown out of the listener', () => {
  const { ydoc, fire } = setup();
  ydoc.getText('codemirror').insert(0, 'keep me');

  for (const frame of [
    new Uint8Array(0),          // empty: data[0] is undefined
    Uint8Array.of(0),           // DOC tag with no body
    Uint8Array.of(1),           // AWARENESS tag with no body
    Uint8Array.of(0, 1, 2, 3),  // DOC tag, garbage body
    Uint8Array.of(7, 1, 2),     // unknown tag
  ]) {
    assert.doesNotThrow(() => fire(frame), `frame [${frame}]`);
  }
  assert.equal(ydoc.getText('codemirror').toString(), 'keep me', 'document untouched');
});

test('a valid frame still applies after a malformed one', () => {
  // The listener must not be left in a broken state by the bad frame above.
  const { ydoc, fire } = setup();
  fire(Uint8Array.of(0, 1, 2, 3));

  const other = new Y.Doc();
  other.getText('codemirror').insert(0, 'remote');
  fire(Uint8Array.of(0, ...Y.encodeStateAsUpdate(other)));
  assert.equal(ydoc.getText('codemirror').toString(), 'remote');
});

test('the catch-up frame carries the existing document, not an empty one', () => {
  // A late joiner blasts its full state on connect; if that were encoded before
  // the doc was populated, peers would learn nothing from it.
  const { sent } = setup(true, 'already here');

  const peer = new Y.Doc();
  Y.applyUpdate(peer, sent[0].subarray(1));
  assert.equal(peer.getText('codemirror').toString(), 'already here');
});

test('each peer gets a stable colour derived from its address', () => {
  // yCollab renders remote carets from awareness `user.color`; a colour that
  // changed per session would make peers unrecognisable mid-document.
  const { awareness } = setup();
  const user = awareness.getLocalState()!.user as { name: string; color: string; colorLight: string };
  assert.equal(user.name, 'Alice');
  assert.match(user.color, /^hsl\(\d+ 70% 50%\)$/);
  assert.match(user.colorLight, /^hsl\(\d+ 70% 50% \/ 0\.35\)$/);
  assert.equal(setup().awareness.getLocalState()!.user!.color, user.color, 'same address, same hue');
});

test('a large document catches up in one frame instead of overflowing the call stack', () => {
  // Frames were once built as Uint8Array.of(tag, ...body). Spreading a body
  // into call arguments overflows the engine's limit for a real document's
  // full-state catch-up; small test documents never hit it.
  const text = 'x'.repeat(1_000_000);
  const { sent } = setup(true, text);

  const peer = new Y.Doc();
  Y.applyUpdate(peer, sent[0].subarray(1));
  assert.equal(peer.getText('codemirror').toString(), text);
});

// A peer's awareness state, as a modified client could send it.
function peerFrame(state: Record<string, unknown>): Uint8Array {
  const peer = track(new Awareness(new Y.Doc()));
  peer.setLocalState(state);
  const body = encodeAwarenessUpdate(peer, [peer.clientID]);
  const out = new Uint8Array(body.length + 1);
  out[0] = 1;
  out.set(body, 1);
  return out;
}
const onlyPeer = (awareness: Awareness): Record<string, unknown> =>
  [...awareness.getStates()].find(([id]) => id !== awareness.clientID)![1];

test('a peer colour that is not a plain colour is dropped, so it cannot inject CSS', () => {
  // yCollab writes `user.color` into a style attribute as is: `red; position:
  // fixed; …` would let a peer cover the whole app with its own content.
  const { awareness, fire } = setup();
  fire(peerFrame({
    user: { name: 'Mallory', color: 'red; position:fixed; inset:0', colorLight: 'red;width:100vw' },
  }));
  const user = onlyPeer(awareness).user as Record<string, unknown>;
  assert.equal(user.name, 'Mallory');
  assert.equal(user.color, undefined);
  assert.equal(user.colorLight, undefined);
});

test('a well-formed peer state passes through unchanged', () => {
  const { awareness, fire } = setup();
  const state = {
    user: { name: 'Bob', color: 'hsl(120 70% 50%)', colorLight: 'hsl(120 70% 50% / 0.35)' },
    cursor: {
      anchor: { type: { client: 1, clock: 2 }, tname: null, item: { client: 1, clock: 3 }, assoc: 0 },
      head: { type: null, tname: 'codemirror', item: null, assoc: -1 },
    },
  };
  fire(peerFrame(state));
  assert.deepEqual(onlyPeer(awareness), state);
  const hex = setup();
  hex.fire(peerFrame({ user: { name: 'Bob', color: '#30bced', colorLight: '#30bced33' } }));
  assert.equal((onlyPeer(hex.awareness).user as Record<string, unknown>).color, '#30bced');
});

test('a malformed peer cursor or name is dropped, so it cannot crash the cursor plugin', () => {
  const { awareness, fire } = setup();
  fire(peerFrame({
    user: { name: { not: 'text' }, color: 'hsl(1 70% 50%)' },
    cursor: { anchor: { type: { client: 1, clock: 'x' }, item: { client: 'a', clock: {} } }, head: null },
  }));
  const state = onlyPeer(awareness);
  assert.equal(state.cursor, undefined);
  assert.deepEqual(state.user, { color: 'hsl(1 70% 50%)' });
});

test('a peer cursor with a negative clock or a foreign type name is dropped', () => {
  // Y.createAbsolutePositionFromRelativePosition throws on a negative clock,
  // and an unknown type name makes Yjs create a root type for it.
  for (const anchor of [
    { type: null, tname: 'codemirror', item: { client: 1, clock: -5 }, assoc: 0 },
    { type: { client: 1, clock: -2 }, tname: null, item: null, assoc: 0 },
    { type: null, tname: 'somethingelse', item: null, assoc: 0 },
  ]) {
    const { awareness, fire } = setup();
    fire(peerFrame({ cursor: { anchor, head: anchor } }));
    assert.equal(onlyPeer(awareness).cursor, undefined, JSON.stringify(anchor));
  }
});
