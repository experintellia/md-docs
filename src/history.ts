import * as Y from 'yjs';
import { toUint8Array } from 'js-base64';

/**
 * Document history, reconstructed from the webxdc update stream.
 *
 * We capture nothing of our own: the webxdc persistent channel already stores
 * every update batch and replays the whole log on each launch (that's how a
 * fresh device catches up — see y-webxdc's `setUpdateListener`). So we just
 * observe that stream and rebuild a timeline, which means edits made while we
 * were offline show up after the fact, the moment the messenger delivers them.
 *
 * The only thing missing from the raw Yjs data is *who* and *when*: that lives
 * in the webxdc envelope, not the update. So we wrap the webxdc object passed to
 * the provider and stamp `{ t, author }` onto each outgoing payload — a few extra
 * bytes that then travel with every version, including historical/offline ones.
 */
/** The earlier version a restore brought back. */
export interface RestoreSource {
  t: number;
  author: string;
}

export interface HistoryVersion {
  t: number;
  author: string;
  /** the full document text as of this version */
  text: string;
  /** characters added / removed vs the previous shown version */
  added: number;
  removed: number;
  /** set when this version was produced by restoring an earlier one */
  restoredFrom?: RestoreSource;
  /** set when `author` only passed these edits on (see History.resend) */
  resent?: boolean;
}

export interface History {
  /** webxdc shim to hand to `new WebxdcProvider({ webxdc })` */
  webxdc: typeof window.webxdc;
  /**
   * The timeline in chronological (receipt) order: each update batch
   * reconstructed to its full text, consecutive no-op batches (identical text)
   * dropped, and per-version char add/remove counts vs the previous shown one.
   * A re-sent version (see resend) is credited to the sender of the next no-op
   * batch, its author's own copy landing late.
   */
  versions(): HistoryVersion[];
  /**
   * Tag the next outgoing batch as a restore of `from`, so the marker travels to
   * every peer alongside the doc edit. Call right before writing the restored
   * text into the doc.
   */
  markRestore(from: RestoreSource): void;
  /**
   * Pass on edits that reached us but maybe not the chat (other people's, from
   * a restored draft) without claiming them: no info line in the chat, no
   * summary, and the timeline shows the batch as re-sent. `document` keeps the
   * chat's title current; it names no one.
   */
  resend(serializedYjsUpdate: string, document: string): void;
  /**
   * For each client, how far its edits reach in the chat log without a gap:
   * what a peer holding only the log can apply. Pending batches count, so an
   * edit the log holds but cannot apply yet is not reported missing.
   */
  chatStateVector(): Map<number, number>;
  /** Whether the chat log holds every deletion that `update` makes. */
  holdsDeletions(update: Uint8Array): boolean;
  onChange(cb: () => void): void;
  /**
   * A status update that edits no document: no info line, no summary, nothing in
   * the timeline. For state that belongs to a person rather than the text (read
   * mode). Peers get it through onSilent, replays included; a listener that
   * registers late is first handed the ones already seen.
   */
  sendSilent(payload: SilentPayload): void;
  onSilent(cb: (payload: SilentPayload) => void): void;
  /**
   * Resolves once the channel's startup replay has been delivered (webxdc's
   * setUpdateListener promise, which y-webxdc discards). Resolves immediately
   * on clients whose setUpdateListener returns void.
   */
  replayed(): Promise<void>;
}

/** A silent update's payload: the fields are the caller's own. */
type SilentPayload = { [key: string]: unknown };

interface Record {
  t: number;
  author: string;
  blob: string; // base64 Yjs updateV2, as the provider serializes it
  restoredFrom?: RestoreSource;
  resent?: boolean;
}

// The provider's payload, plus the metadata our shim injects.
interface HistPayload {
  serializedYjsUpdate?: string;
  t?: number;
  author?: string;
  restoredFrom?: RestoreSource;
  resent?: boolean;
}

/**
 * Poison-batch guard.
 *
 * Applying a batch can abort the whole process rather than throw. yjs reads a
 * struct count straight off the wire — `new Array(numberOfStructs)` in
 * `readClientsStructRefs`, from an unvalidated varuint — so a corrupt or
 * hostile value there makes V8 die with "FATAL ERROR: Allocation failed -
 * JavaScript heap out of memory". That is not a catchable exception, so no
 * try/catch around the decode can help, and y-webxdc applies the same bytes
 * unguarded before we ever see them. The guard therefore has to sit in front of
 * both, and it cannot work by inspecting the batch: telling a poisoned batch
 * from a good one means decoding it, which is the thing that kills us.
 *
 * What makes this worth guarding at all is that the channel replays its whole
 * log on every launch. One such batch kills the app on open, every time, on
 * every peer's device — a permanently unusable document, with no way back from
 * inside the app. So instead of validating: write down the batch we are about
 * to apply, and if that note is still there on the next launch, the process
 * died decoding that batch. If it did on two launches in a row, that batch is
 * what kills us (not a swipe or an out-of-memory kill that happened to land
 * there). Quarantine it and never hand it to the decoder again.
 *
 * The real fix belongs upstream (yjs bounding the count, or y-webxdc guarding
 * the apply); this keeps one bad batch from being fatal in the meantime.
 *
 * Caveat worth knowing: this depends on the note reaching disk before the
 * process dies. Engines commit localStorage out of process (Electron, and
 * multiprocess Android WebView, keep the browser side alive when a renderer
 * aborts, so the note survives); a single-process engine that goes down inside
 * the commit window loses it, leaving the guard ineffective there rather than
 * wrong. Chromium's window is about 5s after the write, and e2e/poison.spec.ts
 * reproduces the loss with --single-process. Whether a real single-process
 * WebView aborts that soon after the note is unverified on-device (#22).
 *
 * ponytail: two synchronous localStorage writes per incoming batch, which on a
 * long startup replay is the whole cost of this guard. Cheap against an
 * unrecoverable failure. If replay latency ever shows up, arm only for batches
 * not already seen rather than dropping the guard.
 */
const POISON_KEY = 'md-docs-poison-batches';

interface PoisonState {
  /** the batch currently being decoded — set before, cleared after */
  pending: string | null;
  /** batches a previous run died on, as many launches in a row as STRIKES */
  bad: string[];
  /** batches the previous launches died on, and how many in a row */
  strikes: { [id: string]: number };
}

// Launches in a row a batch must have died on before it is quarantined. One is
// not proof: the app swiped away, or killed by the OS for memory, mid-replay
// leaves the same note, and a quarantined good batch is lost on this device
// for good, with every later batch of its author that builds on it. A real
// poison batch kills every launch, so this costs it one more crash.
const STRIKES = 2;

function readPoison(): PoisonState {
  try {
    const raw = JSON.parse(localStorage.getItem(POISON_KEY) ?? '{}') as {
      pending?: unknown;
      bad?: unknown;
      strikes?: unknown;
    };
    return {
      pending: typeof raw?.pending === 'string' ? raw.pending : null,
      bad: Array.isArray(raw?.bad)
        ? raw.bad.filter((x: unknown): x is string => typeof x === 'string')
        : [],
      strikes: Object.fromEntries(
        Object.entries(typeof raw?.strikes === 'object' && raw.strikes !== null ? raw.strikes : {} as object)
          .filter((e): e is [string, number] => typeof e[1] === 'number'),
      ),
    };
  } catch {
    // No storage (webview private mode), or a corrupt note: the guard degrades
    // to off rather than taking startup down with it.
    return { pending: null, bad: [], strikes: {} };
  }
}

function writePoison(state: PoisonState): void {
  try {
    localStorage.setItem(POISON_KEY, JSON.stringify(state));
  } catch {
    // As above — an unavailable store disables the guard, nothing more.
  }
}

// A cheap content id for a batch. Not cryptographic: it only has to tell one
// batch apart from the others in this document's log. Changing the format
// retires every existing `bad` entry, so a poisoned batch would crash the app
// once more before being re-quarantined — self-healing, but not free.
function fingerprint(blob: string): string {
  let h = 0;
  for (let i = 0; i < blob.length; i++) h = (Math.imul(h, 31) + blob.charCodeAt(i)) | 0;
  return `${blob.length}:${(h >>> 0).toString(36)}`;
}

export function setupHistory(real: typeof window.webxdc): History {
  // Receipt order, NOT sorted by `t`: the channel delivers updates in a causally
  // consistent serial order, and Yjs needs each prefix to be causally complete to
  // reconstruct it. ponytail: a prefix can still miss a cross-peer dependency under
  // clock skew, making an intermediate version look slightly off — the latest
  // version is always exact. Good enough for a timeline; revisit only if it bites.
  const records: Record[] = [];
  const listeners: Array<() => void> = [];
  const silentListeners: Array<(payload: SilentPayload) => void> = [];
  // Every silent update so far, for a listener that registers after the replay
  // began: the provider calls setUpdateListener before anyone can call
  // onSilent, and a messenger may replay inside that call.
  // ponytail: kept for the session; they are a few bytes each, one per toggle.
  const silentSeen: SilentPayload[] = [];
  const emit = (): void => {
    for (const cb of listeners) {
      try {
        cb();
      } catch (err) {
        // One failing listener must not skip the others, nor escape into the
        // webxdc host's dispatch loop on its way out.
        console.error('history: an onChange listener failed', err);
      }
    }
  };

  const author = real.selfName || 'unknown';
  // A note left behind by the previous run means we never reached the line that
  // clears it: the process died while that batch was decoding. Once that has
  // happened STRIKES launches in a row, the batch is what kills us: quarantine it.
  const poison = readPoison();
  if (poison.pending !== null) {
    const id = poison.pending;
    poison.strikes[id] = (poison.strikes[id] ?? 0) + 1;
    if (poison.strikes[id] >= STRIKES) {
      if (!poison.bad.includes(id)) poison.bad.push(id);
      delete poison.strikes[id];
    }
    poison.pending = null;
    writePoison(poison);
  }
  // Captured from setUpdateListener below; read via History.replayed().
  let replayed: Promise<void> = Promise.resolve();
  // One-shot: set by markRestore(), consumed by the next outgoing batch.
  let pendingRestore: RestoreSource | null = null;

  // setUpdateListener fires for our own sends (echoed back), peers' sends, AND the
  // full startup replay — so it's the single funnel for the whole timeline. We do
  // NOT record in sendUpdate (that would double-count the echo); send only injects.
  //
  // A plain delegating object, NOT a Proxy: in the real Delta Chat client the
  // webxdc methods are read-only, non-configurable properties, and a Proxy `get`
  // trap that returns a *different* setUpdateListener/sendUpdate violates a Proxy
  // invariant and throws ("'get' on proxy: property … is a read-only and
  // non-configurable data property …"). The dev mock's props are configurable, so
  // the Proxy only blew up on a real device. Object.create(real) lets every other
  // read — selfName, selfAddr, … — fall straight through to the native object;
  // defineProperty installs our two overrides as own props (a plain assignment
  // would throw under strict mode when shadowing real's non-writable methods).
  const webxdc = Object.create(real) as typeof window.webxdc;
  Object.defineProperty(webxdc, 'sendUpdate', {
    configurable: true,
    value: (update: { payload: HistPayload }, descr: '') => {
      update.payload.t = Date.now();
      update.payload.author = author;
      if (pendingRestore) {
        update.payload.restoredFrom = pendingRestore;
        pendingRestore = null;
      }
      return (real.sendUpdate as typeof real.sendUpdate)(update as never, descr);
    },
  });
  Object.defineProperty(webxdc, 'setUpdateListener', {
    configurable: true,
    value: (cb: (u: { payload: HistPayload }) => void, serial?: number) => {
      // Each batch is applied as its own Yjs transaction. Applying the startup
      // backlog in one, and skipping the guard note for batches that decoded
      // safely before, were measured and parked: see issue #86 (and #85 for
      // starting from a snapshot instead).
      const wrapped = (u: { payload: HistPayload }): void => {
        const p = u.payload;
        const blob = typeof p?.serializedYjsUpdate === 'string' ? p.serializedYjsUpdate : null;
        let id: string | null = null;
        if (blob !== null) {
          id = fingerprint(blob);
          // Known to have killed a previous run: it never reaches a decoder
          // again, ours or the provider's.
          if (poison.bad.includes(id)) return;
          poison.pending = id;
          writePoison(poison);
        }
        // Not a document batch: hand it to the silent listeners. Not recorded —
        // it is not part of the timeline.
        if (blob === null && p && typeof p === 'object') {
          silentSeen.push(p as SilentPayload);
          for (const silent of silentListeners) {
            try {
              silent(p as SilentPayload);
            } catch (err) {
              console.error('history: a silent-update listener failed', err);
            }
          }
        }
        // The provider first: history is bookkeeping, and a throw from one of
        // our onChange listeners must not stop the document itself from syncing.
        try {
          cb(u);
        } catch (err) {
          // A catchable failure is NOT what the note is for. The note exists to
          // name a batch that ABORTS the process, and an exception here means
          // the opposite — we are still running, so nothing needs quarantining.
          // Leaving it to propagate would both strand the note (quarantining a
          // batch that merely threw, dropping it on this device for good) and
          // end the host's dispatch, losing the rest of the replayed log.
          // Observer errors reach here after the doc was already mutated, which
          // is why the batch is still recorded below.
          console.error('history: the provider failed on a batch', err);
        }
        if (blob !== null) {
          // Cleared on both paths: only an abort, which never unwinds, can
          // leave the note behind. A batch that got through was not what
          // killed an earlier launch, so its strike goes too.
          poison.pending = null;
          delete poison.strikes[id!];
          writePoison(poison);
          records.push({
            t: typeof p.t === 'number' ? p.t : Date.now(),
            author: typeof p.author === 'string' ? p.author : 'unknown',
            blob,
            restoredFrom: p.restoredFrom,
            resent: p.resent === true || undefined,
          });
          emit();
        }
      };
      replayed = Promise.resolve(
        (real.setUpdateListener as typeof real.setUpdateListener)(wrapped as never, serial),
      );
      return replayed;
    },
  });

  // The timeline, built forward as batches arrive and kept between reads.
  // Every version's full text was kept before: hundreds of MB for a long-edited
  // document. Now each version keeps only how it differs from the one before,
  // and every CHECKPOINT-th its whole text, to rebuild the others from.
  // ponytail: the doc lives as long as the page, as the panel does.
  const timelineDoc = new Y.Doc();
  const timeline: HistoryVersion[] = [];
  const steps: Array<{ at: number; cut: number; insert: string }> = [];
  const checkpoints: string[] = [];
  let read = 0;
  let prev = '';
  const textOf = (index: number): string => {
    const base = index - (index % CHECKPOINT);
    let text = checkpoints[base / CHECKPOINT];
    for (let i = base + 1; i <= index; i++) {
      const { at, cut, insert } = steps[i];
      text = text.slice(0, at) + insert + text.slice(at + cut);
    }
    return text;
  };

  // Per client, the clock ranges the log holds, sorted and merged. Scanned
  // forward on demand, like the timeline: a batch is decoded once.
  const held = new Map<number, Array<[number, number]>>();
  let scanned = 0;
  const hold = (client: number, from: number, to: number): void => {
    let ranges = held.get(client);
    if (!ranges) held.set(client, (ranges = []));
    // Usually the next range of a client follows its last one: search from the end.
    let i = ranges.length;
    while (i > 0 && ranges[i - 1][0] > from) i--;
    ranges.splice(i, 0, [from, to]);
    // Merge what now touches or overlaps. A client's list stays short (one
    // range, plus one per gap), so a pass over it is cheap.
    for (let j = 0; j < ranges.length - 1;) {
      if (ranges[j][1] >= ranges[j + 1][0]) {
        ranges[j][1] = Math.max(ranges[j][1], ranges[j + 1][1]);
        ranges.splice(j + 1, 1);
      } else j++;
    }
  };

  return {
    webxdc,
    versions: () => {
      // Forward from where the last read stopped: a batch is applied and
      // diffed once, however often the panel reads the timeline.
      for (; read < records.length; read++) {
        const r = records[read];
        try {
          Y.applyUpdateV2(timelineDoc, toUint8Array(r.blob));
        } catch {
          // A batch we cannot decode (truncated, or written by some other
          // app/format sharing the channel) skips its row rather than throwing
          // the whole timeline away — versions() is called from the update
          // listener, so one bad record would otherwise be permanent.
          continue;
        }
        const text = timelineDoc.getText('codemirror').toString();
        if (text === prev) {
          // Consecutive no-op batches are dropped. One arriving after a re-sent
          // version is usually its author's own send, landing late: credit them.
          // A restore that changes nothing is not.
          // ponytail: any other no-op in that gap (typing then deleting within
          // one batch) takes the credit; check that it covers the re-sent
          // structs if a wrong name ever shows up.
          const last = timeline[timeline.length - 1];
          if (last?.resent && !r.resent && !r.restoredFrom) {
            Object.assign(last, { t: r.t, author: r.author, resent: undefined });
          }
          continue;
        }
        const { p, s } = commonEnds(prev, text);
        const index = timeline.length;
        if (index % CHECKPOINT === 0) checkpoints.push(text);
        // A copy, not a slice: V8 keeps a slice's whole parent string alive,
        // which would be every version's full text again.
        steps.push({ at: p, cut: prev.length - p - s, insert: copyString(text.slice(p, text.length - s)) });
        const version = {
          t: r.t, author: r.author, added: text.length - p - s, removed: prev.length - p - s,
          restoredFrom: r.restoredFrom, resent: r.resent,
        } as HistoryVersion;
        Object.defineProperty(version, 'text', { enumerable: true, get: () => textOf(index) });
        timeline.push(version);
        prev = text;
      }
      return timeline.slice();
    },
    markRestore: (from) => { pendingRestore = from; },
    // Straight to the real sendUpdate: a re-send must not carry off a restore
    // tag meant for the user's next edit.
    resend: (serializedYjsUpdate, document) => {
      const payload: HistPayload = { serializedYjsUpdate, t: Date.now(), author, resent: true };
      (real.sendUpdate as typeof real.sendUpdate)({ payload, document } as never, '');
    },
    chatStateVector: () => {
      for (; scanned < records.length; scanned++) {
        let structs;
        try {
          // Reads the structs without applying them. Safe from the poison
          // guard's abort: a batch is only recorded once the provider survived it.
          structs = Y.decodeUpdateV2(toUint8Array(records[scanned].blob)).structs;
        } catch {
          continue; // undecodable: holds nothing a peer could apply either
        }
        // A Skip is a gap inside a merged batch: those clocks are not held.
        for (const s of structs) if (!(s instanceof Y.Skip)) hold(s.id.client, s.id.clock, s.id.clock + s.length);
      }
      const sv = new Map<number, number>();
      for (const [client, ranges] of held) if (ranges[0][0] === 0) sv.set(client, ranges[0][1]);
      return sv;
    },
    // ponytail: decodes the whole log each time; it is asked only after a merge
    // repair (see merge-repair.ts), which is rare.
    holdsDeletions: (update) => {
      const missing = new Set<string>();
      for (const [client, ranges] of Y.decodeUpdateV2(update).ds.clients) {
        for (const { clock, len } of ranges) {
          for (let i = 0; i < len; i++) missing.add(`${client}:${clock + i}`);
        }
      }
      for (let r = records.length - 1; r >= 0 && missing.size > 0; r--) {
        let deleted;
        try {
          deleted = Y.decodeUpdateV2(toUint8Array(records[r].blob)).ds;
        } catch {
          continue; // undecodable, as above
        }
        for (const id of missing) {
          const [client, clock] = id.split(':').map(Number);
          if (Y.isDeleted(deleted, Y.createID(client, clock))) missing.delete(id);
        }
      }
      return missing.size === 0;
    },
    onChange: (cb) => { listeners.push(cb); },
    // Straight to the real sendUpdate, like resend: no t/author stamp, which
    // would make the update look like a batch of the timeline.
    sendSilent: (payload) => {
      (real.sendUpdate as typeof real.sendUpdate)({ payload } as never, '');
    },
    onSilent: (cb) => {
      for (const p of silentSeen) cb(p);
      silentListeners.push(cb);
    },
    replayed: () => replayed,
  };
}

// Lengths of the common prefix and suffix of two versions; what lies between is
// the edit. Exact for a single contiguous edit; for a batch that edits two
// far-apart spots it covers the span of both — a slight over-count, acceptable
// for ~10s batches whose edits are usually localized.
// ponytail: upgrade to a real word/line diff only if multi-region batches matter.
const BLOCK = 256;

export function commonEnds(prev: string, next: string): { p: number; s: number } {
  const min = Math.min(prev.length, next.length);
  // A block at a time first: comparing two slices is a native compare, where a
  // character at a time was most of a first read of a long timeline.
  let p = 0;
  while (p + BLOCK <= min && prev.slice(p, p + BLOCK) === next.slice(p, p + BLOCK)) p += BLOCK;
  while (p < min && prev[p] === next[p]) p++;
  let s = 0;
  const pe = prev.length;
  const ne = next.length;
  while (s + BLOCK <= min - p && prev.slice(pe - s - BLOCK, pe - s) === next.slice(ne - s - BLOCK, ne - s)) s += BLOCK;
  while (s < min - p && prev[pe - 1 - s] === next[ne - 1 - s]) s++;
  return { p, s };
}

// Versions between two whole texts kept (see setupHistory): rebuilding one
// applies at most this many steps less one.
const CHECKPOINT = 32;

// A string that shares no memory with the one it came from.
function copyString(text: string): string {
  return text.length < 13 ? text : (JSON.parse(JSON.stringify(text)) as string);
}
