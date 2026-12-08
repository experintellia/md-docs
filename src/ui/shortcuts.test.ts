import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { markdownKeymap } from '../commands.ts';
import { SHORTCUTS, ariaKeys, formatKey } from './shortcuts.ts';

test('formatKey spells a binding the way the platform labels its keys', () => {
  assert.equal(formatKey('Mod-b', false), 'Ctrl+B');
  assert.equal(formatKey('Mod-Shift-x', false), 'Ctrl+Shift+X');
  assert.equal(formatKey('Mod-Shift-8', false), 'Ctrl+Shift+8');
  assert.equal(formatKey('Shift-Tab', false), 'Shift+Tab');
  assert.equal(formatKey('Tab', false), 'Tab');
  // macOS (and iOS with a keyboard): the symbols on its own keys, no plus.
  assert.equal(formatKey('Mod-b', true), '⌘B');
  assert.equal(formatKey('Mod-Shift-x', true), '⌘⇧X');
  assert.equal(formatKey('Shift-Tab', true), '⇧Tab');
});

test('ariaKeys gives aria-keyshortcuts its own spelling', () => {
  assert.equal(ariaKeys('Mod-Shift-x', false), 'Control+Shift+X');
  assert.equal(ariaKeys('Mod-b', true), 'Meta+B');
  assert.equal(ariaKeys('Shift-Tab', false), 'Shift+Tab');
});

test('every shortcut of ours is listed in the help', () => {
  const listed = new Set(SHORTCUTS.flatMap((s) => [...s.keys, ...(s.mac ?? [])]));
  // Enter and Backspace continue or drop list markup: typing, not shortcuts.
  const ours = markdownKeymap.map((b) => b.key!).filter((k) => k !== 'Enter' && k !== 'Backspace');
  assert.ok(ours.length >= 7);
  for (const key of ours) assert.ok(listed.has(key), `${key} is listed`);
});

test('undo, redo and indent are listed with the keys their keymaps bind', () => {
  const byLabel = new Map(SHORTCUTS.map((s) => [s.label, s]));
  assert.deepEqual(byLabel.get('Undo')?.keys, ['Mod-z']);
  // Redo is Mod-y on Windows and Linux, Mod-Shift-z on macOS (yUndoManagerKeymap).
  assert.deepEqual(byLabel.get('Redo')?.keys, ['Mod-y']);
  assert.deepEqual(byLabel.get('Redo')?.mac, ['Mod-Shift-z']);
  assert.ok(SHORTCUTS.some((s) => s.keys.includes('Tab')));
  assert.ok(SHORTCUTS.some((s) => s.keys.includes('Shift-Tab')));
});
