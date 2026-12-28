import * as Y from 'yjs';

/**
 * Repairs list markers that two people replaced at the same time.
 *
 * Ticking a task replaces the character in its brackets, and Enter in a
 * numbered list replaces the number of every later item. When two people do
 * either before they see each other's edit, Yjs merges the deletions but keeps
 * both insertions: `[xx]`, or `44.` where both wrote `4.`. This keeps the
 * first of such rivals and deletes the others.
 *
 * It only ever deletes, and always the later of two characters whose order is
 * the same everywhere. So peers who repair the same marker at the same time
 * delete the same characters, and repairs can't double anything themselves.
 *
 * `[xx]` and `44.` can also be typed on purpose, or stand there for a moment
 * while someone edits a marker by hand. So the text alone decides nothing: a
 * character goes only if the Yjs items show that its author and the author of
 * the one before it had not seen each other's.
 */
export interface MergeRepair {
  /**
   * Call once the stored updates have replayed: repairs what they left broken,
   * and from then on each merge as it arrives. Not earlier, since the log may
   * hold the repair as well.
   */
  start(): void;
}

/** Transaction.meta key of a repair that every peer makes by themselves. */
export const SHARED_REPAIR = 'md-docs-shared-repair';
const REPAIR_ORIGIN = Symbol('merge-repair');

/** A run of visible characters, or a deleted item, inside one marker. */
interface Piece { item: Y.Item; from: number; to: number; alive: boolean }

const NUMBER = {
  chars: /^\d$/,
  before: /^[\s>]*(?:(?:[-*+]|\d+[.)])[ \t]+)*$/,
  after: /^[.)](?:[ \t]|$)/,
};
const BOX = {
  chars: /^[ xX]$/,
  before: /^[\s>]*(?:(?:[-*+]|\d+[.)])[ \t]+)+\[$/,
  after: /^\](?:[ \t]|$)/,
};
type Marker = typeof NUMBER;
interface Loser { id: Y.ID; winner: Y.ID; shared: boolean }

const key = (client: number, clock: number): string => `${client}:${clock}`;
const textOf = (item: Y.Item): string | null =>
  !item.deleted && item.content instanceof Y.ContentString ? item.content.str : null;

export function setupMergeRepair(ytext: Y.Text, undoManager: Y.UndoManager): MergeRepair {
  const ydoc = ytext.doc!;
  let started = false;
  // Characters that lost to another, by key, until they are deleted.
  // `shared`: every peer can tell. Otherwise only this session knows.
  let losers = new Map<string, Loser>();
  // Every character that won, for undo (below).
  const winners = new Set<string>();

  /** The marker's characters around `item`, deleted ones included, in order. */
  const markerAround = (item: Y.Item, { chars }: Marker): Piece[] => {
    const pieces: Piece[] = [{ item, from: 0, to: item.length, alive: true }];
    for (const step of ['left', 'right'] as const) {
      for (let n = item[step]; n; n = n[step]) {
        const text = textOf(n);
        let piece: Piece = { item: n, from: 0, to: n.length, alive: false };
        if (text !== null) {
          let len = 0;
          while (len < text.length && chars.test(text[step === 'left' ? text.length - 1 - len : len])) len++;
          if (len === 0) break;
          piece = step === 'left'
            ? { item: n, from: text.length - len, to: text.length, alive: true }
            : { item: n, from: 0, to: len, alive: true };
        }
        if (step === 'left') pieces.unshift(piece);
        else pieces.push(piece);
        if (text !== null && piece.to - piece.from < text.length) break;
      }
    }
    return pieces;
  };

  const indexOf = (id: Y.ID): number | null =>
    Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON({ item: { client: id.client, clock: id.clock } }), ydoc,
    )?.index ?? null;
  const alive = (id: Y.ID): boolean => {
    const item = Y.getItem(ydoc.store, id);
    return item instanceof Y.Item && !item.deleted;
  };

  /** Whether these pieces are the marker of a list item, not digits or an x in the text. */
  const isMarker = (pieces: Piece[], marker: Marker): boolean => {
    const shown = pieces.filter((p) => p.alive);
    const start = indexOf(Y.createID(shown[0].item.id.client, shown[0].item.id.clock + shown[0].from));
    if (start === null) return false;
    const text = ytext.toString();
    const end = start + shown.reduce((n, p) => n + p.to - p.from, 0);
    const lineEnd = text.indexOf('\n', end);
    return marker.before.test(text.slice(text.lastIndexOf('\n', start - 1) + 1, start))
      && marker.after.test(text.slice(end, lineEnd < 0 ? undefined : lineEnd));
  };

  const findRivals = (pieces: Piece[], marker: Marker, tr: Y.Transaction): void => {
    const at = (id: Y.ID | null, missing: number): number => {
      if (!id) return missing;
      const i = pieces.findIndex(({ item }) =>
        item.id.client === id.client && item.id.clock <= id.clock && id.clock < item.id.clock + item.length);
      return i < 0 ? missing : i;
    };
    const isNew = (item: Y.Item): boolean => item.id.clock >= (tr.beforeState.get(item.id.client) ?? 0);
    // Did the author of piece t write it without having seen piece k, before it?
    const unaware = (t: number, k: number): boolean => {
      // An item's origin is the character its author saw to its left. If that
      // is k or something after it, t may still replace, or continue, an
      // earlier edit made without k. One deleted before this transaction says
      // nothing: typing after k also skips over deleted characters.
      for (let i = t; ;) {
        const o = at(pieces[i].item.origin, -1);
        if (o < k) return true;
        if (o === k) return false;
        const { item } = pieces[o];
        if (!isNew(item) && !Y.isDeleted(tr.deleteSet, item.id) && !losers.has(key(item.id.client, item.id.clock))) return false;
        i = o;
      }
    };
    // Ours, and k only arrives now. This settles what the items leave open.
    const ours = (t: number, k: number): boolean =>
      pieces[t].item.id.client === ydoc.clientID && !isNew(pieces[t].item) && isNew(pieces[k].item);
    const kept: number[] = [];
    let checked = false;
    for (let t = 0; t < pieces.length; t++) {
      if (!pieces[t].alive) continue;
      // The right origin is the character k's author saw to its right.
      const rivals = kept.filter((k) => at(pieces[k].item.rightOrigin, Infinity) > t);
      const shared = rivals.find((k) => unaware(t, k));
      const winner = shared ?? rivals.find((k) => ours(t, k));
      if (winner === undefined) {
        kept.push(t);
        continue;
      }
      if (!checked && !isMarker(pieces, marker)) return;
      checked = true;
      const { item, from, to } = pieces[t];
      const won = pieces[winner];
      const winnerId = Y.createID(won.item.id.client, won.item.id.clock + won.from);
      winners.add(key(winnerId.client, winnerId.clock));
      for (let i = from; i < to; i++) {
        losers.set(key(item.id.client, item.id.clock + i), {
          id: Y.createID(item.id.client, item.id.clock + i), winner: winnerId, shared: shared !== undefined,
        });
      }
    }
  };

  // Undoing an edit that lost (or was overwritten since) brings back what it
  // had replaced, next to what stands there now: `[ x]`. What came back goes.
  const dropRestored = (pieces: Piece[], marker: Marker, item: Y.Item): Y.ID[] => {
    const other = pieces.some((p) => p.alive && p.item !== item
      && (marker === BOX || winners.has(key(p.item.id.client, p.item.id.clock + p.from))));
    if (!other || !isMarker(pieces, marker)) return [];
    return Array.from({ length: item.length }, (_, i) => Y.createID(item.id.client, item.id.clock + i));
  };

  const remove = (ids: Y.ID[], shared: boolean): void => {
    if (ids.length === 0) return;
    // Every peer who gets both edits makes a shared repair too. So it is not
    // sent with our edits but applied under the origin that means "from the
    // chat": opening the app announces no edit, and no one gets the deletion
    // before the character that stays (a number would be gone until then).
    // collab.ts passes it on later, quietly, if the chat still lacks it.
    ydoc.transact((tr) => {
      if (shared) tr.meta.set(SHARED_REPAIR, true);
      for (const id of ids) {
        const index = indexOf(id);
        if (index !== null) ytext.delete(index, 1);
      }
    }, shared ? ydoc.clientID : REPAIR_ORIGIN);
  };

  const removeLosers = (): void => {
    // One may be gone since, by a repair in the log or by hand.
    const left = [...losers.values()].filter(({ id, winner }) => alive(id) && alive(winner));
    losers = new Map();
    for (const shared of [true, false]) remove(left.filter((l) => l.shared === shared).map((l) => l.id), shared);
  };

  // Runs for every stored batch at startup, so it looks at new items only, and
  // at the text only once two of them turn out to be rivals.
  ydoc.on('afterTransaction', (tr: Y.Transaction) => {
    const undo = tr.origin === undoManager;
    if (tr.local && !undo) return;
    const restored: Y.ID[] = [];
    for (const [client, clock] of tr.afterState) {
      const before = tr.beforeState.get(client) ?? 0;
      if (clock <= before) continue;
      const structs = ydoc.store.clients.get(client)!;
      for (let i = Y.findIndexSS(structs, before); i < structs.length; i++) {
        const item = structs[i];
        if (!(item instanceof Y.Item) || item.parent !== ytext) continue;
        const text = textOf(item);
        if (text === null) continue;
        const marker = /^\d+$/.test(text) ? NUMBER : BOX.chars.test(text) ? BOX : null;
        if (!marker) continue;
        const pieces = markerAround(item, marker);
        if (pieces.filter((p) => p.alive).length < 2) continue;
        if (undo) restored.push(...dropRestored(pieces, marker, item));
        else findRivals(pieces, marker, tr);
      }
    }
    remove(restored, false);
    if (started) removeLosers();
  });

  return {
    start: () => {
      started = true;
      removeLosers();
    },
  };
}
