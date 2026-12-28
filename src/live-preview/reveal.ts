import { type EditorSelection, type EditorState, StateEffect, StateField } from '@codemirror/state';

// Which selection shows its lines' source. The editor's own, except while a
// mouse button is down: showing the source moves the text, and the button is
// then no longer over what it was pressed on. A click that slipped by a pixel
// became a selection from the old place to the new one, and typing deleted it.
// So the selection from before the press counts until the button is let go.

export const holdReveal = StateEffect.define<boolean>();

export const heldReveal = StateField.define<EditorSelection | null>({
  create: () => null,
  update(held, tr) {
    for (const effect of tr.effects) {
      if (effect.is(holdReveal)) return effect.value ? tr.startState.selection.map(tr.changes) : null;
    }
    if (!held) return null;
    // Something other than the mouse took over: typing, an arrow key, a jump to
    // a footnote. A peer's edit has neither an event nor a selection.
    if (tr.isUserEvent('input') || tr.isUserEvent('delete')) return null;
    if (tr.selection && !tr.isUserEvent('select.pointer')) return null;
    return held.map(tr.changes);
  },
});

export function isHeld(state: EditorState): boolean {
  return (state.field(heldReveal, false) ?? null) !== null;
}

export function revealSelection(state: EditorState): EditorSelection {
  return state.field(heldReveal, false) ?? state.selection;
}
