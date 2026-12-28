import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { EditorState } from '@codemirror/state';
import { heldReveal, holdReveal, isHeld, revealSelection } from './reveal.ts';

// A mouse button is down from `holdReveal.of(true)` to `holdReveal.of(false)`.
const start = (): EditorState => {
  const state = EditorState.create({ doc: 'one\ntwo\nthree', extensions: heldReveal });
  return state.update({ effects: holdReveal.of(true) }).state;
};

test('the selection from before the press counts until the button is let go', () => {
  let state = start().update({ selection: { anchor: 9 }, userEvent: 'select.pointer' }).state;
  assert.equal(revealSelection(state).main.head, 0);
  state = state.update({ effects: holdReveal.of(false) }).state;
  assert.equal(revealSelection(state).main.head, 9);
});

test('a peer\'s edit moves the held selection with the text', () => {
  let state = EditorState.create({ doc: 'one\ntwo', selection: { anchor: 5 }, extensions: heldReveal });
  state = state.update({ effects: holdReveal.of(true) }).state;
  state = state.update({ changes: { from: 0, insert: 'xx' } }).state;
  assert.ok(isHeld(state));
  assert.equal(revealSelection(state).main.head, 7);
});

test('typing, deleting or moving the caret by other means ends the hold', () => {
  assert.ok(!isHeld(start().update({ changes: { from: 0, insert: 'x' }, userEvent: 'input.type' }).state));
  assert.ok(!isHeld(start().update({ changes: { from: 0, to: 1 }, userEvent: 'delete.backward' }).state));
  assert.ok(!isHeld(start().update({ selection: { anchor: 2 } }).state));
});
