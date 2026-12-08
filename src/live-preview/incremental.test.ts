import { test, after } from 'node:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { strict as assert } from 'node:assert';
GlobalRegistrator.register(); // the SVG sanitizer parses with DOMParser
after(() => GlobalRegistrator.unregister());
import { EditorSelection, EditorState, type Extension, type StateField } from '@codemirror/state';
import type { DecorationSet } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { mathBlock } from './math.ts';
import { highlight } from './highlight.ts';
import { footnote } from './footnote.ts';
import {
  type BlockWidgets, buildMath, buildMermaid, buildSvg, buildTables, mathField, mermaidField, svgField, tableField,
} from './decorations.ts';

// The block widgets (tables, math, diagrams, SVG) live in state fields over the
// whole document. Rebuilt from scratch on every keystroke and caret move, they
// were half the work of typing in a long document on a phone. These pin that a
// field kept up to date transaction by transaction says exactly what a fresh
// build says, and that a widget nobody touched is not built again.

const FIELDS: Array<[string, StateField<BlockWidgets>, (s: EditorState) => DecorationSet]> = [
  ['tables', tableField, buildTables],
  ['math', mathField, buildMath],
  ['mermaid', mermaidField, buildMermaid],
  ['svg', svgField, buildSvg],
];

function create(doc: string, extra: Extension[] = []): EditorState {
  let state = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, extensions: [mathBlock, highlight, footnote] }),
      FIELDS.map(([, field]) => field),
      extra,
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  state = state.update({}).state; // hand the finished tree to the fields
  assert.equal(syntaxTree(state).length, state.doc.length);
  return state;
}

// A set as plain data: where each decoration sits and what it shows.
function described(set: DecorationSet, state: EditorState): string[] {
  const out: string[] = [];
  set.between(0, state.doc.length, (from, to, deco) => {
    const w = deco.spec.widget as Record<string, unknown> | undefined;
    out.push(`${from}-${to} ${deco.spec.block ? 'block' : 'inline'} ${w?.constructor.name} ${JSON.stringify(w)}`);
  });
  return out;
}

function sameAsFresh(state: EditorState, why: string): void {
  for (const [name, field, build] of FIELDS) {
    assert.deepEqual(described(state.field(field).deco, state), described(build(state), state), `${name}, ${why}`);
  }
}

const BLOCKS = [
  '# Title with $x^2$',
  'Some text with $a+b$ and $$c$$ inline, **bold**.',
  '| a | b |\n|---|---|\n| $1$ | two |\n| 3 | [l](https://e.com) |',
  '$$\n\\frac{1}{2}\n$$',
  '```mermaid\ngraph TD\n  A --> B\n```',
  '```js\nconst x = 1;\n```',
  '<svg width="10" height="10"><rect width="10" height="10"/></svg>',
  '> quote with $q$\n> | t |\n> |---|\n> | $v$ |',
  '- item $i$\n- [ ] task\n\n  | x |\n  |---|\n  | y |',
  'Text[^1] and more.\n\n[^1]: A note with $n$.',
  '---',
];

// Edits that change what the blocks around them parse as.
const EDITS = ['a', '\n', '\n\n', '$', '$$', '|', '```', '```mermaid\n', '<svg>', '>', '- ', '`', ' ', '\n| q |\n|---|\n'];

test('kept up to date edit by edit, the block widgets match a fresh build', () => {
  let seed = 11;
  const rnd = (n: number): number => { seed = (seed * 16807) % 2147483647; return seed % n; };
  const doc = Array.from({ length: 40 }, () => BLOCKS[rnd(BLOCKS.length)]).join('\n\n');
  let state = create(doc);
  sameAsFresh(state, 'at the start');
  for (let step = 0; step < 300; step++) {
    const len = state.doc.length;
    const at = rnd(len + 1);
    const kind = rnd(4);
    const tr = kind === 0
      ? state.update({ selection: EditorSelection.cursor(at) })
      : kind === 1
        ? state.update({ selection: EditorSelection.range(at, Math.min(len, at + rnd(80))) })
        : kind === 2
          ? state.update({ changes: { from: at, to: Math.min(len, at + rnd(12)) }, selection: EditorSelection.cursor(at) })
          : state.update({ changes: { from: at, insert: EDITS[rnd(EDITS.length)] }, selection: EditorSelection.cursor(at + 1) });
    state = tr.state;
    ensureSyntaxTree(state, state.doc.length, 5000);
    state = state.update({}).state;
    sameAsFresh(state, `after step ${step}`);
  }
});

test('typing away from a table keeps the table widget it had', () => {
  const doc = `${'Some paragraph text.\n\n'.repeat(20)}| a | b |\n|---|---|\n| 1 | $2$ |\n\n$$\nx\n$$\n\n${'More text.\n\n'.repeat(20)}`;
  let state = create(doc);
  const widgets = (s: EditorState): unknown[] => FIELDS.flatMap(([, field]) => {
    const out: unknown[] = [];
    s.field(field).deco.between(0, s.doc.length, (_f, _t, d) => { out.push(d.spec.widget); });
    return out;
  });
  const before = widgets(state);
  assert.equal(before.length, 2, 'a table and a $$ block');
  for (let i = 0; i < 5; i++) {
    state = state.update({ changes: { from: 5 + i, insert: 'x' }, selection: EditorSelection.cursor(6 + i) }).state;
  }
  state = state.update({ selection: EditorSelection.cursor(state.doc.length - 3) }).state;
  const after = widgets(state);
  assert.equal(after.length, 2);
  after.forEach((w, i) => assert.equal(w, before[i], 'the same widget, not built again'));
});

test('read mode still rebuilds, so footnote numbers in a table follow remote edits', () => {
  // In read mode a table's footnote references show numbers, which depend on
  // the whole document: no widget there may be kept from before.
  let state = create('A[^b] and B[^a].\n\n| x |\n|---|\n| see[^a] |\n\n[^a]: one\n[^b]: two', [EditorState.readOnly.of(true)]);
  sameAsFresh(state, 'read mode');
  state = state.update({ changes: { from: 0, insert: 'C[^a] ' } }).state;
  ensureSyntaxTree(state, state.doc.length, 5000);
  state = state.update({}).state;
  sameAsFresh(state, 'read mode, after a remote edit renumbers');
});

test('an edit in an indented SVG\'s indent moves the image with it', () => {
  // The image starts at the line, before the indent. A peer's edit there, the
  // caret far away, left the kept image a space off: the indent showing above
  // it, or the line break before it swallowed.
  const svg = '<svg viewBox="0 0 1 1"><rect width="1" height="1"/></svg>';
  for (const [doc, change] of [
    [`para\n\n  ${svg}\n\ntail`, { from: 6, insert: ' ' }],
    [`para\n\n  ${svg}\n\ntail`, { from: 6, to: 7 }],
    [`  ${svg}\n\ntail`, { from: 0, to: 1 }],
  ] as const) {
    let state = create(doc);
    state = state.update({ selection: EditorSelection.cursor(state.doc.length) }).state;
    state = state.update({ changes: change }).state;
    ensureSyntaxTree(state, state.doc.length, 5000);
    state = state.update({}).state;
    sameAsFresh(state, `${JSON.stringify(change)} in ${JSON.stringify(doc.slice(0, 12))}`);
  }
});
