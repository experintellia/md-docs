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
import { linkDefsField } from './link-refs.ts';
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
  const mid = doc.indexOf('Paragraph 500.');
  // The math and SVG fields read paragraphs (one may hold either); tables and
  // diagrams never do. The block holding the caret is built every time.
  assert.equal(builds({ selection: EditorSelection.cursor(mid) }), 4, 'caret from the first paragraph into another');
  assert.equal(builds({ changes: { from: mid, insert: 'x' }, selection: EditorSelection.cursor(mid + 1) }), 2, 'a keystroke');
  const next = state.doc.toString().indexOf('Paragraph 501.');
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

test('several changes in one transaction move a block by all of them', () => {
  // Blocks of one length in a row: one moved by the wrong amount lands on its
  // neighbour and shows that neighbour's widget. A peer's edits, so the caret
  // stays where it was, in the first block or the last. Each case is off by
  // one block (five characters) if the shift is summed over the changes,
  // counts a deletion's length again, or is carried back to an earlier block.
  const doc = `Intro paragraph with some words.\n\n${['$a$', '$b$', '$c$', '$d$', '$e$'].join('\n\n')}\n\ntail`;
  for (const changes of [
    [{ from: 6, insert: 'abcd ' }, { from: 16, insert: 'efgh ' }],
    [{ from: 6, to: 11 }],
    [{ from: 6, insert: 'abcd ' }, { from: 16, to: 21 }],
    [{ from: 32, insert: '\n\n$z$' }, { from: 39, to: 44 }], // a block pasted, `$b$` cut
  ]) {
    for (const caret of [0, doc.length]) {
      let state = create(doc);
      state = state.update({ selection: EditorSelection.cursor(caret) }).state;
      state = state.update({ changes }).state;
      ensureSyntaxTree(state, state.doc.length, 5000);
      state = state.update({}).state;
      sameAsFresh(state, `${JSON.stringify(changes)}, the caret at ${caret}`);
    }
  }
});

test('the caret in an indented SVG\'s indent shows its source, as a tap on the image does', () => {
  // The image starts at the line, so the caret anywhere in the indent touches
  // it, though not the block: a block kept from before would still be an image.
  const svg = '<svg width="4" height="4"><rect width="4" height="4"/></svg>';
  for (const indent of [1, 2, 3]) {
    let state = create(`para\n\n${' '.repeat(indent)}${svg}\n\ntail`);
    state = state.update({ selection: EditorSelection.cursor(state.doc.length) }).state;
    assert.equal(state.field(svgField).deco.size, 1, 'drawn while the caret is away');
    for (let at = 6; at < 6 + indent; at++) {
      const there = state.update({ selection: EditorSelection.cursor(at) }).state;
      sameAsFresh(there, `caret at ${at}, indent ${indent}`);
      assert.equal(there.field(svgField).deco.size, 0, `source at ${at}, indent ${indent}`);
    }
  }
});

test('a widget in an ordered list, a quote or a list item, and an SVG over several lines, are drawn', () => {
  // Each is a top-level block the skip lists must let through. The fuzz's
  // blocks hold none of them, so a skip list that dropped one went unnoticed.
  const cases: Array<[string, StateField<BlockWidgets>]> = [
    ['1. item\n\n   | t |\n   |---|\n   | $u$ |', tableField],
    ['> ```mermaid\n> graph TD\n>   A --> B\n> ```', mermaidField],
    ['- item\n\n  ```mermaid\n  graph TD\n    A --> B\n  ```', mermaidField],
    ['1. item\n\n   ```mermaid\n   graph TD\n     A --> B\n   ```', mermaidField],
    ['<svg width="2" height="2">\n<rect width="2" height="2"/>\n</svg>', svgField],
  ];
  for (const [block, field] of cases) {
    const state = create(`para\n\n${block}\n\ntail`); // the caret in "para"
    assert.equal(state.field(field).deco.size, 1, block);
    sameAsFresh(state, block);
  }
});

test('a table is built again when a definition elsewhere makes its brackets a link', () => {
  let state = create('para\n\n| a |\n|---|\n| [x] |\n\ntail', [linkDefsField]);
  const text = (): string => described(state.field(tableField).deco, state).join();
  assert.match(text(), /"text":"\["/);
  state = state.update({ changes: { from: state.doc.length, insert: '\n\n[x]: https://e.com' } }).state;
  sameAsFresh(state, 'defined');
  assert.match(text(), /https:\/\/e\.com/);
  const before = state.field(linkDefsField);
  state = state.update({ changes: { from: 0, insert: 'more ' } }).state;
  assert.equal(state.field(linkDefsField), before, 'an edit elsewhere keeps the map');
});

test('a list the first parse stopped in is built again once the parser goes on', () => {
  // The editor parses the first few thousand characters up front and the rest
  // later. The block it stops in ends early, then grows from the same start:
  // what was built of it before must not be kept. The fuzz's documents are
  // too short for that ever to happen.
  const items = Array.from({ length: 300 }, (_, i) => `- item ${i} with $x_{${i}}$`).join('\n');
  const doc = `${'Some paragraph text here.\n\n'.repeat(100)}${items}\n\nAfter.`;
  let state = EditorState.create({
    doc,
    extensions: [
      markdown({ base: markdownLanguage, extensions: [mathBlock, highlight, footnote] }),
      FIELDS.map(([, field]) => field),
    ],
  });
  assert.ok(syntaxTree(state).length < doc.length, 'the first tree stops short');
  sameAsFresh(state, 'half parsed');
  assert.ok(state.field(mathField).deco.size < 300);
  ensureSyntaxTree(state, doc.length, 5000);
  state = state.update({}).state;
  sameAsFresh(state, 'parsed to the end');
  assert.equal(state.field(mathField).deco.size, 300);
});

test('an SVG indented into a code block stays code, even read with every block', () => {
  // Four spaces or a tab make it code. The SVG field's skip list was what kept
  // it source, so the every-block build drew it and failed the fuzz falsely.
  const svg = '<svg width="1" height="1"><rect width="1" height="1"/></svg>';
  for (const indent of ['    ', '\t']) {
    const state = create(`para\n\n${indent}${svg}\n\ntail`);
    assert.equal(state.field(svgField).deco.size, 0);
    sameAsFresh(state, JSON.stringify(indent));
  }
});
