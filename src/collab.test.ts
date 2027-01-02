import { test, after, mock } from 'node:test';
import { strict as assert } from 'node:assert';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import * as Y from 'yjs';
import { fromUint8Array, toUint8Array } from 'js-base64';

GlobalRegistrator.register();
const { createCollab, titleFromMarkdown } = await import('./collab.ts');
after(() => GlobalRegistrator.unregister());

test('titleFromMarkdown reduces a markdown line to plaintext', () => {
  const cases: [string, string][] = [
    ['# My notes', 'My notes'],
    ['### **Draft** `v2`', 'Draft v2'],
    ['- [ ] buy milk', 'buy milk'],
    ['> a quote', 'a quote'],
    ['see [the docs](https://x.y) now', 'see the docs now'],
    ['*emphasis* and __strong__', 'emphasis and strong'],
    ['plain text', 'plain text'],
    // Edge cases: the first line is whatever the user happens to be typing, and
    // the result is the document title shown in the chat list.
    ['![screenshot](shot.png)', 'screenshot'], // image: the `!` is not the title
    ['# ', ''],                                // heading marker, nothing typed yet
    ['', ''],
    ['1. first item', 'first item'],           // ordered list marker
    ['***bold italic***', 'bold italic'],
    ['**unclosed bold', 'unclosed bold'],      // stray markers stripped
    ['# `code` **and** *more*', 'code and more'],
    ['snake_case_name and __init__', 'snake_case_name and init'], // `_` inside a word is text
    ['_über_ größe_ä', 'über größe_ä'],
    ['**_both_** *a*_b_', 'both ab'],
    ['[a](http://x/y_(z)) end', 'a end'],      // parentheses in the URL
    ['[a](u) (b) [c](v)', 'a (b) c'],
  ];
  for (const [input, want] of cases)
    assert.equal(titleFromMarkdown(input), want, `titleFromMarkdown(${JSON.stringify(input)})`);
});

// Regression guard for the spurious "updated the document" notification: the
// localStorage draft restore must wait for the channel replay, so a plain app
// open (draft fully synced) queues nothing, while a genuinely unsent tail
// still re-propagates — with the notification, since that IS a real edit.

const DRAFT_KEY = 'md-docs-draft'; // must match collab.ts
const OWN_KEY = 'md-docs-own-clients'; // must match collab.ts
const KEY = 'codemirror';
interface Sent {
  payload: { serializedYjsUpdate: string; resent?: boolean };
  info?: string;
  summary?: string;
  document?: string;
}

// Minimal webxdc mock: setUpdateListener replays `stored` synchronously and
// resolves (like a real client after catch-up); sendUpdate is captured.
function mockWebxdc(stored: string[]): Sent[] {
  const sent: Sent[] = [];
  (window as unknown as { webxdc: unknown }).webxdc = {
    selfAddr: 'alice@example.com',
    selfName: 'Alice',
    sendUpdate: (u: Sent) => { sent.push(u); },
    setUpdateListener: (cb: (u: { payload: object }) => void) => {
      for (const b of stored) cb({ payload: { serializedYjsUpdate: b } });
      return Promise.resolve();
    },
  };
  return sent;
}

// Let history.replayed().then(applyDraft) run (a macrotask outlasts the chain).
const settle = (): Promise<void> => new Promise((r) => setTimeout(r));

test('a fully-synced draft neither queues nor notifies on plain open', async () => {
  const src = new Y.Doc();
  src.getText(KEY).insert(0, 'hello');
  const b64 = fromUint8Array(Y.encodeStateAsUpdateV2(src));
  localStorage.setItem(DRAFT_KEY, b64);
  const sent = mockWebxdc([b64]); // channel already replayed the same edits

  const collab = createCollab();
  await settle();
  collab.provider.syncToChatPeers();

  assert.equal(sent.length, 0, 'nothing queued → no send, no notification');
  assert.equal(collab.ytext.toString(), 'hello');
  assert.deepEqual(ownIds(), [collab.ydoc.clientID]);
});

// A device that saw `log` reach the chat, then saved a draft of `doc` on top.
function stage(doc: Y.Doc, log: string, own: number[] | null): Sent[] {
  localStorage.setItem(DRAFT_KEY, fromUint8Array(Y.encodeStateAsUpdateV2(doc)));
  if (own) localStorage.setItem(OWN_KEY, JSON.stringify(own));
  else localStorage.removeItem(OWN_KEY);
  return mockWebxdc([log]);
}
const snapshot = (doc: Y.Doc): string => fromUint8Array(Y.encodeStateAsUpdateV2(doc));
const ownIds = (): unknown => JSON.parse(localStorage.getItem(OWN_KEY)!);

// What a peer holding only the chat log plus `sent` would show.
function rebuilt(log: string, sent: Sent[]): string {
  const doc = new Y.Doc();
  for (const b of [log, ...sent.map((u) => u.payload.serializedYjsUpdate)]) Y.applyUpdateV2(doc, toUint8Array(b));
  return doc.getText(KEY).toString();
}

test('our own unsent draft tail re-queues and sends exactly one notifying update', async () => {
  const prev = new Y.Doc(); // our previous session
  prev.getText(KEY).insert(0, 'hello');
  const log = snapshot(prev);
  prev.getText(KEY).insert(5, ' tail'); // its send never reached the channel
  const sent = stage(prev, log, [prev.clientID]);

  const collab = createCollab();
  await settle();
  collab.provider.syncToChatPeers();

  assert.equal(sent.length, 1);
  assert.ok(sent[0].info, 'the notification travels with the real edit');
  assert.ok(sent[0].summary, 'and the summary names us');
  assert.equal(sent[0].payload.resent, undefined);
  assert.equal(collab.ytext.toString(), 'hello tail');
  assert.equal(rebuilt(log, sent), 'hello tail');
  assert.deepEqual(ownIds(), [prev.clientID, collab.ydoc.clientID], 'kept listed: this send can be lost too');
  localStorage.removeItem(DRAFT_KEY);
});

test("someone else's unsent tail is re-sent once, quietly, claiming nothing", async () => {
  // Alice's edit reached us over realtime; her own send hasn't reached the chat.
  const alice = new Y.Doc();
  alice.getText(KEY).insert(0, 'hello');
  const log = snapshot(alice);
  alice.getText(KEY).insert(5, ' from alice');
  const sent = stage(alice, log, [12345]); // an ID of ours with nothing unsent

  const collab = createCollab();
  await settle();
  collab.provider.syncToChatPeers();

  assert.equal(sent.length, 1, 're-sent, and nothing queued to go out under our name');
  const [u] = sent;
  assert.equal(u.payload.resent, true);
  assert.deepEqual([u.info, u.summary], [undefined, undefined], 'no chat line, no summary');
  assert.equal(u.document, 'hello from alice', 'the title stays current');
  assert.equal(collab.ytext.toString(), 'hello from alice');
  assert.equal(rebuilt(log, sent), 'hello from alice', 'the re-send carries the tail');
  assert.deepEqual(ownIds(), [collab.ydoc.clientID], 'an ID with nothing unsent is dropped');
  localStorage.removeItem(DRAFT_KEY);
});

test('a draft from before the own-ID list existed is treated as ours, as it was then', async () => {
  for (const own of [null, 'not json']) {
    const prev = new Y.Doc();
    prev.getText(KEY).insert(0, 'hello');
    const log = snapshot(prev);
    prev.getText(KEY).insert(5, ' tail');
    const sent = stage(prev, log, null);
    if (own) localStorage.setItem(OWN_KEY, own); // unreadable counts as absent

    const collab = createCollab();
    await settle();
    collab.provider.syncToChatPeers();

    assert.equal(sent.length, 1, String(own));
    assert.ok(sent[0].info, `${own}: sent as our edit`);
    assert.equal(rebuilt(log, sent), 'hello tail');
    assert.deepEqual(ownIds(), [prev.clientID, collab.ydoc.clientID], `${own}: listed now, in case this send is lost too`);
  }
  localStorage.removeItem(DRAFT_KEY);
});

test("our unsent edits mixed with someone else's go out once, as ours", async () => {
  const alice = new Y.Doc();
  alice.getText(KEY).insert(0, 'hello');
  const log = snapshot(alice);
  alice.getText(KEY).insert(5, ' alice');
  const prev = new Y.Doc(); // our previous session, which had alice's edit
  Y.applyUpdateV2(prev, Y.encodeStateAsUpdateV2(alice));
  prev.getText(KEY).insert(11, ' and us');
  const sent = stage(prev, log, [prev.clientID]);

  const collab = createCollab();
  await settle();
  collab.provider.syncToChatPeers();

  assert.equal(sent.length, 1);
  assert.ok(sent[0].info);
  assert.equal(sent[0].payload.resent, undefined);
  assert.equal(rebuilt(log, sent), 'hello alice and us');
  assert.deepEqual(ownIds(), [prev.clientID, collab.ydoc.clientID], 'alice is not listed as us');
  localStorage.removeItem(DRAFT_KEY);
});

test("our edit the chat already has, waiting on someone else's lost one, is not sent again as ours", async () => {
  const alice = new Y.Doc(); // her send never reached the chat
  alice.getText(KEY).insert(0, 'hello');
  const prev = new Y.Doc(); // our previous session, which got it over realtime
  Y.applyUpdateV2(prev, Y.encodeStateAsUpdateV2(alice));
  const before = Y.encodeStateVector(prev);
  prev.getText(KEY).insert(5, ' world');
  const log = fromUint8Array(Y.encodeStateAsUpdateV2(prev, before)); // our edit did land
  const sent = stage(prev, log, [prev.clientID]);

  const collab = createCollab();
  await settle();
  collab.provider.syncToChatPeers();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.resent, true, 'only alice is missing, so nothing to claim');
  assert.equal(rebuilt(log, sent), 'hello world', 'and with her text a peer can show ours');
  localStorage.removeItem(DRAFT_KEY);
});

test('an unsent deletion still goes out, quietly: it carries no client ID to call ours', async () => {
  const prev = new Y.Doc();
  prev.getText(KEY).insert(0, 'hello');
  const log = snapshot(prev);
  prev.getText(KEY).delete(4, 1);
  const sent = stage(prev, log, [prev.clientID]);

  const collab = createCollab();
  await settle();
  collab.provider.syncToChatPeers();

  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.resent, true);
  assert.equal(rebuilt(log, sent), 'hell');
  localStorage.removeItem(DRAFT_KEY);
});

// The title goes out with every save, as the document name every peer sees in
// their chat.
async function sentTitle(firstLine: string): Promise<string | undefined> {
  localStorage.removeItem(DRAFT_KEY);
  const sent = mockWebxdc([]);
  const collab = createCollab();
  await settle();
  collab.ytext.insert(0, firstLine + '\nbody');
  collab.provider.syncToChatPeers();
  assert.equal(sent.length, 1);
  return sent[0].document;
}

test('an empty or marker-only first line still yields a title', async () => {
  assert.equal(await sentTitle('#  '), 'Untitled');
  assert.equal(await sentTitle('# ' + 'x'.repeat(200)), 'x'.repeat(60));
});

test('the title never holds half an emoji, which the messenger refuses', async () => {
  // Half a surrogate pair is not valid Unicode: Delta Chat's core fails to
  // parse the update, so nothing is saved while that line stands.
  const x = 'x'.repeat(59);
  assert.equal(await sentTitle(`# ${x}🎉 at home`), `${x}🎉`, 'cut after the emoji, not inside');
  assert.equal(await sentTitle(`# ${x}x🎉`), `${x}x`);
  assert.equal(await sentTitle('# half \ud83c here'), 'half \ufffd here', 'one already in the text');
});

test('a draft that is not valid Yjs data is discarded, not fatal on startup', () => {
  // localStorage is shared with anything else on the origin and survives app
  // upgrades, so the stored blob can be garbage. It must not block the editor.
  localStorage.setItem(DRAFT_KEY, 'this is not base64 yjs data');
  mockWebxdc([]);

  const collab = createCollab();
  return settle().then(() => {
    assert.equal(collab.ytext.toString(), '', 'editor starts empty rather than throwing');
    assert.equal(localStorage.getItem(DRAFT_KEY), null, 'the corrupt draft is dropped');
  });
});

test('with no draft stored the editor starts from the channel replay alone', () => {
  localStorage.removeItem(DRAFT_KEY);
  const src = new Y.Doc();
  src.getText(KEY).insert(0, 'from peers');
  const sent = mockWebxdc([fromUint8Array(Y.encodeStateAsUpdateV2(src))]);

  const collab = createCollab();
  return settle().then(() => {
    collab.provider.syncToChatPeers();
    assert.equal(collab.ytext.toString(), 'from peers');
    assert.equal(sent.length, 0, 'a plain open queues nothing');
    assert.deepEqual(ownIds(), [collab.ydoc.clientID], 'listed before any draft can hold our edits');
  });
});

// --- Draft save failures (issue #23) ---------------------------------------
// setItem throws QuotaExceededError once the origin budget is gone, and
// saveDraft runs from a visibilitychange handler and from a timer — both
// places where an uncaught throw goes nowhere and the crash net silently
// stops working, which is the exact failure it exists to prevent.

// Make selected localStorage methods throw, and return a restore function. The
// WHOLE accessor is replaced: happy-dom's localStorage is a Proxy, so assigning
// to `setItem` (on the instance or on Storage.prototype) is silently dropped
// and a test written that way passes without exercising anything.
function failStorage(
  fail: { getItem?: boolean; setItem?: boolean; removeItem?: boolean },
): () => void {
  const original = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
  const real = window.localStorage;
  const boom = (): never => {
    const err = new Error('QuotaExceededError');
    err.name = 'QuotaExceededError';
    throw err;
  };
  const stub = {
    getItem: (k: string) => (fail.getItem ? boom() : real.getItem(k)),
    setItem: (k: string, v: string) => (fail.setItem ? boom() : real.setItem(k, v)),
    removeItem: (k: string) => (fail.removeItem ? boom() : real.removeItem(k)),
    clear: () => real.clear(),
  };
  Object.defineProperty(window, 'localStorage', { configurable: true, get: () => stub });
  return () => Object.defineProperty(window, 'localStorage', original);
}

// Background the app the way the real handler is driven.
function background(): void {
  Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
  window.dispatchEvent(new Event('visibilitychange'));
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
}

test('a draft save that exceeds quota is contained and reported', async () => {
  localStorage.removeItem(DRAFT_KEY);
  mockWebxdc([]);
  const saves: boolean[] = [];
  const collab = createCollab((ok) => saves.push(ok));
  await settle();
  collab.ytext.insert(0, 'some work worth keeping');

  background();
  assert.ok(localStorage.getItem(DRAFT_KEY), 'the draft was written while storage was healthy');
  assert.deepEqual(saves, [true]);

  const restore = failStorage({ setItem: true });
  try {
    collab.ytext.insert(0, 'more work');
    assert.doesNotThrow(background, 'the throw does not escape the visibilitychange handler');
    assert.deepEqual(saves, [true, false], 'the failure is reported as it happens');
  } finally {
    restore();
  }

  // Recovering clears it again, and the report is what drives the UI.
  background();
  assert.deepEqual(saves, [true, false, true]);
  localStorage.removeItem(DRAFT_KEY);
});

test('storage blocked outright does not stop the editor from starting', async () => {
  // Some engines throw on EVERY access, not just writes — including the
  // getItem that reads the draft during createCollab(). An earlier version of
  // this test only made setItem throw, so it asserted coverage it did not have
  // and passed while startup was still able to die here.
  localStorage.removeItem(DRAFT_KEY);
  mockWebxdc([]);
  const restore = failStorage({ getItem: true, setItem: true, removeItem: true });
  try {
    const saves: boolean[] = [];
    let collab: ReturnType<typeof createCollab> | undefined;
    assert.doesNotThrow(() => { collab = createCollab((ok) => saves.push(ok)); },
      'createCollab survives a store that throws on read');
    await settle();
    collab!.ytext.insert(0, 'typed anyway');
    assert.doesNotThrow(background);
    assert.equal(collab!.ytext.toString(), 'typed anyway', 'editing still works');
    assert.ok(saves.includes(false), 'and the broken net is reported');
  } finally {
    restore();
  }
});

test('a corrupt draft that cannot be removed still leaves saving enabled', async () => {
  // applyDraft drops an undecodable draft. If that removeItem throws, an
  // earlier version never reached `restored = true`, so every later save
  // early-returned: nothing was ever written again and, because the early
  // return happens before the try, nothing was reported either — the status
  // line kept saying "saved" for the rest of the session.
  localStorage.setItem(DRAFT_KEY, 'not valid yjs data');
  mockWebxdc([]);
  const restore = failStorage({ removeItem: true });
  let collab: ReturnType<typeof createCollab>;
  const saves: boolean[] = [];
  try {
    collab = createCollab((ok) => saves.push(ok));
    await settle();
  } finally {
    restore();
  }

  collab!.ytext.insert(0, 'work after a corrupt draft');
  background();
  assert.deepEqual(saves, [true], 'saving is still enabled and still reports');
  assert.ok(localStorage.getItem(DRAFT_KEY), 'and the new draft was written');
  localStorage.removeItem(DRAFT_KEY);
});

test('a beforeunload neither cancels nor closes the app, and still flushes', async () => {
  // y-webxdc cancels beforeunload and closes the window itself 100ms later.
  // Delta Chat Desktop fires a beforeunload when a link click becomes its
  // "Open link?" dialog, so clicking a link closed the app.
  localStorage.removeItem(DRAFT_KEY);
  const sent = mockWebxdc([]);
  const collab = createCollab();
  await settle();
  collab.ytext.insert(0, 'typed right before clicking a link');

  let closed = 0;
  const close = window.close;
  window.close = () => { closed++; };
  try {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    await new Promise((r) => setTimeout(r, 150)); // past y-webxdc's 100ms
    assert.equal(event.defaultPrevented, false, 'the unload is not cancelled');
    assert.equal(closed, 0, 'the app does not close itself');
    assert.ok(sent.some((u) => u.payload.serializedYjsUpdate), 'queued edits are sent');
    assert.ok(localStorage.getItem(DRAFT_KEY), 'and the local draft is written');
  } finally {
    window.close = close;
    localStorage.removeItem(DRAFT_KEY);
  }
});

test('a replay slower than 10 s is waited for before the draft is compared', async () => {
  // The draft is compared with the document to find what never reached the
  // chat. Compared with a half-replayed document, edits the chat already has
  // look unsent and went out again: a duplicate batch for every peer, and
  // others' edits credited to us. Only the page reveal is bounded by 10 s.
  const prev = new Y.Doc();
  prev.getText(KEY).insert(0, 'first');
  const early = snapshot(prev);
  prev.getText(KEY).insert(5, ' second');
  const late = fromUint8Array(Y.encodeStateAsUpdateV2(prev, Y.encodeStateVectorFromUpdateV2(toUint8Array(early))));
  localStorage.setItem(DRAFT_KEY, snapshot(prev));
  localStorage.setItem(OWN_KEY, JSON.stringify([prev.clientID]));

  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const sent: Sent[] = [];
    (window as unknown as { webxdc: unknown }).webxdc = {
      selfAddr: 'alice@example.com',
      selfName: 'Alice',
      sendUpdate: (u: Sent) => { sent.push(u); },
      // A long log on a slow phone: the second half arrives after 12 s.
      setUpdateListener: (cb: (u: { payload: object }) => void) => {
        cb({ payload: { serializedYjsUpdate: early } });
        return new Promise<void>((resolve) => {
          for (let t = 1; t <= 12; t++) {
            setTimeout(() => {
              if (t === 12) {
                cb({ payload: { serializedYjsUpdate: late } });
                resolve();
              }
            }, t * 1000);
          }
        });
      },
    };
    const collab = createCollab();
    for (let t = 0; t < 20; t++) {
      mock.timers.tick(1000);
      await Promise.resolve();
      await Promise.resolve();
    }
    collab.provider.syncToChatPeers();
    assert.equal(collab.ytext.toString(), 'first second');
    assert.deepEqual(sent, [], 'nothing the chat already has goes out again');
  } finally {
    mock.timers.reset();
    localStorage.removeItem(DRAFT_KEY);
  }
});

test('a replay that never settles still restores the draft, after a minute', async () => {
  const prev = new Y.Doc();
  prev.getText(KEY).insert(0, 'unsent');
  localStorage.setItem(DRAFT_KEY, snapshot(prev));
  localStorage.setItem(OWN_KEY, JSON.stringify([prev.clientID]));
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    (window as unknown as { webxdc: unknown }).webxdc = {
      selfAddr: 'alice@example.com',
      selfName: 'Alice',
      sendUpdate: () => {},
      setUpdateListener: () => new Promise<void>(() => {}), // spec violation
    };
    const collab = createCollab();
    for (let t = 0; t < 61; t++) {
      mock.timers.tick(1000);
      await Promise.resolve();
      await Promise.resolve();
    }
    assert.equal(collab.ytext.toString(), 'unsent');
  } finally {
    mock.timers.reset();
    localStorage.removeItem(DRAFT_KEY);
  }
});

test('recovered unsent work is not undone by the first undo', async () => {
  // Re-applied with a tracked origin, the whole recovered tail was one undo
  // step: one Ctrl+Z too many deleted it, for everyone.
  const prev = new Y.Doc();
  prev.getText(KEY).insert(0, 'synced');
  const log = snapshot(prev);
  prev.getText(KEY).insert(6, ' UNSENT WORK');
  const sent = stage(prev, log, [prev.clientID]);

  const collab = createCollab();
  await settle();
  assert.equal(collab.ytext.toString(), 'synced UNSENT WORK');
  collab.undoManager.undo();
  assert.equal(collab.ytext.toString(), 'synced UNSENT WORK', 'nothing of ours to undo yet');
  collab.provider.syncToChatPeers();
  assert.equal(sent.length, 1, 'and the recovered work still goes out, as ours');
  assert.ok(sent[0].info);
  assert.equal(rebuilt(log, sent), 'synced UNSENT WORK');
  localStorage.removeItem(DRAFT_KEY);
});

test('typing while a slow replay finishes is saved to the device with the old draft', async () => {
  // The editor shows after 10 s, but the draft is restored only once the
  // replay ends. A save in between kept nothing, so what was typed then was
  // lost if the phone suspended the app; it may not overwrite the old draft's
  // unsent work either.
  const prev = new Y.Doc();
  prev.getText(KEY).insert(0, 'old unsent');
  localStorage.setItem(DRAFT_KEY, snapshot(prev));
  localStorage.setItem(OWN_KEY, JSON.stringify([prev.clientID]));
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    (window as unknown as { webxdc: unknown }).webxdc = {
      selfAddr: 'alice@example.com',
      selfName: 'Alice',
      sendUpdate: () => {},
      setUpdateListener: () => new Promise<void>(() => {}), // still replaying
    };
    const collab = createCollab();
    for (let t = 0; t < 12; t++) {
      mock.timers.tick(1000);
      await Promise.resolve();
    }
    collab.ytext.insert(0, 'typed ');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    window.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });

    const saved = new Y.Doc();
    Y.applyUpdateV2(saved, toUint8Array(localStorage.getItem(DRAFT_KEY)!));
    const text = saved.getText(KEY).toString();
    assert.ok(text.includes('typed '), `the new typing is saved: ${text}`);
    assert.ok(text.includes('old unsent'), `and the old draft kept: ${text}`);
    assert.ok((ownIds() as number[]).includes(collab.ydoc.clientID), 'and listed as ours');
  } finally {
    mock.timers.reset();
    localStorage.removeItem(DRAFT_KEY);
  }
});

// Issue #39: someone else's edit that reached us over realtime, while their own
// send to the chat was lost. Our edits built on it reach the chat, but a peer
// with only the chat log holds them back, waiting on the missing text. So
// while the app stays open, other people's edits that stay missing from the
// chat for a full check interval are passed on, quietly.

/** A webxdc mock that, like a real client, echoes our own sends to the
 *  listener, and lets a test deliver someone else's batch from the chat. */
function liveWebxdc(): { sent: Sent[]; deliver: (blob: string) => void } {
  const sent: Sent[] = [];
  let listener: ((u: { payload: object }) => void) | undefined;
  (window as unknown as { webxdc: unknown }).webxdc = {
    selfAddr: 'bob@example.com',
    selfName: 'Bob',
    sendUpdate: (u: Sent) => {
      sent.push(u);
      listener?.({ payload: u.payload });
    },
    setUpdateListener: (cb: (u: { payload: object }) => void) => {
      listener = cb;
      return Promise.resolve();
    },
  };
  return { sent, deliver: (blob) => listener?.({ payload: { serializedYjsUpdate: blob } }) };
}

// One pass-on check per macrotask, with the delay set to 0.
const checks = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await settle();
};

/** A watcher (bob) that got alice's 'hello' over realtime only, and then typed
 *  ' world' after it; his own send reached the chat. */
async function watcher(): Promise<{ collab: ReturnType<typeof createCollab>; live: ReturnType<typeof liveWebxdc>; alice: Y.Doc }> {
  localStorage.removeItem(DRAFT_KEY);
  const live = liveWebxdc();
  const collab = createCollab(undefined, () => 0);
  await settle();
  const alice = new Y.Doc();
  alice.getText(KEY).insert(0, 'hello');
  Y.applyUpdate(collab.ydoc, Y.encodeStateAsUpdate(alice), collab.ydoc.clientID); // as realtime.ts does
  collab.ytext.insert(5, ' world');
  collab.provider.syncToChatPeers();
  return { collab, live, alice };
}

const chatOnly = (sent: Sent[]): string => {
  const doc = new Y.Doc();
  for (const u of sent) Y.applyUpdateV2(doc, toUint8Array(u.payload.serializedYjsUpdate));
  return doc.getText(KEY).toString();
};

test("someone else's edit the chat never got is passed on quietly while the app stays open", async () => {
  const { live } = await watcher();
  assert.equal(chatOnly(live.sent), '', 'before: a chat-only peer can show neither edit');

  await checks(3);

  const resent = live.sent.filter((u) => u.payload.resent);
  assert.equal(resent.length, 1, 'passed on once');
  assert.deepEqual([resent[0].info, resent[0].summary], [undefined, undefined], 'claiming nothing');
  assert.equal(resent[0].document, 'hello world', 'the title stays current');
  assert.equal(chatOnly(live.sent), 'hello world', 'now a chat-only peer shows both');
  localStorage.removeItem(DRAFT_KEY);
});

test("nothing is passed on when the author's own send lands within a check interval", async () => {
  const { live, alice } = await watcher();
  await checks(1); // the first check only notes what is missing
  live.deliver(snapshot(alice)); // alice's autosave reaches the chat
  await checks(3);

  assert.deepEqual(live.sent.filter((u) => u.payload.resent), [], 'no duplicate');
  assert.equal(live.sent.length, 1, "only bob's own edit");
  localStorage.removeItem(DRAFT_KEY);
});

test('our own edits are never passed on quietly, and typing alone starts no checks', async () => {
  localStorage.removeItem(DRAFT_KEY);
  const live = liveWebxdc();
  const collab = createCollab(undefined, () => 0);
  await settle();
  collab.ytext.insert(0, 'mine');
  await checks(3);
  collab.ytext.insert(4, ' too'); // queued, not yet flushed
  await checks(3);

  assert.equal(live.sent.length, 0, 'our edits wait for our own send, under our name');
  collab.provider.syncToChatPeers();
  assert.equal(live.sent.length, 1);
  assert.ok(live.sent[0].info);
  localStorage.removeItem(DRAFT_KEY);
});

test('a gap in the chat that we cannot fill passes on nothing, and the checks stop', async () => {
  // A chat-only device holds alice's batch after her lost one as pending. It
  // has nothing to fill the gap with, so sending the pending part again helps
  // no one, and did so every check for as long as the app was open.
  localStorage.removeItem(DRAFT_KEY);
  const live = liveWebxdc();
  const collab = createCollab(undefined, () => 0);
  await settle();
  const alice = new Y.Doc();
  const step = (edit: () => void): string => {
    const sv = Y.encodeStateVector(alice);
    edit();
    return fromUint8Array(Y.encodeStateAsUpdateV2(alice, sv));
  };
  step(() => alice.getText(KEY).insert(0, 'X')); // lost
  live.deliver(step(() => alice.getText(KEY).insert(1, 'ab')));
  const dave = new Y.Doc();
  dave.getText(KEY).insert(0, 'dave');
  live.deliver(fromUint8Array(Y.encodeStateAsUpdateV2(dave))); // arms a check
  await checks(10);

  assert.equal(live.sent.length, 0, 'nothing passed on');
  assert.equal(collab.ytext.toString(), 'dave');
  localStorage.removeItem(DRAFT_KEY);
});

test('edits from others that arrived during the startup replay are checked once it ends', async () => {
  localStorage.removeItem(DRAFT_KEY);
  const sent: Sent[] = [];
  let listener: ((u: { payload: object }) => void) | undefined;
  let finish: () => void = () => {};
  (window as unknown as { webxdc: unknown }).webxdc = {
    selfAddr: 'bob@example.com',
    selfName: 'Bob',
    sendUpdate: (u: Sent) => { sent.push(u); listener?.({ payload: u.payload }); },
    setUpdateListener: (cb: (u: { payload: object }) => void) => {
      listener = cb;
      return new Promise<void>((r) => { finish = r; }); // a slow replay
    },
  };
  const collab = createCollab(undefined, () => 0);
  const alice = new Y.Doc();
  alice.getText(KEY).insert(0, 'hello'); // over realtime, during the replay; her send is lost
  Y.applyUpdate(collab.ydoc, Y.encodeStateAsUpdate(alice), collab.ydoc.clientID);
  finish();
  await settle();
  collab.ytext.insert(5, ' world');
  collab.provider.syncToChatPeers();
  await checks(4);

  assert.equal(chatOnly(sent), 'hello world');
  localStorage.removeItem(DRAFT_KEY);
});

/** The chat log after two people ticked one task without seeing each other. */
function twoTicks(): { ticked: string[]; repair: string } {
  const base = new Y.Doc();
  base.getText(KEY).insert(0, '- [ ] Milk');
  const start = Y.encodeStateAsUpdateV2(base);
  const ticks = [1, 2].map((id) => {
    const doc = new Y.Doc();
    doc.clientID = id;
    Y.applyUpdateV2(doc, start);
    const before = Y.encodeStateVector(doc);
    doc.getText(KEY).delete(3, 1);
    doc.getText(KEY).insert(3, 'x');
    return Y.encodeStateAsUpdateV2(doc, before);
  });
  const merged = new Y.Doc();
  for (const u of [start, ...ticks]) Y.applyUpdateV2(merged, u);
  assert.equal(merged.getText(KEY).toString(), '- [xx] Milk', 'what the log alone adds up to');
  const before = Y.encodeStateVector(merged);
  merged.getText(KEY).delete(4, 1);
  return { ticked: [start, ...ticks].map((u) => fromUint8Array(u)), repair: fromUint8Array(Y.encodeStateAsUpdateV2(merged, before)) };
}

test('a checkbox two people ticked at once is repaired on open, and the chat gets the repair once, quietly', async () => {
  localStorage.removeItem(DRAFT_KEY);
  const { ticked } = twoTicks();
  const live = liveWebxdc();
  const collab = createCollab(undefined, () => 0);
  for (const u of ticked) live.deliver(u);
  await settle();
  assert.equal(collab.ytext.toString(), '- [x] Milk');

  await checks(4);
  collab.provider.syncToChatPeers();
  assert.equal(live.sent.length, 1);
  assert.deepEqual([live.sent[0].payload.resent, live.sent[0].info, live.sent[0].summary], [true, undefined, undefined]);
  assert.equal(collab.history.versions().pop()!.text, '- [x] Milk', 'the history has it too');
  localStorage.removeItem(DRAFT_KEY);
});

test('a repair the chat already has is not sent again', async () => {
  localStorage.removeItem(DRAFT_KEY);
  const { ticked, repair } = twoTicks();
  const live = liveWebxdc();
  const collab = createCollab(undefined, () => 0);
  await settle();
  for (const u of ticked) live.deliver(u); // repaired here as it arrives
  assert.equal(collab.ytext.toString(), '- [x] Milk');
  live.deliver(repair); // someone else's check ran first
  await checks(4);
  assert.equal(live.sent.length, 0);
  assert.equal(collab.ytext.toString(), '- [x] Milk');
  localStorage.removeItem(DRAFT_KEY);
});
