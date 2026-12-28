import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import WebxdcProvider from 'y-webxdc';
import { fromUint8Array, toUint8Array } from 'js-base64';
import { setupHistory, type History } from './history.ts';
import { SHARED_REPAIR, setupMergeRepair } from './merge-repair.ts';
import { createReadModePref, type ReadModePref } from './read-mode.ts';

// localStorage key for the synchronous crash/exit safety net (see below).
const DRAFT_KEY = 'md-docs-draft';
// The origin a recovered draft is applied with; see applyDraft.
const DRAFT_ORIGIN = Symbol('draft');
// How long the draft waits for a replay that never settles; see replayDone.
const REPLAY_CAP = 60_000;
// The Yjs client IDs this device has edited under while those edits may still
// be missing from the chat. Every app start is a new ID; a restored draft's
// unsent tail is ours only if it carries one of these.
const OWN_KEY = 'md-docs-own-clients';
// The last read-mode choice sent, until the log shows it (see read-mode.ts).
const READ_MODE_UNSENT_KEY = 'md-docs-read-mode-unsent';

/** The clients with edits in `update` that `doc` does not have yet. */
function clientsAhead(update: Uint8Array, doc: Y.Doc): number[] {
  // Read from the encoded doc, not Y.encodeStateVector(doc): that leaves out
  // pending edits, ones the chat delivered that wait on edits still missing.
  // Ours would then look unsent. Counting stops at a gap, where a send was lost.
  const have = Y.decodeStateVector(Y.encodeStateVectorFromUpdateV2(Y.encodeStateAsUpdateV2(doc)));
  return [...Y.decodeStateVector(Y.encodeStateVectorFromUpdateV2(update))]
    .filter(([client, clock]) => clock > (have.get(client) ?? 0))
    .map(([client]) => client);
}

/**
 * The shared collaboration state: a Yjs document synced to chat peers via the
 * webxdc persistent channel, plus the pieces `yCollab` needs (text, awareness,
 * undo manager).
 *
 * Durable document sync rides this persistent channel; live typing and remote
 * cursors ride the faster ephemeral realtime channel (see realtime.ts). Both
 * feed this same Y.Doc.
 */
export interface Collab {
  ydoc: Y.Doc;
  ytext: Y.Text;
  awareness: Awareness;
  undoManager: Y.UndoManager;
  provider: WebxdcProvider;
  history: History;
  readMode: ReadModePref;
  /** The startup replay, or 10 s if it never settles. Never rejects. */
  replayed: Promise<void>;
}

/**
 * Reduce a markdown line to plaintext for use as the chat document title.
 * Covers the inline syntax the toolbar can produce: headings, emphasis,
 * inline code, links, and leading list/quote markers. ponytail: deliberately
 * not a full markdown parser — these are the cases that actually occur in a
 * one-line title; widen the regexes if other syntax shows up.
 */
export function titleFromMarkdown(line: string): string {
  return line
    .replace(/^\s*#{1,6}\s+/, '')          // # heading
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '') // - / 1. list marker
    .replace(/^\s*>\s?/, '')               // > blockquote
    .replace(/^\s*\[[ xX]\]\s+/, '')       // [ ] checklist marker
    // [text](url) / ![alt](url) -> inner; the URL may hold (balanced) parentheses
    .replace(/!?\[([^\]]+)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
    // Emphasis and code markers, paired or stray; but `_` inside a word is text.
    .replace(/_+/g, (run, at: number, all: string) =>
      /[\p{L}\p{N}]$/u.test(all.slice(Math.max(0, at - 2), at))
        && /^[\p{L}\p{N}]/u.test(all.slice(at + run.length, at + run.length + 2)) ? run : '')
    .replace(/[*`]/g, '')
    .trim();
}

/**
 * The document title for the chat: the first line as plaintext, at most 60
 * characters. Never half a surrogate pair, neither cut from an emoji nor already
 * in the text: Delta Chat's core can't parse an update that holds one, so
 * nothing would be saved to the chat while that line stands.
 */
function documentTitle(text: string): string {
  const title = titleFromMarkdown(text.split('\n', 1)[0]) || 'Untitled';
  // By code point, so the cut can't fall inside a pair; \p{Cs} is a lone half.
  return [...title].slice(0, 60).join('').replace(/\p{Cs}/gu, '\ufffd');
}

/** How long other people's edits may be missing from the chat before we pass
 *  them on: past their author's 10 s autosave plus chat delivery, which can
 *  take a while by email, and jittered widely so that several open watchers
 *  don't all send. Held for a whole interval first, so 1-2 minutes. */
const passOnDelay = (): number => 60_000 + Math.random() * 60_000;

/**
 * @param onDraftSave notified after every attempt to write the on-device crash
 *   net, so a failure reaches the UI when it happens. A polled getter could not:
 *   the status line is repainted from provider `sync` events, and the flush that
 *   fires one during backgrounding runs BEFORE our visibilitychange handler — so
 *   the very failure this exists to report would have been painted a flush late,
 *   or not at all if the user never came back.
 */
export function createCollab(
  onDraftSave?: (ok: boolean) => void,
  checkDelay: () => number = passOnDelay,
): Collab {
  // Wrap webxdc so every update batch carries author + timestamp, and the
  // version timeline can be rebuilt from the channel's replayed update stream.
  const history = setupHistory(window.webxdc);
  const webxdc = history.webxdc;
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('codemirror');
  // Bound by yCollab to render remote cursors; local cursor state and the
  // peer-to-peer transport are set up in realtime.ts (the realtime channel).
  const awareness = new Awareness(ydoc);
  const undoManager = new Y.UndoManager(ytext);
  const mergeRepair = setupMergeRepair(ytext, undoManager);

  // ponytail: no destroy() — a webxdc app is one long-lived page, nothing to
  // tear down. Saving on close is the provider's visibilitychange flush plus
  // the beforeunload listener below.
  // First line becomes the webxdc document title (shown in the chat), as
  // plaintext — markdown syntax would look like noise in the chat list.
  const title = (): string => documentTitle(ytext.toString());
  // y-webxdc answers beforeunload by cancelling it and closing the window
  // itself 100ms later (a workaround for Delta Chat Desktop #3321, which
  // Desktop's own source now asks apps to drop). So any beforeunload closed the
  // app, also one that never meant to: Desktop fires one when a link click
  // becomes its "Open link?" dialog. The provider is built without that
  // listener; the flush it did is done below, without cancelling or closing.
  const provider = withoutBeforeUnload(() => new WebxdcProvider({
    webxdc,
    ydoc,
    autosaveInterval: 10_000, // matches the webxdc default sendUpdateInterval
    getEditInfo: () => {
      // Compact local date+time of this (the latest) edit; getEditInfo runs at
      // each flush, so `new Date()` is the last-edit moment.
      const when = new Date().toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
      return {
        document: title(),
        summary: `Last edit: ${webxdc.selfName} · ${when}`,
        // Fired once per peer per session (y-webxdc guards it). Generic wording —
        // these are ordinary edits, not necessarily a brand-new document.
        startinfo: `${webxdc.selfName} updated the document`,
      };
    },
  }));

  // The channel's startup replay, or 10 s, whichever comes first; it never
  // rejects. A replay promise that rejects or never settles (spec violation)
  // must not strand the draft, the read-mode choice, or the hidden page.
  const replayed = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 10_000);
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    history.replayed().then(done, done);
  });

  // When to compare the draft with the document: once the replay has really
  // finished. A slow replay (a long log on a slow phone) is not over at 10 s,
  // and compared with a half-replayed document, edits the chat already has
  // look unsent and go out again: a duplicate batch for every peer, others'
  // edits sent as ours, and a longer log for the next, slower replay. Only the
  // page reveal is bounded by 10 s. The cap here is for a replay that never
  // settles (spec violation), which would otherwise leave the crash net off.
  const replayDone = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, REPLAY_CAP);
    const done = (): void => {
      clearTimeout(timer);
      resolve();
    };
    history.replayed().then(done, done);
  });

  // Synchronous local safety net. The provider only persists via the async
  // webxdc.sendUpdate() (autosave loop + visibilitychange/beforeunload flush).
  // On iOS the webview is suspended the instant the app backgrounds, before
  // that async send reaches the messenger, so the un-flushed tail of edits is
  // lost. localStorage.setItem is synchronous and completes before suspension,
  // so we mirror the Yjs state to it and re-apply on load. Re-applying is a
  // no-op once already synced — Yjs is a CRDT, so merge needs no heuristics.

  // Restore is DEFERRED until the channel replay completes: applying the full
  // draft before replay made Yjs treat the whole doc as a fresh local edit,
  // which the provider queued → spurious "updated the document" notification
  // + full-doc re-send on every plain open. After replay, applying the draft
  // is a pure diff: fully-synced → no updateV2 fires (see collab.sync.test.ts)
  // → nothing to send. A genuinely unsent tail still goes out:
  // - Our own edits re-queue, so the next flush sends them under our name, and
  //   that one SHOULD notify.
  // - Other people's edits, which reached us over realtime before their author's
  //   send reached the chat (or never did), go out as a quiet re-send. They
  //   aren't ours to claim, but they're kept: they may exist nowhere else, and
  //   our own later edits can't be applied by a peer that lacks them.
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(DRAFT_KEY);
  } catch (err) {
    // Some engines throw on EVERY storage access, not only when full (Firefox
    // with cookies disabled, a third-party-blocked Chromium iframe). Reading
    // the draft must not be able to stop the editor from starting.
    console.warn('collab: local storage unavailable', err);
    onDraftSave?.(false);
  }
  // null when never written or unreadable: then a draft's unsent edits are
  // treated as ours, as before this key existed (bar a pure deletion, below).
  let own: number[] | null = null;
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(OWN_KEY) ?? 'null');
    if (Array.isArray(ids)) own = ids as number[];
  } catch {
    // Unreadable; see above.
  }
  let restored = false;
  // Our client IDs: this session's, and earlier ones with edits still missing
  // from the chat. Edits under these go out under our name, never passed on.
  const mine = new Set<number>([ydoc.clientID]);
  // Runs before any save, since saveDraft waits for `restored`: this session's
  // ID must be on the list before a draft can hold its edits.
  const markRestored = (stillUnsent: number[]): void => {
    for (const id of stillUnsent) mine.add(id);
    try {
      localStorage.setItem(OWN_KEY, JSON.stringify([...stillUnsent, ydoc.clientID]));
    } catch {
      // Blocked or full; the save path reports it. Our unsent edits would then
      // go out quietly on the next start, still not lost.
    }
    restored = true;
  };
  if (!saved) markRestored([]);
  else {
    const draft = saved;
    const applyDraft = (): void => {
      // Our earlier sessions' IDs stay listed while their edits are missing
      // from the chat: the send queued below can be lost too.
      let stillUnsent: number[] = [];
      try {
        const update = toUint8Array(draft);
        const unsent = clientsAhead(update, ydoc);
        stillUnsent = own ? unsent.filter((id) => own.includes(id)) : unsent;
        // ponytail: a pure deletion carries no client ID, so an unsent one of
        // ours goes out quietly too (data intact, no info line). Telling it
        // apart needs to know which of our sends landed; build that only if
        // the missing line is ever missed.
        if (stillUnsent.length > 0) {
          // An origin the provider queues (anything but our client ID) and the
          // undo manager does not track (it tracks null): the recovered work
          // goes out as ours, but is no undo step, which one Ctrl+Z too many
          // would have deleted for everyone.
          Y.applyUpdateV2(ydoc, update, DRAFT_ORIGIN);
        } else {
          // Our client ID as the origin is what the provider and realtime.ts
          // read as "from the chat": neither queues nor re-broadcasts it.
          const tail: Uint8Array[] = [];
          const grab = (u: Uint8Array): void => { tail.push(u); };
          ydoc.on('updateV2', grab);
          try {
            Y.applyUpdateV2(ydoc, update, ydoc.clientID);
          } finally {
            ydoc.off('updateV2', grab);
          }
          if (tail.length) history.resend(fromUint8Array(Y.mergeUpdatesV2(tail)), title());
        }
      } catch {
        // Corrupt/garbage draft — drop it rather than block startup.
        try {
          localStorage.removeItem(DRAFT_KEY);
        } catch {
          // Blocked or read-only store; the save path reports it.
        }
      } finally {
        // Has to run even when dropping the draft failed. Otherwise every later
        // save early-returns on `!restored` and the net is off for the rest of
        // the session — while the status line still reads "saved".
        markRestored(stillUnsent);
      }
    };
    replayDone.then(applyDraft);
  }

  // Other people's edits can reach us over realtime and never reach the chat:
  // their author's send was lost, and they don't reopen. Our own edits built on
  // them do reach it, and a peer with only the chat log then holds ours back,
  // waiting on the missing text (#39). The draft restore passes them on, but
  // only at the next start. So while the app is open, a check runs a while
  // after edits from others arrive, and passes on, quietly as the restore does,
  // what was already missing from the chat at the check before: held a full
  // interval, so a send that is only slow usually lands first. Every check
  // notes what is missing now, and checks repeat while anything is.
  // ponytail: a lost pure deletion has no clock to miss and isn't detected,
  // though any pass-on carries the full delete set along.
  let live = false;
  let missing: Uint8Array | null = null;
  // Merge repairs that every peer makes alike (see merge-repair.ts). One of them
  // has to send it, or whoever opens the app later would have to repair again,
  // and the history would keep the broken text: the first whose check runs does.
  let repairs: Uint8Array[] = [];
  let checkTimer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    if (live && checkTimer === undefined) checkTimer = setTimeout(check, checkDelay());
  };
  const hasStructs = (update: Uint8Array): boolean => Y.parseUpdateMetaV2(update).to.size > 0;
  const check = (): void => {
    checkTimer = undefined;
    const chat = history.chatStateVector();
    const unsent = repairs.filter((u) => !history.holdsDeletions(u));
    repairs = [];
    if (unsent.length) history.resend(fromUint8Array(Y.mergeUpdatesV2(unsent)), title());
    if (missing) {
      const still = Y.diffUpdateV2(missing, Y.encodeStateVector(chat));
      if (hasStructs(still)) history.resend(fromUint8Array(still), title());
    }
    // Everything above what the chat holds, bar ours: those go out under our name.
    const target = new Map(chat);
    const have = Y.decodeStateVector(Y.encodeStateVector(ydoc));
    for (const id of mine) target.set(id, Math.max(have.get(id) ?? 0, chat.get(id) ?? 0));
    let now = Y.encodeStateAsUpdateV2(ydoc, Y.encodeStateVector(target));
    // The encoding also carries our pending edits: ones the chat delivered
    // that wait on a gap in it. Of a client we hold no more of than the chat,
    // they are the chat's own and can't fill the gap: sending them again
    // helps no one, and would repeat every check.
    const stuck = new Map<number, number>();
    for (const client of Y.parseUpdateMetaV2(now).to.keys()) {
      if ((have.get(client) ?? 0) <= (chat.get(client) ?? 0)) stuck.set(client, Number.MAX_SAFE_INTEGER);
    }
    if (stuck.size) now = Y.diffUpdateV2(now, Y.encodeStateVector(stuck));
    missing = hasStructs(now) ? now : null;
    if (missing) arm();
  };
  ydoc.on('updateV2', (u: Uint8Array, origin: unknown, _doc: Y.Doc, tr: Y.Transaction) => {
    if (tr.meta.has(SHARED_REPAIR)) repairs.push(u);
    // Our client ID as the origin: from the chat, realtime, or the draft.
    if (origin === ydoc.clientID) arm();
  });
  // Not during the startup replay, which is all from the chat; but a realtime
  // edit may have come in meanwhile, so one check once it ends.
  void replayDone.then(() => {
    live = true;
    mergeRepair.start();
    arm();
  });

  // ponytail: snapshots the full doc state as base64 on each save — fine for
  // markdown-sized docs. Switch to an incremental update log only if docs grow
  // large enough to stall the synchronous write (cf. commit 2f71303).
  const saveDraft = () => {
    let state: Uint8Array;
    if (restored) state = Y.encodeStateAsUpdateV2(ydoc);
    else {
      // The draft isn't restored yet: the replay is still running, possibly
      // long after the editor showed. Saving the document alone would clobber
      // the draft's unsent tail, and not saving would lose what is typed
      // meanwhile, so save both, merged. Our ID is listed first, so the next
      // start sends our part as ours.
      try {
        state = Y.mergeUpdatesV2([toUint8Array(saved!), Y.encodeStateAsUpdateV2(ydoc)]);
        localStorage.setItem(OWN_KEY, JSON.stringify([...(own ?? []), ydoc.clientID]));
      } catch {
        return; // A draft that doesn't decode is dropped on restore anyway.
      }
    }
    try {
      localStorage.setItem(DRAFT_KEY, fromUint8Array(state));
      onDraftSave?.(true);
    } catch (err) {
      // Quota exhausted, or storage blocked entirely. This runs from a
      // visibilitychange handler and from a timer, so an uncaught throw here
      // went nowhere and the crash net just stopped working in silence — the
      // one failure it exists to prevent. A failed setItem leaves the PREVIOUS
      // value intact, so we fall back to an older snapshot, not to nothing.
      console.warn('collab: could not save the local draft', err);
      onDraftSave?.(false);
    }
  };

  // The line that fixes the reported iOS loss: a synchronous write the moment
  // the app backgrounds, before the webview is frozen.
  window.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveDraft();
  });
  // The close-time flush y-webxdc's dropped listener did, minus its cancel and
  // close. The send may not get out of a closing window on Desktop; the draft
  // is a synchronous write, so what the send misses is resent on the next open.
  window.addEventListener('beforeunload', () => {
    provider.syncToChatPeers();
    saveDraft();
  });

  // Debounced save on edit, to also cover a hard kill with no visibilitychange.
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  ydoc.on('updateV2', () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveDraft, 1000);
  });

  // Read mode rides status updates, not the document (see read-mode.ts). A
  // choice still in its debounce goes out when the page hides, or on desktop,
  // which closes through beforeunload (y-webxdc holds the window open for its
  // own flush there, which covers this send too).
  const readMode = createReadModePref({
    me: webxdc.selfAddr,
    send: (payload) => history.sendSilent(payload),
    onMessage: (cb) => history.onSilent(cb),
    replayed,
    unsent: {
      load: () => {
        try {
          return JSON.parse(localStorage.getItem(READ_MODE_UNSENT_KEY) ?? 'null');
        } catch {
          return null; // unreadable or corrupt: nothing to resend
        }
      },
      save: (payload) => {
        try {
          if (payload) localStorage.setItem(READ_MODE_UNSENT_KEY, JSON.stringify(payload));
          else localStorage.removeItem(READ_MODE_UNSENT_KEY);
        } catch {
          // Blocked storage: the choice still goes out, just without the net.
        }
      },
    },
  });
  window.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') readMode.flush();
  });
  window.addEventListener('beforeunload', () => readMode.flush());

  return {
    ydoc, ytext, awareness, undoManager, provider, history, readMode, replayed,
  };
}

/**
 * Run `make` with `window.addEventListener` ignoring 'beforeunload', so a
 * library's constructor cannot register one (see the y-webxdc note above).
 * Every other listener is added as usual.
 */
function withoutBeforeUnload<T>(make: () => T): T {
  const add = window.addEventListener;
  window.addEventListener = function (this: Window, type: string, ...rest: unknown[]): void {
    if (type !== 'beforeunload') Reflect.apply(add, this, [type, ...rest]);
  } as typeof window.addEventListener;
  try {
    return make();
  } finally {
    window.addEventListener = add;
  }
}
