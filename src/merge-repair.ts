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
 * `[xx]` and `44.` can also be typed on purpose, or stand there for a moment
 * while someone edits a marker by hand. So the text alone decides nothing. A
 * character goes only if the Yjs items prove that its author had not seen the
 * one before it, nor the other way round. Where they leave that open, the text
 * stays as it is, doubled or not: so a number still can be doubled when both
 * pressed Enter several times without hearing from each other.
 *
 * What goes depends on the document alone, not on how or when it arrived, and
 * is always the later of two characters whose order is the same everywhere. So
 * peers make the same repair, and between them never delete both.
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
  text: /^\d+$/,
  char: /^\d$/,
  before: /^[\s>]*(?:(?:[-*+]|\d+[.)])[ \t]+)*$/,
  after: /^[.)](?:[ \t]|$)/,
};
const BOX = {
  text: /^[ xX]$/,
  char: /^[ xX]$/,
  before: /^[\s>]*(?:(?:[-*+]|\d+[.)])[ \t]+)+\[$/,
  after: /^\](?:[ \t]|$)/,
};
type Marker = typeof NUMBER;

const key = (id: Y.ID): string => `${id.client}:${id.clock}`;
const textOf = (item: Y.Item): string | null =>
  !item.deleted && item.content instanceof Y.ContentString ? item.content.str : null;
/** The marker an item may be a replacement in: it holds nothing else. */
const markerOf = (item: Y.Item): Marker | null => {
  const text = textOf(item);
  return text === null ? null : [NUMBER, BOX].find((m) => m.text.test(text)) ?? null;
};
const idsOf = ({ item, from, to }: Piece): Y.ID[] =>
  Array.from({ length: to - from }, (_, i) => Y.createID(item.id.client, item.id.clock + from + i));

/** The marker's characters around `item`, deleted ones included, in order. */
function markerAround(item: Y.Item, { char }: Marker): Piece[] {
  const sides = (['left', 'right'] as const).map((step) => {
    const pieces: Piece[] = [];
    for (let n = item[step]; n; n = n[step]) {
      const text = textOf(n);
      if (text === null) {
        pieces.push({ item: n, from: 0, to: n.length, alive: false });
        continue;
      }
      let len = 0;
      while (len < text.length && char.test(text[step === 'left' ? text.length - 1 - len : len])) len++;
      if (len > 0) {
        pieces.push({ item: n, alive: true, ...(step === 'left' ? { from: text.length - len, to: text.length } : { from: 0, to: len }) });
      }
      if (len < text.length) break;
    }
    return pieces;
  });
  return [...sides[0].reverse(), { item, from: 0, to: item.length, alive: true }, ...sides[1]];
}

/** The pieces that lost to one before them. */
function losersOf(pieces: Piece[]): Piece[] {
  const at = (id: Y.ID | null, missing: number): number => {
    if (!id) return missing;
    const i = pieces.findIndex(({ item }) =>
      item.id.client === id.client && item.id.clock <= id.clock && id.clock < item.id.clock + item.length);
    return i < 0 ? missing : i;
  };
  // An item records the characters its author saw on either side of it. t,
  // after k, had not seen k if it was put to the right of something before k.
  const unaware = (t: number, k: number): boolean => at(pieces[t].item.origin, -1) < k;
  // And k had not seen t if it was put to the left of something after t; or
  // to the left of one that had not, which it then replaced (dispatch-ticks.ts).
  const replacedWithout = (k: number, t: number): boolean => {
    let right = k;
    while (right < t) right = at(pieces[right].item.rightOrigin, Infinity);
    return right > t;
  };
  const kept: number[] = [];
  const lost: Piece[] = [];
  pieces.forEach((piece, t) => {
    if (!piece.alive) return;
    if (kept.some((k) => unaware(t, k) && replacedWithout(k, t))) lost.push(piece);
    else kept.push(t);
  });
  return lost;
}

export function setupMergeRepair(ytext: Y.Text, undoManager: Y.UndoManager): MergeRepair {
  const ydoc = ytext.doc!;
  let started = false;
  // For undo (below): what this session has seen lose, and the characters next
  // to it when it was written, one of which it had replaced.
  const lost = new Map<string, Y.ID>();

  const indexOf = (id: Y.ID): number | null =>
    Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON({ item: { client: id.client, clock: id.clock } }), ydoc,
    )?.index ?? null;

  /** Whether these pieces are the marker of a list item, not digits or an x in the text. */
  const isMarker = (pieces: Piece[], marker: Marker): boolean => {
    const shown = pieces.filter((p) => p.alive);
    const start = indexOf(idsOf(shown[0])[0]);
    if (start === null) return false;
    const text = ytext.toString();
    const end = start + shown.reduce((n, p) => n + p.to - p.from, 0);
    const lineEnd = text.indexOf('\n', end);
    return marker.before.test(text.slice(start === 0 ? 0 : text.lastIndexOf('\n', start - 1) + 1, start))
      && marker.after.test(text.slice(end, lineEnd < 0 ? undefined : lineEnd));
  };

  const remove = (ids: Map<string, Y.ID>, shared: boolean): void => {
    if (ids.size === 0) return;
    // Every peer who gets both edits makes a shared repair too. So it is not
    // sent with our edits but applied under the origin that means "from the
    // chat": opening the app announces no edit, and no one gets the deletion
    // before the character that stays (a number would be gone until then).
    // collab.ts passes it on later, quietly, if the chat still lacks it.
    ydoc.transact((tr) => {
      if (shared) tr.meta.set(SHARED_REPAIR, true);
      for (const id of ids.values()) {
        const index = indexOf(id);
        if (index !== null) ytext.delete(index, 1);
      }
    }, shared ? ydoc.clientID : REPAIR_ORIGIN);
  };

  const repair = (items: Iterable<Y.Item>): void => {
    const ids = new Map<string, Y.ID>();
    for (const item of items) {
      const marker = markerOf(item);
      if (!marker) continue;
      const pieces = markerAround(item, marker);
      if (pieces.filter((p) => p.alive).length < 2) continue;
      const losers = losersOf(pieces);
      if (losers.length === 0 || !isMarker(pieces, marker)) continue;
      for (const piece of losers) {
        for (const id of idsOf(piece)) {
          ids.set(key(id), id);
        }
        for (const id of [...idsOf(piece), piece.item.origin, piece.item.rightOrigin]) if (id) lost.set(key(id), id);
      }
    }
    remove(ids, true);
  };

  // Undoing our edit after it lost brings back the character it had replaced,
  // next to the one that won: `[x ]`. Redo brings back the loser itself. Either
  // goes again. Nothing else does: every other undo restores what stood there.
  const dropRestored = (items: Y.Item[]): void => {
    if (lost.size === 0) return;
    const ids = new Map<string, Y.ID>();
    const restored = new Set(items);
    for (const item of items) {
      const marker = markerOf(item);
      if (!marker || ids.has(key(item.id))) continue;
      const pieces = markerAround(item, marker);
      const source = pieces.find((p) => p.item.redone && key(p.item.redone) === key(item.id));
      if (!source || !idsOf(source).some((id) => lost.has(key(id)))) continue;
      if (!pieces.some((p) => p.alive && !restored.has(p.item)) || !isMarker(pieces, marker)) continue;
      // All of it: a number can come back in several items.
      for (const id of pieces.filter((p) => p.alive && restored.has(p.item)).flatMap(idsOf)) {
        ids.set(key(id), id);
        // A copy that comes back again by redo or undo goes as well.
        lost.set(key(id), id);
      }
    }
    remove(ids, false);
  };

  ydoc.on('afterTransaction', (tr: Y.Transaction) => {
    const undo = tr.origin === undoManager;
    if (!started || (tr.local && !undo)) return;
    const items: Y.Item[] = [];
    for (const [client, clock] of tr.afterState) {
      const before = tr.beforeState.get(client) ?? 0;
      if (clock <= before) continue;
      const structs = ydoc.store.clients.get(client)!;
      for (let i = Y.findIndexSS(structs, before); i < structs.length; i++) {
        const item = structs[i];
        if (item instanceof Y.Item && item.parent === ytext) items.push(item);
      }
    }
    if (undo) dropRestored(items);
    else repair(items);
  });

  return {
    start: () => {
      started = true;
      // Once over the text as it stands, however long the log was.
      const items: Y.Item[] = [];
      for (let item = ytext._start; item; item = item.right) if (!item.deleted) items.push(item);
      repair(items);
    },
  };
}
