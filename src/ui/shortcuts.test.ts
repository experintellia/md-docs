import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { markdownKeymap, moveLineKeymap } from '../commands.ts';
import { defaultKeymap } from '@codemirror/commands';
import { SHORTCUTS, ariaKeys, formatKey, keyLabels } from './shortcuts.ts';

test('formatKey spells a binding the way the platform labels its keys', () => {
  assert.equal(formatKey('Mod-b', false), 'Ctrl+B');
  assert.equal(formatKey('Mod-Shift-x', false), 'Ctrl+Shift+X');
  assert.equal(formatKey('Mod-Shift-8', false), 'Ctrl+Shift+8');
  assert.equal(formatKey('Shift-Tab', false), 'Shift+Tab');
  assert.equal(formatKey('Tab', false), 'Tab');
  assert.equal(formatKey('Ctrl-ArrowUp', false), 'Ctrl+↑');
  assert.equal(formatKey('Alt-ArrowDown', true), '⌥↓');
  // macOS (and iOS with a keyboard): the symbols on its own keys, no plus.
  assert.equal(formatKey('Mod-b', true), '⌘B');
  assert.equal(formatKey('Mod-Shift-x', true), '⌘⇧X');
  assert.equal(formatKey('Shift-Tab', true), '⇧Tab');
});

test('ariaKeys gives aria-keyshortcuts its own spelling', () => {
  assert.equal(ariaKeys('Mod-Shift-x', false), 'Control+Shift+X');
  assert.equal(ariaKeys('Mod-b', true), 'Meta+B');
  assert.equal(ariaKeys('Shift-Tab', false), 'Shift+Tab');
  assert.equal(ariaKeys('Ctrl-ArrowUp', false), 'Control+ArrowUp');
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

test('moving lines is listed with the keys the editor binds', () => {
  const move = SHORTCUTS.find((s) => s.label === 'Move line up or down');
  // Alt+Up/Down is CodeMirror's own (defaultKeymap), the VS Code and Zed keys.
  assert.deepEqual(move?.keys, ['Ctrl-ArrowUp', 'Ctrl-ArrowDown', 'Alt-ArrowUp', 'Alt-ArrowDown']);
  // macOS keeps Ctrl+Up/Down for Mission Control; ⌥↑/⌥↓ is CodeMirror's own.
  assert.deepEqual(move?.mac, ['Alt-ArrowUp', 'Alt-ArrowDown']);
  // As CodeMirror picks a binding's key: `mac` on a Mac, else `key`.
  const bound = (mac: boolean) => new Map([...moveLineKeymap, ...defaultKeymap]
    .map((b) => [mac ? b.mac ?? b.key : b.key, b.run] as const));
  for (const [mac, keys] of [[false, move!.keys], [true, move!.mac!]] as const) {
    const run = bound(mac);
    for (const key of keys) {
      assert.equal(run.get(key)?.name, key.endsWith('Up') ? 'moveLineUp' : 'moveLineDown', `${key} (mac: ${mac})`);
    }
  }
});

test('the help shows an up/down pair as one key', () => {
  const move = SHORTCUTS.find((s) => s.label === 'Move line up or down')!;
  assert.deepEqual(keyLabels(move, false), ['Ctrl+↑/↓', 'Alt+↑/↓']);
  assert.deepEqual(keyLabels(move, true), ['⌥↑/↓']);
  const indent = SHORTCUTS.find((s) => s.keys.includes('Tab'))!;
  assert.deepEqual(keyLabels(indent, false), ['Tab', 'Shift+Tab']);
});
