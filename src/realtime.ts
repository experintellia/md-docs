import * as Y from 'yjs';
import {
  encodeAwarenessUpdate,
  applyAwarenessUpdate,
  type Awareness,
} from 'y-protocols/awareness';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';

const DOC = 0;
const AWARENESS = 1;

/**
 * Live transport over webxdc's *ephemeral* realtime channel: it carries Yjs
 * document updates (so typing shows up instantly) AND awareness (cursors).
 * `y-webxdc` still owns the *persistent* channel for durable / offline catch-up
 * — this sits beside it, untouched.
 *
 * Both transports feed the same Y.Doc, and Yjs is a CRDT, so applying an update
 * from either channel — even the same update twice — converges. That's also why
 * cursors are never stranded: the edit a remote cursor points into arrives on
 * the same fast channel as the cursor itself.
 *
 * One channel carries two message kinds, distinguished by a leading tag byte.
 */
export function connectRealtime(ydoc: Y.Doc, awareness: Awareness): void {
  const { webxdc } = window;
  if (!webxdc.joinRealtimeChannel) return; // experimental; feature-detect per spec

  // Cursor identity yCollab renders with (reads awareness `user.{name,color}`).
  // Colour is a stable hash of the address so each peer keeps one colour.
  const hue = [...webxdc.selfAddr].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 0);
  awareness.setLocalStateField('user', {
    name: webxdc.selfName,
    color: `hsl(${hue} 70% 50%)`,
    // Selection fill: semi-transparent mid-tone so it reads as a tint on both
    // the light and dark editor backgrounds (an opaque pale colour vanished
    // under the light text in dark mode). The viewer's theme isn't known here.
    colorLight: `hsl(${hue} 70% 50% / 0.35)`,
  });

  const channel = webxdc.joinRealtimeChannel();
  // Prefix the tag by allocate-and-set, NOT Uint8Array.of(tag, ...body): spreading
  // body into call arguments overflows the engine's arg-count limit (~64k) for a
  // full-state catch-up of a large doc, throwing RangeError. Small dev payloads
  // never hit it; a real document does.
  const frame = (tag: number, body: Uint8Array): Uint8Array => {
    const out = new Uint8Array(body.length + 1);
    out[0] = tag;
    out.set(body, 1);
    return out;
  };

  channel.setListener((data) => {
    const body = data.subarray(1);
    // Apply DOC frames with `ydoc.clientID` — y-webxdc's "not a local edit"
    // sentinel — so received updates neither echo back out (guard below) nor
    // get queued by the persistent provider, which would re-publish a peer's
    // edits to the chat under OUR name and fire a spurious "updated the
    // document" notification the moment a peer opens the app or types.
    try {
      if (data[0] === DOC) Y.applyUpdate(ydoc, body, ydoc.clientID);
      else applyAwarenessUpdate(awareness, cleanAwarenessUpdate(body), channel);
    } catch (err) {
      // Unauthenticated peer bytes: a truncated or foreign frame throws out of
      // the decoder. Drop it — the durable persistent channel still carries the
      // real document, so there is nothing to recover here. Logged, not silent:
      // a framing bug of our own would otherwise surface only as peer
      // divergence, which no bug report can explain.
      console.warn('realtime: dropped an undecodable frame', err);
    }
  });

  ydoc.on('update', (update: Uint8Array, origin: unknown) => {
    // clientID origin = applied from either channel (realtime above, or
    // y-webxdc's persistent replay). Broadcasting only true local edits also
    // stops redundantly relaying persistent-channel updates onto realtime —
    // every peer receives those via its own persistent channel anyway.
    if (origin !== ydoc.clientID) channel.send(frame(DOC, update));
  });

  awareness.on(
    'update',
    ({ added, updated, removed }: Record<string, number[]>) => {
      const changed = [...added, ...updated, ...removed];
      channel.send(frame(AWARENESS, encodeAwarenessUpdate(awareness, changed)));
    },
  );

  // Late-joiner catch-up: blast our full state once so peers already online
  // merge it. ponytail: full-state, not the sync-protocol step1/step2
  // handshake — fine for small docs / few peers; switch to syncProtocol if an
  // O(peers) full-state storm starts to hurt.
  channel.send(frame(DOC, Y.encodeStateAsUpdate(ydoc)));
}

// A colour as CSS writes one, and nothing else: no `;`, `:` or letters past a
// function name, which is what would turn a value into more declarations.
const COLOR = /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([\d.%\s,/+-]*\))$/i;
// Yjs throws on a negative clock or client when it resolves a position.
const isInt = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0;
// An ID of a Yjs item as JSON: absent, or a {client, clock} pair of integers.
const isId = (v: unknown): boolean =>
  v == null || (typeof v === 'object' && isInt((v as { client?: unknown }).client) && isInt((v as { clock?: unknown }).clock));
// Y.RelativePosition as y-codemirror sends it (relativePositionToJSON).
const isRelPos = (v: unknown): boolean => {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Record<string, unknown>;
  return isId(p.type) && isId(p.item)
    // The only type a cursor points into; any other name makes Yjs create a
    // root type for it, one more per name a peer sends.
    && (p.tname == null || p.tname === 'codemirror')
    && (p.assoc == null || Number.isSafeInteger(p.assoc)); // -1 is legitimate
};

/**
 * A peer's awareness state with anything a modified client could misuse taken
 * out. Awareness is unauthenticated peer JSON, and y-codemirror trusts it:
 * `user.color` and `colorLight` go into a style attribute as they are (CSS
 * injection: a peer could cover the whole app), and a cursor of the wrong
 * shape throws in the remote-selections plugin, which CodeMirror then turns
 * off for the session. What is dropped falls back to y-codemirror's defaults.
 */
export function cleanAwarenessState(state: unknown): unknown {
  if (typeof state !== 'object' || state === null) return state;
  const out = { ...(state as Record<string, unknown>) };
  if (out.user !== undefined) {
    const user = typeof out.user === 'object' && out.user !== null ? { ...(out.user as Record<string, unknown>) } : {};
    for (const key of ['color', 'colorLight']) {
      if (key in user && !(typeof user[key] === 'string' && COLOR.test(user[key] as string))) delete user[key];
    }
    if ('name' in user && typeof user.name !== 'string') delete user.name;
    out.user = user;
  }
  if (out.cursor != null) {
    const c = out.cursor as { anchor?: unknown; head?: unknown };
    if (typeof c !== 'object' || !isRelPos(c.anchor) || !isRelPos(c.head)) delete out.cursor;
  }
  return out;
}

// An awareness update (y-protocols' encoding) with every state cleaned. Throws
// on bytes that don't decode, as applyAwarenessUpdate itself would.
function cleanAwarenessUpdate(update: Uint8Array): Uint8Array {
  const decoder = decoding.createDecoder(update);
  const encoder = encoding.createEncoder();
  const count = decoding.readVarUint(decoder);
  encoding.writeVarUint(encoder, count);
  for (let i = 0; i < count; i++) {
    encoding.writeVarUint(encoder, decoding.readVarUint(decoder)); // clientID
    encoding.writeVarUint(encoder, decoding.readVarUint(decoder)); // clock
    const state = JSON.parse(decoding.readVarString(decoder)) as unknown;
    encoding.writeVarString(encoder, JSON.stringify(cleanAwarenessState(state)));
  }
  return encoding.toUint8Array(encoder);
}
