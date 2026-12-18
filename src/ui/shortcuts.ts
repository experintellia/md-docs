/**
 * The keyboard shortcuts, as the help and the button tooltips show them.
 * Keys are spelled as CodeMirror binds them (`Mod-Shift-x`); `Mod` is Cmd on
 * macOS and iOS, Ctrl elsewhere. shortcuts.test.ts checks that every binding
 * of `markdownKeymap` is listed here.
 */
export interface Shortcut {
  label: string;
  keys: string[];
  /** Where macOS binds other keys (redo, moving lines). */
  mac?: string[];
}

export const SHORTCUTS: Shortcut[] = [
  { label: 'Bold', keys: ['Mod-b'] },
  { label: 'Italic', keys: ['Mod-i'] },
  { label: 'Strikethrough', keys: ['Mod-Shift-x'] },
  { label: 'Inline code', keys: ['Mod-e'] },
  { label: 'Heading (cycle level)', keys: ['Mod-Shift-h'] },
  { label: 'Bullet list', keys: ['Mod-Shift-8'] },
  { label: 'Checklist item', keys: ['Mod-Shift-c'] },
  { label: 'Indent or outdent a list item', keys: ['Tab', 'Shift-Tab'] },
  { label: 'Move line up or down', keys: ['Ctrl-ArrowUp', 'Ctrl-ArrowDown', 'Alt-ArrowUp', 'Alt-ArrowDown'], mac: ['Alt-ArrowUp', 'Alt-ArrowDown'] },
  { label: 'Undo', keys: ['Mod-z'] },
  // yUndoManagerKeymap and historyKeymap: Mod-y, or Mod-Shift-z on macOS.
  { label: 'Redo', keys: ['Mod-y'], mac: ['Mod-Shift-z'] },
];

/** Like CodeMirror, which binds Mod to Cmd on these. */
export const isMac = (): boolean =>
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform);

const keyName = (k: string): string => (k.length === 1 ? k.toUpperCase() : k);
const ARROWS: Record<string, string> = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→' };

/** `Mod-Shift-x` as a keycap label: `Ctrl+Shift+X`, or `⌘⇧X` on a Mac. */
export function formatKey(key: string, mac = isMac()): string {
  const parts = key.split('-');
  const k = parts.pop()!;
  const last = ARROWS[k] ?? keyName(k);
  if (mac) {
    const sym: Record<string, string> = { Mod: '⌘', Shift: '⇧', Alt: '⌥', Ctrl: '⌃' };
    return parts.map((p) => sym[p] ?? p).join('') + last;
  }
  return [...parts.map((p) => (p === 'Mod' ? 'Ctrl' : p)), last].join('+');
}

/** `Mod-Shift-x` as aria-keyshortcuts wants it: `Control+Shift+X`. */
export function ariaKeys(key: string, mac = isMac()): string {
  const parts = key.split('-');
  const last = keyName(parts.pop()!);
  const mod: Record<string, string> = { Mod: mac ? 'Meta' : 'Control', Ctrl: 'Control' };
  return [...parts.map((p) => mod[p] ?? p), last].join('+');
}

/** The keys a shortcut is pressed with on this platform. */
export const keysOf = (s: Shortcut, mac = isMac()): string[] => (mac && s.mac) || s.keys;

/** The keycaps for a shortcut, with an ArrowUp/ArrowDown pair as one: `Ctrl+↑/↓`. */
export function keyLabels(s: Shortcut, mac = isMac()): string[] {
  const keys = keysOf(s, mac);
  return keys
    .filter((k) => !(k.endsWith('-ArrowDown') && keys.includes(k.replace(/Down$/, 'Up'))))
    .map((k) => {
      const label = formatKey(k, mac);
      return k.endsWith('-ArrowUp') && keys.includes(k.replace(/Up$/, 'Down')) ? `${label}/↓` : label;
    });
}
