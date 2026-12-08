import { test, after } from 'node:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { strict as assert } from 'node:assert';
GlobalRegistrator.register(); // the SVG sanitizer parses with DOMParser
after(() => GlobalRegistrator.unregister());
import {
  ChangeSet, Compartment, EditorSelection, EditorState, type Extension, type StateField, type TransactionSpec,
} from '@codemirror/state';
import type { DecorationSet } from '@codemirror/view';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { mathBlock } from './math.ts';
import { highlight } from './highlight.ts';
import { footnote } from './footnote.ts';
import {
  type BlockWidgets, blockFieldProbe, buildMath, buildMermaid, buildSvg, buildTables, mathField, mermaidField, svgField,
  tableField,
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

// A fresh build that also reads the blocks each field's skip list passes over.
function everyBlock(build: (s: EditorState) => DecorationSet, state: EditorState): DecorationSet {
  blockFieldProbe.everyBlock = true;
  try {
    return build(state);
  } finally {
    blockFieldProbe.everyBlock = false;
  }
}

function sameAsFresh(state: EditorState, why: string): void {
  for (const [name, field, build] of FIELDS) {
    const fresh = described(build(state), state);
    assert.deepEqual(described(state.field(field).deco, state), fresh, `${name}, ${why}`);
    assert.deepEqual(described(everyBlock(build, state), state), fresh, `${name} skipped a block it draws in, ${why}`);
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

test('remote edits, several cursors, read mode and a half-parsed tree: still a fresh build', () => {
  // The edits a peer makes leave the caret where it was, a transaction can
  // change several places at once, and the parser may not have reached the
  // end. Every one of those keeps or drops blocks differently.
  const readOnly = new Compartment();
  for (const start of [3, 101, 2024]) {
    let seed = start;
    const rnd = (n: number): number => { seed = (seed * 16807) % 2147483647; return seed % n; };
    const doc = Array.from({ length: 60 }, () => {
      const block = BLOCKS[rnd(BLOCKS.length)];
      return rnd(4) === 0 ? block.replace(/^/gm, ' '.repeat(1 + rnd(3))) : block;
    }).join(rnd(2) ? '\n\n' : '\n');
    let state = create(doc, [readOnly.of([]), EditorState.allowMultipleSelections.of(true)]);
    let ro = false;
    for (let step = 0; step < 400; step++) {
      const len = state.doc.length;
      const at = (): number => rnd(len + 1);
      const kind = rnd(7);
      let spec;
      if (kind === 0) {
        // A peer types or deletes; the local caret stays.
        const from = at();
        spec = rnd(2)
          ? { changes: { from, insert: EDITS[rnd(EDITS.length)] } }
          : { changes: { from, to: Math.min(len, from + 1 + rnd(30)) } };
      } else if (kind === 1) {
        // Several changes in one transaction, a paste of whole blocks among them.
        const cuts = Array.from({ length: 2 + rnd(3) }, at).sort((a, b) => a - b);
        const changes = ChangeSet.of(
          cuts.map((from, i) => (i % 2 ? { from, insert: BLOCKS[rnd(BLOCKS.length)] } : { from, insert: EDITS[rnd(EDITS.length)] })),
          len,
        );
        spec = { changes };
      } else if (kind === 2) {
        const ranges = Array.from({ length: 1 + rnd(3) }, () => {
          const a = at();
          return EditorSelection.range(a, Math.min(len, a + rnd(40)));
        });
        spec = { selection: EditorSelection.create(ranges) };
      } else if (kind === 3) {
        ro = !ro;
        spec = { effects: readOnly.reconfigure(ro ? EditorState.readOnly.of(true) : []) };
      } else {
        const from = at();
        spec = { changes: { from, insert: EDITS[rnd(EDITS.length)] }, selection: EditorSelection.cursor(from) };
      }
      state = state.update(spec).state;
      if (rnd(3)) {
        ensureSyntaxTree(state, state.doc.length, 5000);
      } else {
        // Leave the rest to a later parse, as the editor does in a long document.
        ensureSyntaxTree(state, Math.min(state.doc.length, at() + 1), 5000);
      }
      state = state.update({}).state;
      sameAsFresh(state, `seed ${start}, step ${step}`);
    }
  }
});

test('swapping the parser\'s configuration builds every block again', () => {
  // A reconfigure can change how a block parses without moving it, and leaves
  // the changes empty: nothing may be kept across it.
  const lang = new Compartment();
  const withMath = markdown({ base: markdownLanguage, extensions: [mathBlock, footnote] });
  let state = EditorState.create({
    doc: 'Intro.\n\nText with $x^2$ inline.\n\n$$\ny\n$$\n',
    selection: EditorSelection.cursor(0),
    extensions: [lang.of(withMath), FIELDS.map(([, field]) => field)],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  state = state.update({}).state;
  assert.ok(state.field(mathField).deco.size > 0);
  state = state.update({ effects: lang.reconfigure(markdown({ base: markdownLanguage, extensions: [footnote] })) }).state;
  ensureSyntaxTree(state, state.doc.length, 5000);
  state = state.update({}).state;
  sameAsFresh(state, 'after dropping the math extension');
  assert.equal(state.field(mathField).deco.size, 0);
});

test('typing away from the widgets keeps every widget it had', () => {
  const svg = '<svg width="4" height="4"><rect width="4" height="4"/></svg>';
  const doc = `${'Some paragraph text.\n\n'.repeat(20)}| a | b |\n|---|---|\n| 1 | $2$ |\n\n$$\nx\n$$\n\n`
    + `Inline $y$ here.\n\n\`\`\`mermaid\ngraph TD\n  A --> B\n\`\`\`\n\n  ${svg}\n\n${'More text.\n\n'.repeat(20)}`;
  const widgets = (s: EditorState): unknown[] => FIELDS.flatMap(([, field]) => {
    const out: unknown[] = [];
    s.field(field).deco.between(0, s.doc.length, (_f, _t, d) => { out.push(d.spec.widget); });
    return out;
  });
  for (const remote of [false, true]) {
    let state = create(doc);
    if (remote) state = state.update({ selection: EditorSelection.cursor(state.doc.length - 3) }).state;
    const before = widgets(state);
    assert.equal(before.length, 5, 'a table, a $$ block, inline math, a diagram and an SVG');
    for (let i = 0; i < 5; i++) {
      // Typed here, or a peer's edit that leaves the caret at the end.
      state = state.update(remote
        ? { changes: { from: 5 + i, insert: 'x' } }
        : { changes: { from: 5 + i, insert: 'x' }, selection: EditorSelection.cursor(6 + i) }).state;
    }
    state = state.update({ selection: EditorSelection.cursor(state.doc.length - 3) }).state;
    const after = widgets(state);
    assert.equal(after.length, 5);
    after.forEach((w, i) => assert.equal(w, before[i], `widget ${i} is the same, not built again (remote: ${remote})`));
  }
});

test('a keystroke or caret move builds only the blocks it touched', () => {
  // Counted rather than timed: a lost skip list or lost reuse shows as blocks
  // built that nothing touched.
  const doc = Array.from({ length: 1000 }, (_, i) => (i % 50 === 25 ? '| a |\n|---|\n| $b$ |' : `Paragraph ${i}.`)).join('\n\n');
  let state = create(doc);
  const builds = (spec: TransactionSpec): number => {
    blockFieldProbe.builds = 0;
    state = state.update(spec).state;
    return blockFieldProbe.builds;
  };
  const mid = state.doc.line(Math.floor(state.doc.lines / 2)).from;
  // The math and SVG fields read paragraphs (one may hold either); tables and
  // diagrams never do. The block holding the caret is built every time.
  assert.equal(builds({ selection: EditorSelection.cursor(mid) }), 4, 'caret from the first paragraph into another');
  assert.equal(builds({ changes: { from: mid, insert: 'x' }, selection: EditorSelection.cursor(mid + 1) }), 2, 'a keystroke');
  const next = state.doc.lineAt(mid).to + 2;
  assert.equal(builds({ selection: EditorSelection.cursor(next) }), 4, 'caret to the next paragraph');
  assert.equal(builds({ changes: { from: 3, insert: 'y' } }), 4, 'a peer\'s keystroke far from the caret');
  assert.equal(builds({}), 0, 'nothing changed');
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
