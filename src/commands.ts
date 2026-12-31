import {
  EditorSelection,
  type ChangeSpec,
  type EditorState,
  type Line,
  type SelectionRange,
  type Transaction,
} from '@codemirror/state';
import { indentLess, indentMore, moveLineDown, moveLineUp } from '@codemirror/commands';
import { ensureSyntaxTree, syntaxTree } from '@codemirror/language';
import type { SyntaxNode, Tree } from '@lezer/common';
import type { Command, EditorView, KeyBinding } from '@codemirror/view';
import { insertNewlineContinueMarkupCommand, deleteMarkupBackward } from '@codemirror/lang-markdown';
import { HIGHLIGHT_COLORS } from './live-preview/highlight.ts';
import { replaceMarkers } from './replace-markers.ts';

type RangeChange = { changes: ChangeSpec; range: SelectionRange };
interface Span { from: number; to: number }

/**
 * Toggle a wrapper by looking only at the text right around the range: unwrap
 * if the markers sit directly outside it, wrap otherwise. A collapsed cursor
 * lands between the markers (`**|**`), a selection stays on the text.
 */
function wrapRange(state: EditorState, range: SelectionRange, marker: string): RangeChange {
  const m = marker.length;
  const wrapped =
    state.sliceDoc(range.from - m, range.from) === marker &&
    state.sliceDoc(range.to, range.to + m) === marker;
  return wrapped
    ? {
      changes: [
        { from: range.from - m, to: range.from },
        { from: range.to, to: range.to + m },
      ],
      range: EditorSelection.range(range.from - m, range.to - m),
    }
    : {
      changes: [
        { from: range.from, insert: marker },
        { from: range.to, insert: marker },
      ],
      range: EditorSelection.range(range.from + m, range.to + m),
    };
}

function command(change: (state: EditorState, range: SelectionRange) => RangeChange): Command {
  return (view) => {
    const tr = view.state.changeByRange((range) => change(view.state, range));
    view.dispatch(view.state.update(tr, { scrollIntoView: true }));
    return true;
  };
}

/** The syntax node each style's marker produces. */
const STYLES: Record<string, string> = {
  '**': 'StrongEmphasis', '*': 'Emphasis', '~~': 'Strikethrough', '==': 'Highlight',
};
const STYLE_NODES = new Set(Object.values(STYLES));
/** Inline nodes a marker must not land inside: a selection edge in one of
 *  these moves out to its border. */
const ATOMS = new Set([
  'InlineCode', 'InlineMath', 'DisplayMath', 'URL', 'Autolink', 'HTMLTag', 'Comment', 'Image',
  'Escape', 'Entity', 'Emoji',
]);
/** What a styled run cannot cross: block markup and blocks that hold no
 *  markdown. Line breaks are added to these. */
const BREAKS = new Set([
  'ListMark', 'QuoteMark', 'HeaderMark', 'TaskMarker', 'TableDelimiter', 'HorizontalRule', 'HardBreak',
  'FencedCode', 'CodeBlock', 'MathBlock', 'HTMLBlock', 'CommentBlock', 'LinkReference',
]);

const minus = (spans: readonly Span[], cut: Span): Span[] =>
  spans.flatMap((s) => [
    { from: s.from, to: Math.min(s.to, cut.from) },
    { from: Math.max(s.from, cut.to), to: s.to },
  ].filter((p) => p.from < p.to));

// What a character of the text around the selection is, as bit flags.
const MARK = 1; // markup of any kind, not text
const BREAK = 2; // a styled run cannot cross it
const OLD = 4; // a marker of the toggled style that is being replaced
const ATOM = 8; // inside code, math, a URL: not markdown
const SUB = 16; // the `~` of `~subscript~`, which nothing here draws as one
const HIDDEN = 32; // a link's URL, title or label: not text a style applies to
const PUNCT = /[\p{P}\p{S}]/u;

/**
 * Toggle bold, italic or strikethrough on a selection as a set operation on
 * the styled text: if everything selected already has the style, the selection
 * is cut out of it (`**a «b» c**` -> `**a** b **c**`); otherwise the selection
 * is added to it, joining the styled text it touches (`**a «b** c»` ->
 * `**a b c**`). Each line gets its own markers, inside its list, quote or
 * heading markup and tight around the words, as markdown requires.
 *
 * Works on the syntax tree: the markers of the style's nodes around the
 * selection are removed and new ones set at the borders of the resulting runs.
 */
function styleRange(state: EditorState, range: SelectionRange, marker: string): RangeChange {
  if (range.empty) return wrapRange(state, range, marker);
  const none: RangeChange = { changes: [], range };
  const type = STYLES[marker];
  // Without a finished parse the markers can't be placed; better no edit than
  // one made on a guess (only a document of megabytes gets here).
  const tree = ensureSyntaxTree(state, state.doc.lineAt(range.to).to, 500);
  if (!tree) return none;

  // Move a selection edge out of a node no marker may split. A link counts,
  // unless the whole selection is inside its text.
  const inLinkText = (link: SyntaxNode): boolean => {
    const marks = link.getChildren('LinkMark');
    return marks.length >= 2 && range.from >= marks[0].to && range.to <= marks[1].from;
  };
  const atom = (pos: number): SyntaxNode | null => {
    let found: SyntaxNode | null = null;
    for (let n: SyntaxNode | null = tree.resolve(pos, 0); n; n = n.parent) {
      if (n.from < pos && pos < n.to && (ATOMS.has(n.name) || (n.name === 'Link' && !inLinkText(n)))) found = n;
    }
    return found;
  };
  let from = atom(range.from)?.from ?? range.from;
  let to = atom(range.to)?.to ?? range.to;
  // A marker between a word and the edge of code, math, a link or the other
  // kind of style (`foo**\`bar\`**`) is not one to markdown, and there is no
  // tighter place for it. So markup that hangs on a word takes the word along.
  const wordChar = (pos: number): boolean => {
    const ch = state.sliceDoc(pos, pos + 1);
    return /\S/.test(ch) && !PUNCT.test(ch);
  };
  // (Another style written with the marker's own character is no obstacle:
  // `foo***bar***` reads fine.)
  const solid = (n: SyntaxNode): boolean => ATOMS.has(n.name) || n.name === 'Link'
    || (STYLE_NODES.has(n.name) && n.name !== type && state.sliceDoc(n.from, n.from + 1) !== marker[0]);
  const edge = (pos: number, side: 1 | -1): boolean => {
    for (let n: SyntaxNode | null = tree.resolve(pos, side); n; n = n.parent) {
      if ((side > 0 ? n.from : n.to) === pos && solid(n)) return true;
    }
    return false;
  };
  const picked = { from, to }; // before any word is taken along
  if (edge(from, 1)) while (from > 0 && wordChar(from - 1)) from--;
  if (edge(to, -1)) while (wordChar(to)) to++;

  // The style's nodes on or next to the selection (spaces don't separate):
  // their markers go, their text is what is styled now.
  let lookFrom = from;
  let lookTo = to;
  while (lookFrom > 0 && /[ \t]/.test(state.sliceDoc(lookFrom - 1, lookFrom))) lookFrom--;
  while (/[ \t]/.test(state.sliceDoc(lookTo, lookTo + 1))) lookTo++;
  const nodes: Span[] = [];
  const old: Span[] = [];
  // Highlights with a color emoji, from the emoji to the closing `==`.
  const colored: (Span & { emoji: string })[] = [];
  tree.iterate({
    from: lookFrom,
    to: lookTo,
    enter: (n) => {
      if (n.name !== type) return;
      const open = n.node.firstChild;
      const close = n.node.lastChild;
      if (!open || !close || open.from === close.from) return;
      nodes.push({ from: open.to, to: close.from });
      const emoji = state.sliceDoc(open.to, open.to + 2);
      if (marker === '==' && HIGHLIGHT_COLORS[emoji]) colored.push({ from: open.to, to: close.from, emoji });
      old.push({ from: open.from, to: open.to }, { from: close.from, to: close.to });
    },
  });

  // Everything below works on [lo, hi): the lines of the selection and those
  // nodes, as one string with a flag byte and a styled-or-not byte per character.
  // Whole lines, so that what is next to a run can be looked at as well.
  // (A loop, not Math.min(...old): a spread of every marker could overflow.)
  let first = from;
  let last = to;
  for (const o of old) {
    first = Math.min(first, o.from);
    last = Math.max(last, o.to);
  }
  const lo = state.doc.lineAt(first).from;
  const hi = state.doc.lineAt(last).to;
  const text = state.sliceDoc(lo, hi);
  const flags = new Uint8Array(text.length);
  const on = new Uint8Array(text.length);
  const flag = (s: Span, bit: number): void => {
    for (let i = Math.max(s.from, lo) - lo; i < Math.min(s.to, hi) - lo; i++) flags[i] |= bit;
  };
  // Nodes a run may be inside of or around, but not across the edge of: the
  // other styles, and links (inside means in the link's text).
  const others: (Span & { inner: Span })[] = [];
  tree.iterate({
    from: lo,
    to: hi,
    enter: (n) => {
      if (BREAKS.has(n.name)) {
        flag(n, BREAK);
        // `- [ ]` with nothing after it is a task to the app (toggleChecklist),
        // though the parser sees no TaskMarker there.
        if (n.name === 'ListMark') {
          const line = state.doc.lineAt(n.to);
          if (/^[ \t]+\[[ xX]\][ \t]*$/.test(state.sliceDoc(n.to, line.to))) flag({ from: n.to, to: line.to }, BREAK);
        }
        return false;
      }
      if (ATOMS.has(n.name)) flag(n, ATOM);
      if ((n.name === 'URL' || n.name === 'LinkTitle' || n.name === 'LinkLabel') && n.node.parent?.name === 'Link') {
        flag(n, HIDDEN);
      }
      if (n.name.endsWith('Mark')) flag(n, n.name === 'SubscriptMark' ? MARK | SUB : MARK);
      if (STYLE_NODES.has(n.name) && n.name !== type) {
        const open = n.node.firstChild;
        const close = n.node.lastChild;
        if (open && close) others.push({ from: n.from, to: n.to, inner: { from: open.to, to: close.from } });
      }
      if (n.name === 'Link') {
        const [open, close] = n.node.getChildren('LinkMark');
        if (open && close) others.push({ from: n.from, to: n.to, inner: { from: open.to, to: close.from } });
      }
      return undefined;
    },
  });
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') flags[i] |= BREAK;
  for (const o of old) flag(o, OLD);
  for (const s of nodes) on.fill(1, s.from - lo, s.to - lo);

  // Is everything selected styled already? Judged by what is not punctuation:
  // punctuation next to a word may have to stay outside the markers (below).
  let any = false;
  let all = true;
  let anyWord = false;
  let allWords = true;
  for (let i = from - lo; i < to - lo; i++) {
    if (!/\S/.test(text[i]) || flags[i] & (MARK | BREAK | HIDDEN)) continue;
    const word = !PUNCT.test(text[i]);
    if (i >= picked.from - lo && i < picked.to - lo) any = true;
    anyWord ||= word;
    if (!on[i]) {
      all = false;
      if (word) allWords = false;
    }
  }
  if (!any) return none;
  const add = anyWord ? !allWords : !all;

  // Whitespace and the markers being removed: runs join across these and don't
  // start or end on them.
  const blank = (i: number): boolean => /\s/.test(text[i]) || !!(flags[i] & OLD);
  on.fill(add ? 1 : 0, from - lo, to - lo);
  if (add) {
    for (let i = 0, gap = -1; i < text.length; i++) {
      if (on[i]) {
        if (gap >= 0) on.fill(1, gap, i);
        gap = i + 1;
      } else if (!blank(i)) {
        gap = -1;
      }
    }
  }
  let styled: Span[] = [];
  for (let i = 0, start = -1; i <= text.length; i++) {
    const run = i < text.length && on[i] && !(flags[i] & BREAK);
    if (run && start < 0) start = i;
    if (!run && start >= 0) {
      styled.push({ from: start + lo, to: i + lo });
      start = -1;
    }
  }
  // A run that crosses the edge of such a node would not nest: split it into
  // the part inside the node and the part outside.
  // Only nodes that start within the longest node's length before a run can
  // reach it, so each run looks at those few (sorted by start), not at all.
  others.sort((x, y) => x.from - y.from);
  let reach = 0;
  for (const c of others) reach = Math.max(reach, c.to - c.from);
  const crossing = (s: Span): (typeof others)[number] | undefined => {
    let i = 0;
    for (let hi = others.length; i < hi;) {
      const mid = (i + hi) >> 1;
      if (others[mid].from < s.from - reach) i = mid + 1;
      else hi = mid;
    }
    for (; i < others.length && others[i].from < s.to; i++) {
      const c = others[i];
      if (s.from < c.to && !(s.from <= c.from && c.to <= s.to) && !(c.inner.from <= s.from && s.to <= c.inner.to)) return c;
    }
    return undefined;
  };
  for (let split = true; split;) {
    split = false;
    styled = styled.flatMap((s) => {
      const o = crossing(s);
      if (!o) return [s];
      split = true;
      return [...minus([s], o), { from: Math.max(s.from, o.inner.from), to: Math.min(s.to, o.inner.to) }]
        .filter((p) => p.from < p.to);
    });
  }
  // Markdown only reads a marker as one where it "flanks" the text: not next
  // to a space on its inner side, and not between a word and punctuation
  // (`a**(b)**c` stays literal). So a run sheds blanks at its edges, and
  // punctuation there when a word follows on the other side of the marker. A
  // backslash at the end would escape the closing marker. Only text is shed,
  // never part of other markup.
  const loose = (i: number): boolean => PUNCT.test(text[i]) && !(flags[i] & (MARK | ATOM));
  const wordAt = (pos: number, step: number): boolean => {
    while (pos >= lo && pos < hi && flags[pos - lo] & OLD) pos += step;
    const ch = state.sliceDoc(pos, pos + 1);
    return /\S/.test(ch) && !PUNCT.test(ch);
  };
  styled = styled.map((s) => {
    let f = s.from - lo;
    let t = s.to - lo;
    while (f < t && (blank(f) || (loose(f) && wordAt(f + lo - 1, -1)))) f++;
    while (f < t && (blank(t - 1) || (loose(t - 1) && (text[t - 1] === '\\' || wordAt(t + lo, 1))))) t--;
    // What is left of a run after a cut can start or end on markup that hangs
    // on a word, as a selection can (above): take the word along here too.
    const hangs = (i: number): boolean => PUNCT.test(text[i]) && !loose(i) && text[i] !== marker[0];
    if (f < t && hangs(f)) while (f > 0 && wordChar(f + lo - 1)) f--;
    if (f < t && hangs(t - 1)) while (wordChar(t + lo)) t++;
    return { from: f + lo, to: t + lo };
  }).filter((s) => s.from < s.to).sort((a, b) => a.from - b.from);
  // Taking a word along can make two runs meet, or leave only blanks between
  // them outside the selection: then they are one run, as they were.
  styled = styled.reduce<Span[]>((runs, s) => {
    const last = runs[runs.length - 1];
    let apart = !last || (last.to < to && from < s.from);
    for (let i = (last?.to ?? 0) - lo; !apart && i < s.from - lo; i++) if (!blank(i)) apart = true;
    if (last && !apart) last.to = Math.max(last.to, s.to);
    else runs.push(s);
    return runs;
  }, []);

  // A color emoji is the highlight's, not text: a run of nothing else is no
  // highlight, and the emoji of one no run keeps goes with its markers.
  const drop: Span[] = [];
  for (const c of colored) {
    styled = styled.filter((s) => !(s.from === c.from && s.to === c.from + 2));
    // Adding: a run keeps the emoji only at its start; one inside a run
    // would show as text in the joined highlight.
    if (add ? !styled.some((s) => s.from === c.from) : !styled.some((s) => s.from <= c.from && c.from < s.to)) {
      drop.push({ from: c.from, to: c.from + 2 });
    }
  }

  // A marker that is already where one is needed stays, so an unchanged run
  // produces no edit (and nothing for a peer's cursor to trip over).
  const changes: ChangeSpec[] = [];
  const endsAt = new Map(old.map((o) => [o.to, o]));
  const startsAt = new Map(old.map((o) => [o.from, o]));
  const keep = new Set<Span>();
  // A literal marker character right outside the new marker would run into it
  // (`~a~` struck through as `~~~a~~~` opens a code fence): it becomes part of
  // the marker instead.
  const literal = (i: number): boolean =>
    i >= 0 && i < text.length && text[i] === marker[0] && (!(flags[i] & (MARK | ATOM | BREAK)) || !!(flags[i] & SUB));
  const place = (pos: number, existing: Span | undefined, step: 1 | -1): void => {
    if (existing && !keep.has(existing) && state.sliceDoc(existing.from, existing.to) === marker) {
      keep.add(existing);
      return;
    }
    let have = 0;
    while (have < marker.length && literal(pos - lo + (step < 0 ? -1 - have : have))) have++;
    // Unless another literal marker character further along the line could be
    // its partner (`«a»**,b**`): then it belongs to the user's text, and
    // taking it into our marker would lose it when the style is removed.
    let partner = false;
    for (let i = pos - lo + (step < 0 ? -1 - have : have); have && i >= 0 && i < text.length && text[i] !== '\n'; i += step) {
      if (literal(i)) partner = true;
    }
    if (!partner) {
      if (have < marker.length) changes.push({ from: pos, insert: marker.slice(have) });
      return;
    }
    // A `*` run splits as markdown needs (`**a****,b**`). A `~~` or `==` run
    // must match its partner's length, so there the literal run is escaped.
    const escape = marker[0] !== '*';
    if (step > 0) changes.push({ from: pos, insert: marker });
    for (let i = pos - lo + (step < 0 ? -1 : 0); escape && literal(i); i += step) {
      changes.push({ from: i + lo, to: i + lo + 1, insert: '\\' + text[i] });
    }
    if (step < 0) changes.push({ from: pos, insert: marker });
  };
  for (const s of styled) {
    // A colored highlight cut in two keeps its color on the far side too.
    const emoji = add ? undefined : colored.find((c) => c.from < s.from && s.from < c.to)?.emoji;
    if (emoji) changes.push({ from: s.from, insert: marker + emoji });
    else place(s.from, endsAt.get(s.from), -1);
    // A literal `*` in newly styled text would pair up with the new markers.
    for (let i = Math.max(s.from, from) - lo; add && i < Math.min(s.to, to) - lo; i++) {
      // A lone `=` can't be part of a `==` marker, so it needs no escape.
      const lone = marker === '==' && text[i - 1] !== '=' && text[i + 1] !== '='
        && i !== s.from - lo && i !== s.to - lo - 1;
      if (text[i] === marker[0] && !(flags[i] & (MARK | ATOM)) && !lone) {
        // As a replacement, not an insert: an insert at the selection's start
        // would land before the opening marker when the selection is mapped.
        changes.push({ from: i + lo, to: i + lo + 1, insert: '\\' + text[i] });
      }
    }
    place(s.to, startsAt.get(s.to), 1);
  }
  for (const o of old) if (!keep.has(o)) changes.push(o);
  changes.push(...drop);

  // The selection stays on the text, inside markers set at its edges.
  const mapped = state.changes(changes);
  const a = mapped.mapPos(range.from, 1);
  const b = Math.max(a, mapped.mapPos(range.to, -1));
  return { changes: mapped, range: range.anchor <= range.head ? EditorSelection.range(a, b) : EditorSelection.range(b, a) };
}

export const toggleBold = command((state, range) => styleRange(state, range, '**'));
export const toggleItalic = command((state, range) => styleRange(state, range, '*'));
export const toggleStrikethrough = command((state, range) => styleRange(state, range, '~~'));
/**
 * A caret toggles a highlight only where it is empty: `==|==` (and
 * `==🔴|==`, as the color menu leaves it) goes away, and elsewhere a new
 * empty one opens for the color menu. Inside a highlight it does nothing:
 * splitting it as bold is split (`**a|b**` -> `**a**|**b**`) would leave a
 * `====`, which is never a marker.
 */
function highlightCaret(state: EditorState, range: SelectionRange): RangeChange {
  const pos = range.head;
  const emoji = state.sliceDoc(pos - 2, pos);
  if (HIGHLIGHT_COLORS[emoji] && state.sliceDoc(pos - 4, pos - 2) === '==' && state.sliceDoc(pos, pos + 2) === '==') {
    return { changes: { from: pos - 4, to: pos + 2 }, range: EditorSelection.cursor(pos - 4) };
  }
  const tree = syntaxTree(state);
  for (const side of [-1, 1] as const) {
    for (let n: SyntaxNode | null = tree.resolveInner(pos, side); n; n = n.parent) {
      if (n.name !== 'Highlight') continue;
      const open = n.firstChild;
      const close = n.lastChild;
      if (open && close && open.to <= pos && pos <= close.from) return { changes: [], range };
    }
  }
  return wrapRange(state, range, '==');
}

export const toggleHighlight = command((state, range) =>
  range.empty ? highlightCaret(state, range) : styleRange(state, range, '=='));
/**
 * Inline code on a selection: the fence is one backtick longer than the longest
 * run of backticks inside, and padded with a space where the text starts or
 * ends with a backtick (or with spaces on both sides, which markdown would
 * strip). A selection inside such a fence of equal length on both sides is
 * unwrapped again. A caret works as the other styles do.
 */
function codeRange(state: EditorState, range: SelectionRange): RangeChange {
  if (range.empty) return wrapRange(state, range, '`');
  const fenceAt = (pos: number, step: 1 | -1): { pad: boolean; fence: number } => {
    let i = pos;
    const pad = state.sliceDoc(...(step < 0 ? [i - 1, i] : [i, i + 1]) as [number, number]) === ' ';
    if (pad) i += step;
    let fence = 0;
    while (state.sliceDoc(...(step < 0 ? [i - 1, i] : [i, i + 1]) as [number, number]) === '`') {
      fence++;
      i += step;
    }
    return { pad, fence };
  };
  const before = fenceAt(range.from, -1);
  const after = fenceAt(range.to, 1);
  if (before.fence > 0 && before.fence === after.fence && before.pad === after.pad) {
    const outer = before.fence + (before.pad ? 1 : 0);
    return {
      changes: [
        { from: range.from - outer, to: range.from },
        { from: range.to, to: range.to + outer },
      ],
      range: EditorSelection.range(range.anchor - outer, range.head - outer),
    };
  }
  const text = state.sliceDoc(range.from, range.to);
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  const pad = /^`|`$/.test(text) || (/^ /.test(text) && / $/.test(text) && /\S/.test(text)) ? ' ' : '';
  const open = '`'.repeat(longest + 1) + pad;
  const close = pad + '`'.repeat(longest + 1);
  return {
    changes: [
      { from: range.from, insert: open },
      { from: range.to, insert: close },
    ],
    range: EditorSelection.range(range.anchor + open.length, range.head + open.length),
  };
}

export const toggleInlineCode = command(codeRange);

/** What a line starts with, as the block commands below see it. */
interface Block {
  /** Where its own text or marker starts, after any indentation and `>`. */
  start: number;
  /** The text from there on. */
  text: string;
  /** Its list marker with the space after it (`- `, `1. `), or ''. */
  marker: string;
  /** Its `[ ]` after that, if it is a task. */
  box: string;
}

/** Blocks whose lines are no paragraphs or items: a marker in front of them
 *  breaks the block, or is lost among its text (`# ` in a shell script). */
const OPAQUE = new Set([
  'FencedCode', 'CodeBlock', 'MathBlock', 'HTMLBlock', 'CommentBlock', 'Table', 'HorizontalRule', 'LinkReference',
]);
function isOpaque(tree: Tree, pos: number): boolean {
  for (let n: SyntaxNode | null = tree.resolveInner(pos, 1); n; n = n.parent) if (OPAQUE.has(n.name)) return true;
  return false;
}

/**
 * The lines the block commands change: all the selection touches, except blank
 * ones between others, code, tables and the like among several, and a
 * callout's `> [!note]` line, which any marker in front of it would turn back
 * into a plain quote.
 */
function selectedBlocks(state: EditorState): Block[] {
  const blocks: Block[] = [];
  let { from, to } = state.selection.main;
  // Nothing but blank lines: the caret's own then, as with no selection.
  if (!/\S/.test(state.sliceDoc(state.doc.lineAt(from).from, state.doc.lineAt(to).to))) from = to = state.selection.main.head;
  const several = state.doc.lineAt(from).number < state.doc.lineAt(to).number;
  const tree = several ? ensureSyntaxTree(state, to, 500) : null;
  for (let pos = from; pos <= to;) {
    const line = state.doc.lineAt(pos);
    pos = line.to + 1;
    // A selection that ends at the start of a line shows nothing of it.
    if (line.from === to && from < to) break;
    const lead = /^(?:[ \t]*>)*[ \t]*/.exec(line.text)![0];
    const text = line.text.slice(lead.length);
    if (lead.includes('>') && /^\[![^\]]+\]/.test(text)) continue;
    if (!text && from < to) continue;
    if (tree && isOpaque(tree, line.from + lead.length)) continue;
    const marker = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]{1,4}(?=\[[ xX]\](?:[ \t]|$))|[ \t])/.exec(text)?.[0] ?? '';
    // `(?=[ \t]|$)`, not a literal space: an empty task item sits at the end of
    // the line (`- [ ]`) with no trailing space, and matching only the spaced
    // form inserted a second checkbox instead of ticking the first. A tab after
    // the box is a task item per GFM too.
    const box = marker && (/^\[[ xX]\](?=[ \t]|$)/.exec(text.slice(marker.length))?.[0] ?? '');
    blocks.push({ start: line.from + lead.length, text, marker, box });
  }
  return blocks;
}

/** Apply a block command's changes. The caret and the selection stay on their
 *  text, behind a marker inserted where they are. */
function changeBlocks(view: EditorView, changes: ChangeSpec[]): boolean {
  if (changes.length) {
    const set = view.state.changes(changes);
    replaceMarkers(view, { changes: set, selection: view.state.selection.map(set, 1) });
  }
  return true;
}

/** Cycle the heading level: none -> H1 -> H2 -> H3 -> none. Several lines all
 *  get the level that comes after the first one's. */
export const cycleHeading: Command = (view) => {
  const { doc } = view.state;
  const blocks = selectedBlocks(view.state).map(({ start, text }) => {
    const mark = /^#{1,6}\s/.exec(text)?.[0] ?? '';
    // Indented four columns or more, a `#` is code. A heading has no use for
    // the indentation, so it goes.
    const indent = /^(?: {4,}| *\t)[ \t]*$/.exec(doc.sliceString(doc.lineAt(start).from, start))?.[0].length ?? 0;
    return { start: start - indent, mark, indent };
  });
  if (!blocks.length) return true;
  const current = blocks[0].mark.trimEnd().length;
  const insert = current >= 3 ? '' : '#'.repeat(current + 1) + ' ';
  return changeBlocks(view, blocks.map(({ start, mark, indent }) => (
    { from: start, to: start + indent + mark.length, insert }
  )));
};

/**
 * Toggle a task checklist on the selected lines:
 *  - all are tasks -> tick them, or untick if all are ticked
 *  - otherwise     -> make those tasks that are none: a list item gets "[ ] "
 *                     after its marker, anything else "- [ ] " in front
 */
export const toggleChecklist: Command = (view) => {
  const blocks = selectedBlocks(view.state);
  if (blocks.every((b) => b.box)) {
    const done = blocks.every((b) => b.box[1] !== ' ');
    return changeBlocks(view, blocks.filter((b) => (b.box[1] !== ' ') === done).map((b) => {
      const from = b.start + b.marker.length + 1; // the character inside the [ ]
      return { from, to: from + 1, insert: done ? ' ' : 'x' };
    }));
  }
  return changeBlocks(view, blocks.filter((b) => !b.box).map((b) => (
    { from: b.start + b.marker.length, insert: b.marker ? '[ ] ' : '- [ ] ' }
  )));
};

/**
 * Toggle a bullet on the selected lines:
 *  - all are plain bullets -> remove the markers
 *  - otherwise -> a task loses its "[ ] " checkbox but keeps its marker, a
 *    number becomes a bullet, and anything else gets "- " in front
 *
 * The task case makes the bullet button the inverse of the checklist button:
 * checklist turns a bullet into a task, bullet turns a task back into a bullet.
 */
export const toggleBullet: Command = (view) => {
  const blocks = selectedBlocks(view.state);
  const isBullet = (b: Block): boolean => /^[-*+]/.test(b.marker) && !b.box;
  if (blocks.every(isBullet)) {
    return changeBlocks(view, blocks.map((b) => ({ from: b.start, to: b.start + b.marker.length })));
  }
  return changeBlocks(view, blocks.filter((b) => !isBullet(b)).map((b) => {
    if (!b.box) return { from: b.start, to: b.start + b.marker.length, insert: '- ' };
    const from = b.start + b.marker.length;
    const space = b.text.length > b.marker.length + b.box.length ? 1 : 0;
    return { from, to: from + b.box.length + space };
  }));
};

const ITEM = /^( *)((?:[-*+]|\d{1,9}[.)]) {1,4})/;

/**
 * How far the selected item has to move to nest under the numbered item above
 * it (`into`), or to come out from under it. Its text starts three columns in
 * or more, not at the two of the usual indentation. Null where that does: next
 * to bullets, and outside lists.
 */
function numberedStep(state: EditorState, into: boolean): number | null {
  const first = state.doc.lineAt(state.selection.main.from);
  const item = ITEM.exec(first.text);
  if (!item) return null;
  const indent = item[1].length;
  for (let n = first.number - 1; n > 0; n--) {
    const { text } = state.doc.line(n);
    const above = ITEM.exec(text);
    if (!above) {
      if (/^\S/.test(text)) return null; // a paragraph: the list above it has ended
      continue;
    }
    const at = above[1].length;
    if (into ? at > indent : at >= indent) continue;
    if (!/^\d/.test(above[2])) return null;
    const step = at + above[2].length - indent;
    // Past the number's text column it is nested deeper: back to there first.
    if (!into) return step < 0 ? step : at - indent;
    return step > 0 ? step : null;
  }
  return null;
}

/** Tab and Shift-Tab: one press nests an item under the one above it, or takes
 *  it out again, together with the other selected lines. */
const moveItem = (into: boolean, usual: Command): Command => (view) => {
  const { state } = view;
  if (state.readOnly) return false;
  const step = state.selection.ranges.length === 1 ? numberedStep(state, into) : null;
  if (step === null) return usual(view);
  const { from, to } = state.selection.main;
  const lines: Line[] = [];
  for (let pos = from; pos <= to;) {
    const line = state.doc.lineAt(pos);
    pos = line.to + 1;
    if (line.from === to && from < to) break;
    lines.push(line);
  }
  // What is nested under the last item goes along, or a move this wide would
  // change what it belongs to.
  const depth = (line: Line): number => line.text.search(/\S/);
  const last = lines[lines.length - 1];
  for (let n = last.number + 1; n <= state.doc.lines; n++) {
    const line = state.doc.line(n);
    if (depth(line) <= depth(last)) break;
    lines.push(line);
  }
  // A tab's width depends on what is in front of it: leave those to CodeMirror.
  if (lines.some((line) => /^ *\t/.test(line.text))) return usual(view);
  const changes: ChangeSpec[] = [];
  for (const line of lines) {
    if (step > 0 && line.length) changes.push({ from: line.from, insert: ' '.repeat(step) });
    else if (step < 0) changes.push({ from: line.from, to: line.from + Math.min(-step, /^ */.exec(line.text)![0].length) });
  }
  const set = state.changes(changes);
  view.dispatch({
    changes: set,
    selection: state.selection.map(set, 1),
    userEvent: into ? 'input.indent' : 'delete.dedent',
  });
  return true;
};
export const indentItem = moveItem(true, indentMore);
export const outdentItem = moveItem(false, indentLess);

const continueMarkup = insertNewlineContinueMarkupCommand({ nonTightLists: false });

const MARKUP = new Set(['ListMark', 'QuoteMark', 'TaskMarker']);

/** Whether [from, to) holds nothing but whitespace and list/quote/task markup. */
function onlyMarkup(state: EditorState, from: number, to: number): boolean {
  const tree = syntaxTree(state);
  for (let pos = from; pos < to; pos++) {
    if (/\S/.test(state.sliceDoc(pos, pos + 1)) && !MARKUP.has(tree.resolveInner(pos, 1).name)) return false;
  }
  return true;
}

/** lang-markdown's Enter, minus a bug (seen in 6.5.0 through 6.5.2): it judges
 *  an item "empty" by slicing the caret's line at the column where the item's
 *  *first* line's markup ends. On a continuation line whose text ends before
 *  that column (`- [ ] \n 2,5h|`) the slice is blank, so Enter "exits the empty
 *  item" and deletes the line's text. Enter may only delete whitespace and
 *  markup; if upstream would delete anything else, decline, and the
 *  defaultKeymap's plain newline runs. */
export const insertNewlineContinueMarkup: Command = (view) => {
  const { state } = view;
  let tr: Transaction | undefined;
  if (!continueMarkup({ state, dispatch: (t) => { tr = t; } }) || !tr) return false;
  let safe = true;
  tr.changes.iterChanges((fromA, toA) => {
    if (!onlyMarkup(state, fromA, toA)) safe = false;
  });
  if (!safe) return false;
  replaceMarkers(view, { changes: tr.changes, selection: tr.newSelection, scrollIntoView: true, userEvent: 'input' });
  return true;
};

/** Keyboard shortcuts mirroring the toolbar actions, plus markdown-aware
 *  Enter/Backspace. We bind Enter ourselves (lang-markdown's keymap is disabled
 *  via addKeymap:false in editor.ts) with `nonTightLists: false` so a double
 *  Enter on an empty list item *exits* the list instead of inserting a blank
 *  line and turning the list "loose" — which otherwise compounds a blank line
 *  before every subsequent item. Both commands return false outside markdown
 *  markup, so the defaultKeymap fallbacks (newline / delete) still apply. */
export const markdownKeymap: KeyBinding[] = [
  { key: 'Enter', run: insertNewlineContinueMarkup },
  { key: 'Backspace', run: deleteMarkupBackward },
  { key: 'Mod-b', run: toggleBold },
  { key: 'Mod-i', run: toggleItalic },
  { key: 'Mod-Shift-x', run: toggleStrikethrough },
  { key: 'Mod-e', run: toggleInlineCode },
  { key: 'Mod-Shift-h', run: cycleHeading },
  { key: 'Mod-Shift-8', run: toggleBullet },
  { key: 'Mod-Shift-c', run: toggleChecklist },
  { key: 'Tab', run: indentItem, shift: outdentItem },
];

/** Ctrl+Up/Down moves the caret's line (or the selected lines) up or down.
 *  CodeMirror's defaultKeymap binds Alt-ArrowUp/Down, VS Code's and Zed's
 *  keys, to the same commands, and those keep working. On
 *  macOS Ctrl+Up/Down is Mission Control and CodeMirror's page keys, so there
 *  it stays ⌥↑/⌥↓. moveLine stands down in read mode by itself. */
export const moveLineKeymap: KeyBinding[] = [
  { key: 'Ctrl-ArrowUp', mac: 'Alt-ArrowUp', run: moveLineUp },
  { key: 'Ctrl-ArrowDown', mac: 'Alt-ArrowDown', run: moveLineDown },
];
