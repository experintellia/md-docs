import type { ChangeSpec, TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { ySyncFacet } from 'y-codemirror.next';

const MARKER = /^(?:\d+|[ xX])$/;

/**
 * Dispatch a change in which list numbers or the character of a checkbox are
 * replaced, so that merge-repair.ts can tell what replaced what.
 *
 * y-codemirror deletes the old text and then inserts the new. Yjs puts that
 * after everything deleted there, so the new character looks the same whether
 * its author replaced one or typed after one that had long been gone. Inserted
 * first, in front of the old one, it records the old one as its right
 * neighbour, and Yjs only ever records one that was there at the time.
 *
 * Both steps are one Yjs transaction: one update for peers, one undo step.
 */
export function replaceMarkers(view: EditorView, spec: TransactionSpec): void {
  const { state } = view;
  const sync = state.facet(ySyncFacet) as { ytext: { doc: { transact(f: () => void, origin: unknown): void } } } | undefined;
  const whole = state.update(spec);
  const inserts: ChangeSpec[] = [];
  const old: { from: number; to: number }[] = [];
  whole.changes.iterChanges((from, to, _fromB, _toB, insert) => {
    if (from < to && MARKER.test(state.sliceDoc(from, to)) && MARKER.test(insert.toString())) {
      inserts.push({ from, insert });
      old.push({ from, to });
    } else inserts.push({ from, to, insert });
  }, true);
  if (!sync || old.length === 0) {
    view.dispatch(whole);
    return;
  }
  sync.ytext.doc.transact(() => {
    const first = state.update({ changes: inserts });
    view.dispatch(first);
    view.dispatch({
      changes: old.map(({ from, to }) => ({ from: first.changes.mapPos(from, 1), to: first.changes.mapPos(to, -1) })),
      selection: whole.newSelection,
      scrollIntoView: whole.scrollIntoView,
      userEvent: 'input',
    });
  }, sync);
}
