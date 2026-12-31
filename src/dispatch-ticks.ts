import type { ChangeSpec, TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { ySyncFacet } from 'y-codemirror.next';

const BOX_CHAR = /^[ xX]$/;

/**
 * Dispatch a change that ticks or unticks checkboxes, so that merge-repair.ts
 * can tell what replaced what, however often each person ticked.
 *
 * y-codemirror deletes the old text and then inserts the new. Yjs puts that
 * after everything deleted there, so the new character looks the same whether
 * its author replaced one or typed after one that had long been gone. Inserted
 * first, in front of the old one, it records the old one as its right
 * neighbour, and Yjs only ever records one that was there at the time.
 *
 * Not for the numbers of a list: nothing is ever typed between `[` and its
 * character, but at the start of a line people do type (a Tab, a new line),
 * and at the same moment that could land between the new number and its dot.
 *
 * Both steps are one Yjs transaction: one update for peers, one undo step.
 */
export function dispatchTicks(view: EditorView, spec: TransactionSpec): void {
  const { state } = view;
  const sync = state.facet(ySyncFacet) as { ytext: { doc: { transact(f: () => void, origin: unknown): void } } } | undefined;
  const whole = state.update(spec);
  const inserts: ChangeSpec[] = [];
  const old: { from: number; to: number }[] = [];
  whole.changes.iterChanges((from, to, _fromB, _toB, insert) => {
    if (from < to && BOX_CHAR.test(state.sliceDoc(from, to)) && BOX_CHAR.test(insert.toString())
      && state.sliceDoc(from - 1, from) === '[' && state.sliceDoc(to, to + 1) === ']') {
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
