import { syntaxTree } from '@codemirror/language';
import { type ChangeDesc, type EditorState, type Line, type Range, StateField, type Text, type TransactionSpec } from '@codemirror/state';
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from '@codemirror/view';
import { footnotes } from './footnote.ts';
import { HIGHLIGHT_COLORS } from './highlight.ts';
import { type LinkDefs, type LinkInfo, linkDefs, linkInfo, sameLinkDefs } from './link-refs.ts';
import { holdReveal, isHeld, revealSelection } from './reveal.ts';
import { FootnoteListWidget, FootnoteRefWidget, followFootnote } from './widgets/footnote.ts';
import { BulletWidget } from './widgets/bullet.ts';
import { CheckboxWidget } from './widgets/checkbox.ts';
import { CopyButtonWidget } from './widgets/copy-button.ts';
import { CALLOUT, CalloutLabelWidget, calloutGroup } from './widgets/callout.ts';
import { MAX_TEX, MathWidget, mathCost } from './widgets/math.ts';
import { MermaidWidget } from './widgets/mermaid.ts';
import { sanitizedSvg, SvgWidget } from './widgets/svg.ts';
import { type Segment, type TableSpec, TableWidget } from './widgets/table.ts';

/**
 * Obsidian-style "reveal on cursor": markdown syntax markers are hidden unless
 * the cursor / selection touches the same line, in which case the raw markup is
 * shown so it can be edited. Reveal is per-line (not per-node).
 */
function lineHasSelection(state: EditorState, pos: number): boolean {
  const line = state.doc.lineAt(pos);
  return rangeHasSelection(state, line.from, line.to);
}

// Inline nodes whose whole range gets a styling class.
const INLINE_MARK_CLASS: Record<string, string> = {
  StrongEmphasis: 'md-strong',
  Emphasis: 'md-emphasis',
  InlineCode: 'md-inline-code',
  Strikethrough: 'md-strike',
  Highlight: 'md-highlight',
  InlineFootnote: 'md-footnote-inline',
};

// A highlight's color, from the emoji right after its `==`, or undefined.
function highlightColor(node: { from: number }, doc: Text): string | undefined {
  return HIGHLIGHT_COLORS[doc.sliceString(node.from + 2, node.from + 4)];
}

const highlightClass = (color: string | undefined): string =>
  (color ? `md-highlight md-highlight-${color}` : 'md-highlight');

// Syntax-marker nodes that get hidden (unless revealed on the active line).
const HIDDEN_MARKS = new Set([
  'EmphasisMark',
  'CodeMark',
  'StrikethroughMark',
  'HighlightMark',
  'HeaderMark',
  'QuoteMark',
  'LinkMark',
  // `[text](url "the title")` — the title belongs to the destination, so it is
  // hidden with it rather than leaking into the rendered text.
  'LinkTitle',
  // The `[^` and `]` of a reference, and the `^[` and `]` of an inline footnote.
  // A definition's marker is not hidden: see the footnote branch below.
  'FootnoteMark',
]);

// Hidden by the stylesheet (`.md-hidden`), not replaced: CodeMirror draws a
// replaced range as an empty widget between two cursor-buffer images, three
// elements for every `**`, `[` or `](url)`, and laying them out was most of the
// time a screen of prose took to scroll in. The caret steps over them through
// the plugin's `atomicRanges`, as it did over a replaced range; at a line's
// ends they are still replaced (see `replaceAtLineEnds`).
const hidden = Decoration.mark({ class: 'md-hidden' });
const replaced = Decoration.replace({});
const bullet = Decoration.replace({ widget: new BulletWidget() });
// A list item's indent and marker, boxed to the width its line hangs by.
// Inclusive, or the box would close before a bullet or checkbox drawn at its
// edge and leave the widget outside it.
const listPrefix = Decoration.mark({ class: 'md-list-prefix', inclusive: true });
// On the caret's line the box stops short of the space that ends the raw
// marker. A browser composes (an IME, a phone keyboard's word in progress)
// into the text just before the caret, and CodeMirror leaves it there until
// the composition ends: with that space in the box, an item's first word was
// typed inside it, set against the box's far edge.
const listPrefixRaw = Decoration.mark({ class: 'md-list-prefix md-list-prefix-raw', inclusive: true });

// A character decides a line's direction only if it is a letter or one of the
// explicit direction marks. Digits and punctuation do not — and `\p{Script=…}`
// alone would not know that: `\p{Script=Arabic}` also covers the Arabic-Indic
// digits and the Arabic percent sign, which would turn `٢٠٢٤ report` into an
// RTL line.
const DECIDES = /[\p{L}\u200e\u200f\u061c]/u;
// RLM and ALM state the direction outright; the rest are the RTL scripts a note
// might plausibly be written in.
//
// ponytail: living scripts only. Unicode has two dozen more RTL scripts —
// Phoenician, Avestan, Old Turkic — and adding them costs a longer regex for
// text nobody is taking notes in.
// Leading block syntax is not content. The `x` in `- [x]` is a letter and would
// decide the line before its text did, so ticking a task in an Arabic list
// turned the whole item around — and unticking it turned it back.
const BLOCK_MARKERS = /^[\s>]*(?:[-*+]|\d+[.)])?\s*(?:\[[ xX]\])?\s*/;
const RTL = /[\u200f\u061c\p{Script=Adlam}\p{Script=Arabic}\p{Script=Hanifi_Rohingya}\p{Script=Hebrew}\p{Script=Mandaic}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Syriac}\p{Script=Thaana}]/u;

// Blocks pinned left-to-right whatever they contain: code, and TeX.
const LTR_BLOCK = /^(?:FencedCode|CodeBlock|MathBlock)$/;

// Is this line inside a code block? Code is pinned left-to-right whatever it
// contains, so it cannot speak for the block around it.
function isCode(state: EditorState, line: Line): boolean {
  for (let n = syntaxTree(state).resolveInner(line.to, -1); ; n = n.parent) {
    if (LTR_BLOCK.test(n.name)) return true;
    if (!n.parent) return false;
  }
}

/**
 * The direction a block reads in: the first of its lines that decides one,
 * skipping the ones inside code. A quote opening with a fenced block would
 * otherwise take its direction from `const x = 1`, and draw its bar on the far
 * side of the Arabic prose below it.
 *
 * Scanned line by line rather than over one slice of the whole block — a table
 * or an indented block thousands of lines long would be copied out and scanned
 * end to end on every rebuild, and rebuilds happen on every caret move.
 *
 * ponytail: it gives up after 200 lines. A block that has said nothing by then
 * is a wall of digits, and scanning it per undecided line is quadratic; the
 * answer is on the first line in anything anyone writes.
 */
function blockDirection(state: EditorState, from: number, to: number): 'ltr' | 'rtl' | null {
  const doc = state.doc;
  for (let pos = from, seen = 0; pos <= to && seen < 200; seen++) {
    const line = doc.lineAt(pos);
    if (!isCode(state, line)) {
      const dir = lineDirection(proseText(state, line));
      if (dir) return dir;
    }
    pos = line.to + 1;
  }
  return null;
}

// A line's text with its math blanked out: TeX letters are not prose.
function proseText(state: EditorState, line: Line): string {
  // Built in one pass: rebuilding the line per formula was quadratic, seconds
  // a keystroke on a long line of them.
  let text = '';
  let at = 0;
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter: (n) => {
      if (n.name !== 'InlineMath' && n.name !== 'DisplayMath') return;
      const a = Math.max(n.from, line.from) - line.from;
      const b = Math.min(n.to, line.to) - line.from;
      text += line.text.slice(at, a) + ' '.repeat(b - a);
      at = b;
      return false;
    },
  });
  return text + line.text.slice(at);
}

// A callout's `[!type]` marker is drawn as an icon, so its Latin letters are not
// the line's text: `> [!note] ملاحظة` is Arabic, not left-to-right.
const CALLOUT_MARKER = /^\[![\w-]+\][+-]?/;

export function lineDirection(text: string): 'ltr' | 'rtl' | null {
  for (const ch of text.replace(BLOCK_MARKERS, '').replace(CALLOUT_MARKER, '')) {
    if (DECIDES.test(ch)) return RTL.test(ch) ? 'rtl' : 'ltr';
  }
  return null;
}

// Where a block overrules its lines. Code is always left-to-right, or a comment
// opening in Arabic turns the line around. A table reads one way throughout, or
// a mixed row reverses its pipes and slides its cells under the wrong headers.
// A quote or list decides only for a line with no letters of its own — a bare
// `>` between paragraphs, the `- ` of an item just opened — so the line does
// not sit at the far edge and jump across on the first keystroke.
//
// A code block inside a right-to-left quote therefore holds lines of two
// directions. The quote bar copes with that — its side comes from the quote,
// not from the line (see the md-quote-ltr / md-quote-rtl classes above).
function directionAt(state: EditorState, line: Line): 'ltr' | 'rtl' | null {
  let own = lineDirection(proseText(state, line));
  // Resolved at the line's end, not its start: an indented code block begins
  // after the indent, so the first column is not inside it.
  for (let n = syntaxTree(state).resolveInner(line.to, -1); ; n = n.parent) {
    if (LTR_BLOCK.test(n.name)) return 'ltr';
    if (n.name === 'Table') return blockDirection(state, n.from, n.to);
    if (!own && /^(?:Blockquote|BulletList|OrderedList)$/.test(n.name)) {
      own = blockDirection(state, n.from, n.to);
    }
    if (!n.parent) return own;
  }
  return own;
}

// The list item a node sits in, if any.
function itemAround(node: SyntaxNodeLike): SyntaxNodeLike | null {
  let up = node.parent;
  while (up && up.name !== 'ListItem') up = up.parent;
  return up;
}

// The checkbox of a task item, if it is on the marker's line: `[ ]` opening a
// later paragraph of the item is a task to the parser too, and not this.
function taskMarker(state: EditorState, mark: SyntaxNodeLike): SyntaxNodeLike | null {
  const task = mark.nextSibling?.name === 'Task' ? mark.nextSibling.getChild('TaskMarker') : null;
  return task && task.to <= state.doc.lineAt(mark.from).to ? task : null;
}

/**
 * How far in a list item's text starts, as a CSS sum of the stylesheet's own
 * lengths (`.cm-line.md-list` in live-preview.css), so its wrapped lines can
 * start there too. The text's own width cannot say: it is in a proportional
 * font, and a bullet or a checkbox is drawn in place of the marker.
 *
 * An item starts under its parent's text, or as far in as its own indentation
 * reaches if that is further: `  - item` under no parent, or under a `1. `
 * that takes three spaces to nest in.
 */
function listHang(state: EditorState, item: SyntaxNodeLike): string {
  // ponytail: the nearest 32 levels, in a loop. The stylesheet caps the hang
  // long before that, and one line of a thousand `- ` nests as deep: summed
  // level by level it overflowed the stack, in a style as long as the line.
  const chain: SyntaxNodeLike[] = [];
  for (let at: SyntaxNodeLike | null = item; at && chain.length < 32; at = itemAround(at)) chain.push(at);
  let hang = '0px';
  for (const at of chain.reverse()) {
    const mark = at.getChild('ListMark');
    if (!mark) continue;
    // Up to the marker, not the item: a top-level item starts where its line
    // does, before its indent.
    const line = state.doc.lineAt(mark.from);
    let indent = 0;
    for (const ch of line.text.slice(0, mark.from - line.from)) {
      if (ch === ' ' || ch === '\t') indent += ch === ' ' ? 1 : state.tabSize;
    }
    // A number keeps its digits; a task's checkbox stands in for its bullet.
    const task = taskMarker(state, mark) !== null;
    const own = [
      mark.to - mark.from > 1 ? `${mark.to - mark.from} * var(--md-digit)` : task ? '' : 'var(--md-bullet)',
      task ? 'var(--md-task)' : '',
    ].filter(Boolean).join(' + ');
    hang = `max(${hang}, ${indent} * var(--md-space)) + ${own}`;
  }
  return hang;
}

// One direction per line, not one per document: a note can mix an Arabic
// paragraph with an English one. It sits on the line, not on the inline spans —
// per span, a line like `**عربي** text` would be judged in fragments and lay
// itself out in pieces. CodeMirror only reads direction per line when
// `perLineTextDirection` is on (see ./index.ts); without that facet the text
// would look right while the caret still moved as if everything were LTR.
const dirDeco = {
  ltr: Decoration.line({ attributes: { dir: 'ltr' } }),
  rtl: Decoration.line({ attributes: { dir: 'rtl' } }),
};

// The lezer node type, read off the API instead of imported: `@lezer/common` is
// a transitive dependency here, not one this package declares.
export type SyntaxNodeLike = ReturnType<ReturnType<typeof syntaxTree>['resolveInner']>;

// Does the selection touch anything between `from` and `to`? Blocks reveal
// their source on the same rule single lines do, just over a range.
// A read-only editor (read mode, the history viewer) reveals nothing: there is
// no editing to show the source for, and a link has to stay a link to be tapped.
function rangeHasSelection(state: EditorState, from: number, to: number): boolean {
  if (state.readOnly) return false;
  return revealSelection(state).ranges.some((r) => r.from <= to && r.to >= from);
}

// Which URL node is a link's *destination*? Not simply "a URL inside a Link":
// GFM parses autolink-shaped link TEXT into a URL node too, so
// `[www.a.com](https://b.com)` contains two of them. Treating both as the
// destination hid the text as well and the link vanished from the preview
// entirely — blank in a table cell, invisible inline. The destination is the
// one introduced by the `](`.
function isLinkDestination(node: SyntaxNodeLike, doc: Text): boolean {
  const parent = node.parent?.name;
  if (parent !== 'Link' && parent !== 'Image') return false;
  const prev = node.prevSibling;
  return prev?.name === 'LinkMark' && doc.sliceString(prev.from, prev.to) === '(';
}

// `[a][ref]` carries its reference in a LinkLabel, which is syntax and should
// not be read out. Images take the same form (`![a][ref]`). The node also names
// a definition line (`[a]: url`), where it IS the content, so the one directly
// under a LinkReference stays visible.
function isReferenceLabel(node: SyntaxNodeLike): boolean {
  if (node.name !== 'LinkLabel') return false;
  const parent = node.parent?.name;
  return parent === 'Link' || parent === 'Image';
}

// What the link or image a node is directly part of is, from the ones met so far.
function linkAround(node: SyntaxNodeLike, links: Map<number, LinkInfo>): LinkInfo | undefined {
  const parent = node.parent;
  return parent && (parent.name === 'Link' || parent.name === 'Image') ? links.get(parent.from) : undefined;
}

// A link-reference definition (`[a]: url "title"`) has no rendered form, so it
// is left readable as source — nothing inside one is decoration. Hiding by node
// name alone ate the `:` (leaving `[a] url`) and then the title, each time
// silently changing what the line appears to say. Scoping by parent covers the
// whole line at once: LinkReference's children are exactly LinkLabel,
// LinkMark(:), URL and an optional LinkTitle.
function inDefinition(node: SyntaxNodeLike): boolean {
  return node.parent?.name === 'LinkReference';
}

// A cell's text, split where the live preview would paint it differently. The
// markers that produce the formatting are dropped, the rest keeps the same
// `md-*` classes the editor uses everywhere else.
//
// `numberAt` (read mode only) turns footnote references into their numbers.
function cellSegments(
  cell: SyntaxNodeLike, doc: Text, defs: LinkDefs, cls?: string, numberAt?: Map<number, number>,
): Segment[] {
  const out: Segment[] = [];
  const link = cell.name === 'Link' || cell.name === 'Image' ? linkInfo(cell, doc, defs) : null;
  let pos = cell.from;
  for (let child = cell.firstChild; child; child = child.nextSibling) {
    if (child.from > pos) out.push({ text: doc.sliceString(pos, child.from), cls });
    pos = child.to;
    if (link?.plain && (child.name === 'LinkMark' || child.name === 'LinkLabel')) {
      out.push({ text: doc.sliceString(child.from, child.to), cls });
      continue;
    }
    if (HIDDEN_MARKS.has(child.name) && !inDefinition(child)) continue;
    if (isReferenceLabel(child)) continue;
    if (child.name === 'URL') {
      const text = doc.sliceString(child.from, child.to);
      if (link && !link.plain) {
        // The destination is redundant with the link text we already emit, so
        // it stays dropped, unless there is no text; autolink-shaped link
        // *text* is that text and has to survive. The enclosing Link supplies
        // the href either way.
        if (isLinkDestination(child, doc) && !link.bare) continue;
        out.push({ text, cls });
        continue;
      }
      // A bare autolink has no link text — it IS the visible link. Skipping it
      // rendered the whole cell empty while the source clearly had content.
      out.push({ text, cls: 'md-link', href: safeHref(text) ?? undefined });
      continue;
    }
    if (child.name === 'InlineMath' || child.name === 'DisplayMath') {
      // As for code in a cell, `\|` is how the TeX holds a pipe: GFM takes
      // the `\` off before anything else reads the cell.
      const tex = mathTex(child, doc)?.replace(/\\\|/g, '|');
      const text = doc.sliceString(child.from, child.to);
      out.push(tex ? { text, math: { tex, display: child.name === 'DisplayMath' } } : { text, cls });
      continue;
    }
    if (child.name === 'Highlight') {
      const color = highlightColor(child, doc);
      const inner = cellSegments(child, doc, defs, highlightClass(color), numberAt);
      // The emoji is the start of the first segment, right after the hidden `==`.
      if (color && inner[0]) inner[0] = { ...inner[0], text: inner[0].text.slice(2) };
      out.push(...inner.filter((seg) => seg.text !== '' || seg.href !== undefined));
      continue;
    }
    if (child.name === 'FootnoteReference' || child.name === 'InlineFootnote') {
      const labelNode = child.getChild('FootnoteLabel');
      const label = labelNode ? doc.sliceString(labelNode.from, labelNode.to) : null;
      const n = numberAt?.get(child.from) ?? null;
      if (n !== null) {
        out.push({ text: String(n), cls: 'md-footnote-ref', fn: { label, n } });
      } else if (label !== null) {
        out.push({ text: label, cls: 'md-footnote-ref', fn: { label, n } });
      } else {
        out.push(...cellSegments(child, doc, defs, 'md-footnote-inline'));
      }
      continue;
    }
    if (child.name === 'FootnoteLabel' && child.parent?.name === 'FootnoteDefinition') continue;
    if (child.name === 'Escape') {
      // `\|` is the only way to put a pipe in a cell; show the pipe, not both.
      out.push({ text: doc.sliceString(child.from + 1, child.to), cls });
      continue;
    }
    if (child.name === 'Link') {
      const { plain, url } = linkInfo(child, doc, defs);
      const inner = cellSegments(child, doc, defs, cls, numberAt);
      if (plain) {
        out.push(...inner);
        continue;
      }
      const href = safeHref(url) ?? undefined;
      // Math in the link text is typeset, the text around it still the link.
      if (inner.some((seg) => seg.math)) {
        out.push(...inner.map((seg) => (seg.math ? seg : { text: seg.text, cls: 'md-link', href })));
        continue;
      }
      out.push({ text: inner.map((seg) => seg.text).join(''), cls: 'md-link', href });
      continue;
    }
    out.push(...cellSegments(child, doc, defs, INLINE_MARK_CLASS[child.name] ?? cls, numberAt));
  }
  if (pos < cell.to) out.push({ text: doc.sliceString(pos, cell.to), cls });
  return out.filter((s) => s.text !== '' || s.href !== undefined);
}

// A row's cells, empty ones included. The parser emits a TableCell only where
// there is content, so `| 1 |   | 3 |` would arrive as two cells and slide `3`
// under the second column — silent, and invisible in a view that hides the
// source. The pipes are the truth, so the cells are read between them.
function rowCells(row: SyntaxNodeLike, doc: Text, defs: LinkDefs, numberAt?: Map<number, number>): Segment[][] {
  const cells: Segment[][] = [];
  let openedAt: number | null = null;
  for (let child = row.firstChild; child; child = child.nextSibling) {
    if (child.name === 'TableCell') {
      cells.push(cellSegments(child, doc, defs, undefined, numberAt));
      openedAt = null;
      continue;
    }
    if (child.name !== 'TableDelimiter') continue;
    // Two pipes with nothing but space between them: an empty cell.
    if (openedAt !== null && doc.sliceString(openedAt, child.from).trim() === '') {
      cells.push([]);
    }
    openedAt = child.to;
  }
  return cells;
}

// `|:---|---:|:---:|` -> one alignment per column.
function columnAlignment(row: string): TableSpec['align'] {
  return row
    .replace(/^\s*\|/, '')
    .replace(/\|\s*$/, '')
    .split('|')
    .map((spec) => {
      const left = spec.trim().startsWith(':');
      const right = spec.trim().endsWith(':');
      if (left && right) return 'center' as const;
      if (right) return 'end' as const;
      if (left) return 'start' as const;
      return null;
    });
}

function headingClass(name: string): string | null {
  const m = /^ATXHeading(\d)$/.exec(name);
  return m ? `md-h${m[1]}` : null;
}

// Turn a link destination into an href we are willing to hand to window.open,
// or null to leave it unclickable. The document is shared over chat, so the
// destination is peer-controlled: a `[click me](javascript:...)` planted by
// another peer must never reach window.open. Only http(s) and mailto pass.
// A scheme-less autolink gets the scheme it implies — `www.foo` is a host,
// `a@b.com` is an email (`https://mailto:a@b.com` was the old bug).
function safeHref(url: string): string | null {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url);
  if (scheme) return /^(https?|mailto)$/i.test(scheme[1]) ? url : null;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(url)) return `mailto:${url}`;
  // Anything else scheme-less (`/foo`, `#anchor`, '') is not openable here.
  return /^[\w-]+(\.[\w-]+)+/.test(url) ? `https://${url}` : null;
}

/**
 * Open a previewed link on click. The link is a styled span (not a real anchor,
 * which contenteditable would swallow), so we open its data-href ourselves.
 * webxdc runs sandboxed: the messenger handles `window.open` for http(s),
 * routing to the system browser.
 */
export const linkClickHandler = EditorView.domEventHandlers({
  mousedown(event, view) {
    const target = event.target as HTMLElement | null;
    if (followFootnote(view, target)) {
      event.preventDefault();
      return true;
    }
    const href = target?.closest<HTMLElement>('.md-link[data-href]')?.dataset.href;
    if (!href) return false;
    event.preventDefault();
    window.open(href, '_blank');
    return true;
  },
});

export function buildDecorations(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  const buttoned = new Set<number>();
  // The list item whose text each line hangs under, by the line's start.
  const hanging = new Map<number, SyntaxNodeLike>();
  const { state } = view;
  const doc = state.doc;
  const defs = linkDefs(state);
  // Each link and image met, by where it starts, for the parts inside it.
  const links = new Map<number, LinkInfo>();
  // Styling over text is cut at each line's end, not drawn as one mark across
  // the break: after an Enter inside bold, CodeMirror 6.43 lost its place in
  // such a mark as a phone keyboard started composing the next word, and wrote
  // the word's letters into the document several times over.
  const styled = (deco: Decoration, from: number, to: number): void => {
    for (let pos = from; pos < to;) {
      const line = doc.lineAt(pos);
      const end = Math.min(to, line.to);
      if (end > pos) ranges.push(deco.range(pos, end));
      pos = line.to + 1;
    }
  };

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter: (node) => {
        const name = node.name;
        // A link's text, clickable through `data-href` unless its line is being
        // edited.
        const linkMark = (destination: string): void => {
          const url = lineHasSelection(state, node.from) ? null : safeHref(destination);
          styled(
            Decoration.mark({ class: 'md-link', attributes: url ? { 'data-href': url } : undefined }),
            node.from,
            node.to,
          );
        };

        // --- Lists: wrapped lines hang under the item's text. Noted from the
        //     item, not its marker: a line too long to draw whole is walked
        //     in pieces, and most of them do not hold the marker. `- - text`
        //     and `- > - text` open two items on one line; the last one's
        //     text is the line's.
        if (name === 'ListItem') {
          const line = doc.lineAt(node.from);
          if (line.to >= from) hanging.set(line.from, node.node);
        }

        // --- Block-level: headings, blockquotes, fenced code -> line classes
        const hClass = headingClass(name);
        if (hClass) {
          const line = doc.lineAt(node.from);
          ranges.push(Decoration.line({ class: hClass }).range(line.from));
          return;
        }
        // A heading underlined with `===` or `---`: every line above the
        // underline. Not while the caret is on the underline, which may be the
        // `-` of a list being started under a paragraph.
        const setext = /^SetextHeading(\d)$/.exec(name);
        if (setext) {
          const underline = node.node.getChild('HeaderMark');
          if (!underline || lineHasSelection(state, underline.from)) return;
          const end = Math.min(to, doc.lineAt(underline.from).from - 1);
          for (let pos = Math.max(from, node.from); pos <= end;) {
            const line = doc.lineAt(pos);
            ranges.push(Decoration.line({ class: `md-h${setext[1]}` }).range(line.from));
            pos = line.to + 1;
          }
          return;
        }
        // A drawn ```mermaid block is the mermaid field's: no copy button, and
        // no code-block lines under the diagram.
        if (name === 'FencedCode' && renderedMermaid(state, node.node) !== null) return false;
        if (name === 'FencedCode') {
          // Copy button on the opening fence, carrying the block body only
          // (CodeText excludes the ``` fences and the info string).
          //
          // getChildren, not getChild: inside a blockquote or a list item the
          // body is split into one CodeText per line (the QuoteMarks and the
          // list indent interrupt it), so the first child alone would copy just
          // the first line. The pieces already carry their own line breaks, so
          // concatenating them keeps the body byte-for-byte -- including its
          // lack of a trailing newline.
          const body = node.node.getChildren('CodeText');
          const anchor = doc.lineAt(node.from).to;
          if (body.length > 0 && !buttoned.has(anchor)) {
            // A block can be entered once per visible range (CodeMirror splits
            // the viewport around very long lines), and two widgets at one
            // position would stack invisibly.
            buttoned.add(anchor);
            ranges.push(
              Decoration.widget({
                widget: new CopyButtonWidget(
                  body.map((part) => doc.sliceString(part.from, part.to)).join(''),
                ),
                side: 1,
              }).range(anchor),
            );
          }
        }
        // A `$$` block being edited looks like the code block it is typed as.
        // Rendered, the math field below replaces it — all but the `> ` or
        // `- ` it starts after, which stays a line of its own and must not be
        // painted as code.
        if (name === 'MathBlock' && renderedTex(state, node.node) !== null) return false;
        if (name === 'Blockquote' || name === 'FencedCode' || name === 'MathBlock') {
          // `- > text` parses as a ListItem directly containing a Blockquote
          // (valid CommonMark). Styling it as a quote too would double up
          // with the bullet on the same line, so a quote that *is* a list
          // item's content renders as plain list-item text instead.
          if (name === 'Blockquote' && node.node.parent?.name === 'ListItem') {
            return;
          }
          // An Obsidian callout (`> [!info] Title`) is a quote drawn as a box in
          // its type's colour, its `[!info]` marker stood in for by the type's
          // icon. Only the first line can hold the marker.
          const quoteDir = name === 'Blockquote' ? (blockDirection(state, node.from, node.to) ?? 'ltr') : '';
          const callout = name === 'Blockquote'
            ? CALLOUT.exec(doc.sliceString(node.from, doc.lineAt(node.from).to))
            : null;
          // The quote's bar belongs to the quote, not to the line. A quote can
          // hold lines of both directions — an English sentence among Arabic
          // ones, a code block that is always left-to-right — and a bar placed
          // by each line's own direction crosses to the other side in the
          // middle of the quote. So the side is stated once, from the quote's
          // direction, and every one of its lines carries it.
          //
          // A quote nested in one of the opposite direction therefore draws
          // both bars on its lines, which reads as a box around the inner
          // quote. Fine, and better than a spine that breaks.
          // A callout inside callouts paints its ancestors' bars and tints in
          // a strip at its start, so its lines need every level's colour. A
          // line carries all its callouts' type classes, which cannot say
          // which one is innermost, so each callout names its colour for its
          // own level instead: `--callout-2: var(--callout-tip)`. The CSS
          // draws at most three levels; ponytail: a fourth reuses level 3.
          let depth = 1;
          if (callout) {
            for (let up = node.node.parent; up; up = up.parent) {
              if (up.name === 'Blockquote' && CALLOUT.test(doc.sliceString(up.from, doc.lineAt(up.from).to))) depth++;
            }
            depth = Math.min(depth, 3);
          }
          const cls = callout
            ? `md-callout md-callout-${calloutGroup(callout[1])} md-callout-${quoteDir}` +
              (depth > 1 ? ` md-callout-d${depth}` : '')
            : name === 'Blockquote' ? `md-quote md-quote-${quoteDir}` : 'md-code-block';
          const attributes = callout ? { style: `--callout-${depth}: var(--callout-${calloutGroup(callout[1])})` } : undefined;
          let pos = node.from;
          while (pos <= node.to) {
            const line = doc.lineAt(pos);
            const isLast = line.to + 1 > node.to;
            // The block's background is painted per line, so the first and last
            // get tagged for the CSS to round the outer corners. A one-line
            // block gets both, which is why they set corners and not the
            // `border-radius` shorthand.
            // A nested callout's last line is not the box's bottom: the
            // outermost callout rounds that.
            const edges = name === 'Blockquote'
              ? (callout && pos === node.from ? ' md-callout-head' : '') +
                (callout && isLast && depth === 1 ? ' md-callout-last' : '')
              : (pos === node.from ? ' md-code-first' : '') + (isLast ? ' md-code-last' : '');
            ranges.push(Decoration.line({ class: cls + edges, attributes }).range(line.from));
            if (isLast) break;
            pos = line.to + 1;
          }
          // The marker goes unless its line is being edited, as the other markup does.
          if (callout && !lineHasSelection(state, node.from)) {
            const type = callout[1];
            // From the marker's end in the document, not the line's start: the
            // quote may be indented or nested, so the match begins mid-line.
            const title = doc.sliceString(node.from + callout[0].length, doc.lineAt(node.from).to).trim();
            // Obsidian shows the type identifier in title case: `[!ERROR]` is "Error".
            const name = type.charAt(0).toUpperCase() + type.slice(1).toLowerCase();
            ranges.push(
              Decoration.replace({ widget: new CalloutLabelWidget(calloutGroup(type), title ? '' : name, name) })
                .range(node.from + callout[0].indexOf('[!'), node.from + callout[0].length),
            );
          }
          return;
        }

        // --- Footnote definition: its lines a little smaller. The `[^1]:` that
        //     names it is styled below, not hidden, so the reader can tell which
        //     note it is. The note's text is decorated as the children are visited.
        if (name === 'FootnoteDefinition') {
          // In read mode the note is listed at the end instead (footnoteListField).
          if (state.readOnly) return false;
          for (let pos = node.from; pos <= node.to;) {
            const line = doc.lineAt(pos);
            ranges.push(Decoration.line({ class: 'md-footnote-def' }).range(line.from));
            pos = line.to + 1;
          }
          return;
        }

        // --- Thematic break (`---`, `***`, `___`, any length, spaces allowed
        //     between markers): draw the rule with a line class and hide the
        //     markers. The parser already rejects the near-misses (2 markers,
        //     trailing text, `---` under text is a setext heading, anything
        //     inside a code fence). Under the cursor the raw markers show
        //     alone, as in Obsidian: no rule underneath until the cursor
        //     leaves the line.
        if (name === 'HorizontalRule') {
          if (lineHasSelection(state, node.from)) return;
          const line = doc.lineAt(node.from);
          // ponytail: a rule after a list marker (`1. ___`, `- ***`) stays
          // text, since the line-wide stripe would strike through the marker.
          // A widget replacing just the markers would draw it if anyone asks.
          if (!/^[\s>]*$/.test(doc.sliceString(line.from, node.from))) return;
          ranges.push(Decoration.line({ class: 'md-hr' }).range(line.from));
          ranges.push(hidden.range(node.from, node.to));
          return;
        }

        // --- Highlight: a color emoji right after the opening `==` picks the
        //     color, and is hidden with the marks, as the rest of the markup.
        if (name === 'Highlight') {
          const color = highlightColor(node, doc);
          styled(Decoration.mark({ class: highlightClass(color) }), node.from, node.to);
          if (color && !lineHasSelection(state, node.from)) {
            ranges.push(hidden.range(node.from + 2, node.from + 4));
          }
          return;
        }

        // --- Footnotes in read mode: a reference or an inline note is its
        //     number, as in Obsidian's reading view, and the notes are listed
        //     at the end. One whose label is defined nowhere stays as it is.
        if (state.readOnly && (name === 'FootnoteReference' || name === 'InlineFootnote')) {
          const n = footnotes(state).numberAt.get(node.from);
          if (n !== undefined) {
            ranges.push(Decoration.replace({ widget: new FootnoteRefWidget(n) }).range(node.from, node.to));
            return false;
          }
        }

        // --- Inline emphasis / code styling
        const inlineClass = INLINE_MARK_CLASS[name];
        if (inlineClass) {
          styled(Decoration.mark({ class: inlineClass }), node.from, node.to);
          return;
        }
        if (name === 'Link' || name === 'Image') {
          const link = linkInfo(node.node, doc, defs);
          links.set(node.from, link);
          if (link.plain || name === 'Image') return;
          // In preview (markers hidden) the link text becomes clickable via a
          // data-href the click handler below opens; while editing the line we
          // leave it as plain styled text so the raw `[text](url)` stays editable.
          linkMark(link.url);
          return;
        }
        if (name === 'URL') {
          // Inside a `[text](url)` link or `![alt](url)` image the URL is the
          // destination — redundant with the shown text/alt, so hide it (raw on
          // the active line). A standalone URL (bare autolink or `<url>`) is
          // itself the visible link, so style it like a link instead of hiding.
          const link = linkAround(node.node, links);
          if (link && !link.plain) {
            // Only the destination is redundant, and only if there is a text to
            // show for it. Autolink-shaped link text is
            // left alone: the enclosing Link already carries the class and the
            // data-href, so marking it again here would point a click at the
            // text instead of the real destination.
            if (!link.bare && isLinkDestination(node.node, doc) && !lineHasSelection(state, node.from)) {
              ranges.push(hidden.range(node.from, node.to));
            }
            return;
          }
          linkMark(doc.sliceString(node.from, node.to));
          return;
        }

        // --- List bullets: task items render as just the checkbox (hide the
        //     bullet); plain bullets show a • glyph. Both reveal the raw marker
        //     on the active line. Ordered lists keep their number.
        if (name === 'ListMark') {
          const markText = doc.sliceString(node.from, node.to);
          if (!/^[-*+]$/.test(markText)) return;
          if (lineHasSelection(state, node.from)) return;
          let end = node.to;
          if (doc.sliceString(end, end + 1) === ' ') end++;
          const after = doc.sliceString(end, doc.lineAt(node.from).to);
          ranges.push(
            /^\[[ xX]\]/.test(after)
              ? hidden.range(node.from, end)
              : bullet.range(node.from, end),
          );
          return;
        }

        // --- Task checkbox widget (click toggles); reveals raw `[ ]` on the
        //     active line so the whole item reads as markdown when edited.
        if (name === 'TaskMarker') {
          if (lineHasSelection(state, node.from)) return;
          const text = doc.sliceString(node.from, node.to);
          const checked = /\[[xX]\]/.test(text);
          ranges.push(
            Decoration.replace({
              widget: new CheckboxWidget(checked, node.from, node.to),
            }).range(node.from, node.to),
          );
          return;
        }

        // Brackets with no link behind them stay as typed.
        if ((name === 'LinkMark' || name === 'LinkLabel') && linkAround(node.node, links)?.plain) return;

        if (isReferenceLabel(node.node)) {
          if (!lineHasSelection(state, node.from)) {
            ranges.push(hidden.range(node.from, node.to));
          }
          return;
        }

        // --- Footnotes: a reference's number is a superscript; a definition's
        //     marker and label are muted (their brackets stay, see HIDDEN_MARKS).
        const footnoteParent = node.node.parent?.name;
        if (name === 'FootnoteLabel' && footnoteParent === 'FootnoteReference') {
          // A tap follows it to its note, as for a link: not on the line
          // being edited, where it is source.
          const label = doc.sliceString(node.from, node.to);
          const follow = !lineHasSelection(state, node.from) && footnotes(state).defs.has(label);
          ranges.push(Decoration.mark({
            class: 'md-footnote-ref',
            attributes: follow ? { 'data-fn-label': label } : undefined,
          }).range(node.from, node.to));
          return;
        }
        if ((name === 'FootnoteMark' || name === 'FootnoteLabel') && footnoteParent === 'FootnoteDefinition') {
          ranges.push(Decoration.mark({ class: 'md-footnote-label' }).range(node.from, node.to));
          return;
        }

        // --- Hide syntax markers, revealing them on the active line
        if (HIDDEN_MARKS.has(name) && !inDefinition(node.node)) {
          if (lineHasSelection(state, node.from)) return;
          let end = node.to;
          // For heading markers, also swallow the trailing space(s).
          if (name === 'HeaderMark') {
            while (end < doc.length && doc.sliceString(end, end + 1) === ' ') {
              end++;
            }
          }
          if (end > node.from) {
            ranges.push(hidden.range(node.from, end));
          }
          return;
        }
      },
    });
  }

  for (const [start, item] of hanging) {
    const mark = item.getChild('ListMark');
    if (!mark) continue;
    let text = (taskMarker(state, mark) ?? mark).to;
    if (doc.sliceString(text, text + 1) === ' ') text++;
    const active = lineHasSelection(state, start);
    const raw = active && text - 1 > start && doc.sliceString(text - 1, text) === ' ';
    // A marker still waiting for its space takes the same box, or it would
    // step aside as the space is typed.
    const bare = active && text === doc.lineAt(start).to;
    ranges.push(
      Decoration.line({
        class: 'md-list',
        attributes: { style: `--md-hang: calc(${listHang(state, item)})` },
      }).range(start),
      raw ? listPrefixRaw.range(start, text - 1) : (bare ? listPrefixRaw : listPrefix).range(start, text),
    );
  }

  // Direction on every visible line, read off the document text rather than
  // the rendered line, so revealing a line's markers by putting the cursor on
  // it cannot turn it around.
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to;) {
      const line = doc.lineAt(pos);
      const dir = directionAt(state, line);
      if (dir) ranges.push(dirDeco[dir].range(line.from));
      pos = line.to + 1;
    }
  }

  // Sort: decorations must be ordered by position (and start side).
  return Decoration.set(replaceAtLineEnds(ranges, state), true);
}

/**
 * Rendered tables, kept apart from the plugin above because CodeMirror only
 * takes *block* decorations from a state field — they change the height map,
 * which a view plugin is not allowed to do. That also means no viewport to
 * narrow the walk to.
 *
 * With no viewport to narrow it to, it covers the whole document, but only
 * the tables an edit or the selection touched are built again (see
 * eachBlock).
 */
export function buildTables(state: EditorState): DecorationSet {
  return tableWidgets(state).deco;
}

function tableWidgets(state: EditorState, prev?: Prev): BlockWidgets {
  const doc = state.doc;
  const defs = linkDefs(state);
  return eachBlock(state, NO_TABLE, prev, (top, ranges) => walk(top, (node) => {
    if (node.name !== 'Table') return;

    // Rendered while the cursor is elsewhere, source as soon as the
    // selection touches it — the same reveal rule the inline markers
    // follow, over a range instead of a line.
    if (rangeHasSelection(state, node.from, node.to)) return;
    const rows: Segment[][][] = [];
    const numberAt = state.readOnly ? footnotes(state).numberAt : undefined;
    let header: Segment[][] = [];
    let align: TableSpec['align'] = [];
    for (let row = node.node.firstChild; row; row = row.nextSibling) {
      if (row.name === 'TableDelimiter') {
        // The `|---|:--:|` row, which is a delimiter spanning the line
        // rather than one per pipe.
        if (row.to - row.from > 1) align = columnAlignment(doc.sliceString(row.from, row.to));
        continue;
      }
      // Only real rows: inside a blockquote the parser hangs a QuoteMark on
      // the table for every line, and those are not rows.
      if (row.name !== 'TableHeader' && row.name !== 'TableRow') continue;
      const cells = rowCells(row, doc, defs, numberAt);
      if (row.name === 'TableHeader') header = cells;
      else rows.push(cells);
    }
    // GFM sizes every row by the header: a short row is padded, a long one
    // is cut. Without that a ragged row would grow a column of its own and
    // push the table out of shape.
    const width = header.length;
    const sized = rows.map((row) => Array.from({ length: width }, (_, i) => row[i] ?? []));

    ranges.push(
      Decoration.replace({
        widget: new TableWidget({
          header,
          rows: sized,
          align,
          dir: blockDirection(state, node.from, node.to),
          source: doc.sliceString(node.from, node.to),
          notes: JSON.stringify([header, sized].flat(3).flatMap((seg) => (seg.fn ? [seg.fn.n] : []))),
        }),
        block: true,
      }).range(node.from, node.to),
    );
    return false;
  }));
}

// The widgets a field made of one top-level block, positions relative to it.
type Made = ReadonlyArray<readonly [number, number, Decoration]>;
const NONE: Made = [];

// A tree's top-level blocks, read once for all four fields and every caret
// move that leaves the tree as it is.
interface Blocks {
  name: string[];
  from: number[];
  to: number[];
}
const blocksOf = new WeakMap<ReturnType<typeof syntaxTree>, Blocks>();

function topBlocks(tree: ReturnType<typeof syntaxTree>): Blocks {
  let blocks = blocksOf.get(tree);
  if (!blocks) {
    blocks = { name: [], from: [], to: [] };
    const cursor = tree.cursor();
    for (let more = cursor.firstChild(); more; more = cursor.nextSibling()) {
      blocks.name.push(cursor.name);
      blocks.from.push(cursor.from);
      blocks.to.push(cursor.to);
    }
    blocksOf.set(tree, blocks);
  }
  return blocks;
}

/** A block field's widgets, and what it made of each block, to reuse next time. */
export interface BlockWidgets {
  deco: DecorationSet;
  // `made[i]` is what the field made of `blocks`' i-th block, if it may be
  // reused: not for a block it skips, one the selection touches, or in read mode.
  blocks: Blocks;
  made: Array<Made | undefined>;
}

// The last build, and the changes made to the document since.
interface Prev {
  kept: BlockWidgets;
  changes: ChangeDesc;
}

// Top-level blocks that cannot hold the widget a field draws, so it never reads
// them. Anything a block can nest (quotes, lists) is read.
const LEAF = 'FencedCode|CodeBlock|HTMLBlock|HorizontalRule|LinkReference|CommentBlock|ProcessingInstructionBlock';
const PROSE = 'Paragraph|ATXHeading\\d|SetextHeading\\d';
const NO_TABLE = new RegExp(`^(?:${LEAF}|${PROSE}|MathBlock)$`);
const NO_FENCE = new RegExp(`^(?:${LEAF.replace('FencedCode|', '')}|${PROSE}|MathBlock|Table)$`);
const NO_MATH = new RegExp(`^(?:${LEAF}|Table)$`);
const NOT_SVG = /^(?!HTMLBlock$|Paragraph$)/;

/** For tests: count the blocks built, or read every block despite the skip lists. */
export const blockFieldProbe = { builds: 0, everyBlock: false };

/**
 * Run `build` over each top-level block, or reuse what it built last time.
 *
 * A block's widgets depend on its own text and on whether the selection
 * touches it. So a block no change touched, that is still the same kind of
 * block over the same (moved) range, and that the selection is clear of, is
 * not built again: its widgets are moved to where it is now. Everything else
 * is built: the blocks being edited, and every block in read mode, where a
 * table's footnote numbers depend on the rest of the document.
 *
 * A block the parser has not finished is reused safely too: once the parser
 * goes on, the lines it takes in move its end, so it is built again.
 */
function eachBlock(
  state: EditorState,
  skip: RegExp,
  prev: Prev | undefined,
  build: (block: SyntaxNodeLike, ranges: Range<Decoration>[]) => void,
): BlockWidgets {
  const tree = syntaxTree(state);
  const blocks = topBlocks(tree);
  const ranges: Range<Decoration>[] = [];
  const made: Array<Made | undefined> = new Array(blocks.name.length);
  const reuse = !state.readOnly && prev !== undefined;
  const old = prev?.kept;
  // The changed ranges, to walk alongside the old blocks: [fromA, toA, toB].
  const changed: number[] = [];
  prev?.changes.iterChangedRanges((fromA, toA, _fromB, toB) => { changed.push(fromA, toA, toB); });
  let j = 0; // the next old block
  let c = 0; // the next changed range
  let shift = 0; // how far the changes before old block j moved it
  const skipped = new Map<string, boolean>();
  // A cursor on block `at`, for the blocks that are built: stepped forward to
  // one a few blocks on, as when select-all is collapsed and every block is
  // built again, and moved by a search down the tree to one further away.
  let cursor: ReturnType<SyntaxNodeLike['cursor']> | undefined;
  let at = -1;
  for (let i = 0; i < blocks.name.length; i++) {
    const name = blocks.name[i];
    let skips = skipped.get(name);
    if (skips === undefined) skipped.set(name, skips = !blockFieldProbe.everyBlock && skip.test(name));
    if (skips) continue;
    const from = blocks.from[i];
    const to = blocks.to[i];
    // Up to three spaces of indent come before an indented block, and the SVG
    // reveal reaches back over them.
    const edited = rangeHasSelection(state, Math.max(0, from - 3), to);
    let mine: Made | undefined;
    if (reuse && !edited && old) {
      // The old blocks in order, until one that now starts at or past `from`.
      for (; j < old.blocks.name.length; j++) {
        const oldFrom = old.blocks.from[j];
        const oldTo = old.blocks.to[j];
        // From up to three characters before it, as for the selection: an
        // indented SVG's image starts at the line, and an edit in the indent
        // moves the block without touching it.
        while (c < changed.length && changed[c + 1] < oldFrom - 3) {
          shift = changed[c + 2] - changed[c + 1];
          c += 3;
        }
        const touched = c < changed.length && changed[c] <= oldTo;
        if (touched || old.made[j] === undefined) continue;
        const at = oldFrom + shift;
        if (at < from) continue;
        if (at === from && oldTo + shift === to && old.blocks.name[j] === name) mine = old.made[j];
        break;
      }
    }
    if (!mine) {
      blockFieldProbe.builds++;
      const out: Range<Decoration>[] = [];
      if (cursor && i > at && i - at <= 16) {
        while (at < i && cursor.nextSibling()) at++;
      }
      if (!cursor || at !== i || cursor.from !== from) {
        cursor = tree.topNode.childAfter(from)?.cursor();
        at = i;
      }
      if (cursor) build(cursor.node, out);
      mine = out.length ? out.map((r) => [r.from - from, r.to - from, r.value] as const) : NONE;
    }
    if (!state.readOnly && !edited) made[i] = mine;
    for (const [a, b, deco] of mine) ranges.push(deco.range(from + a, from + b));
  }
  return { deco: Decoration.set(ranges, true), blocks, made };
}

// Visit `top` and the nodes under it, in document order. `enter` returning
// false skips a node's children, as with Tree.iterate.
function walk(top: SyntaxNodeLike, enter: (node: { name: string; from: number; to: number; node: SyntaxNodeLike }) => false | void): void {
  const cursor = top.cursor();
  let depth = 0;
  for (;;) {
    if (enter(cursor) !== false && cursor.firstChild()) {
      depth++;
      continue;
    }
    for (;;) {
      if (depth === 0) return;
      if (cursor.nextSibling()) break;
      cursor.parent();
      depth--;
    }
  }
}

// Has the tree, read mode or a held reveal changed? The tree because the parser only reaches
// the first few thousand characters up front and finishes in the background,
// on a transaction that carries neither a document change nor a selection —
// without this a table or bold text further down stays raw until something else
// touches the editor. The others because they change what the selection reveals.
function drawnOtherwise(start: EditorState, state: EditorState): boolean {
  return syntaxTree(state) !== syntaxTree(start) || state.readOnly !== start.readOnly
    || revealSelection(state) !== revealSelection(start);
}

// A state field holding one kind of block widget, rebuilt by `build`.
//
// Rebuilt on every edit and caret move, but block by block: a block the change
// and the selection left alone keeps what the last build made of it (see
// eachBlock). Rebuilding every widget over the whole document was half the
// work of a keystroke in a long one on a phone.
function blockField(build: (state: EditorState, prev?: Prev) => BlockWidgets): StateField<BlockWidgets> {
  return StateField.define<BlockWidgets>({
    create: (state) => build(state),
    update: (value, tr) => (
      tr.docChanged || tr.selection || drawnOtherwise(tr.startState, tr.state)
        // A new configuration can parse a block differently without moving it,
        // and a link definition turns brackets in a table elsewhere into a
        // link: keep nothing across either.
        ? build(tr.state, tr.reconfigured || !sameLinkDefs(linkDefs(tr.startState), linkDefs(tr.state)) ? undefined : { kept: value, changes: tr.changes })
        : value
    ),
    provide: (field) => EditorView.decorations.from(field, (value) => value.deco),
  });
}

export const tableField = blockField(tableWidgets);

/**
 * Read mode's footnotes, as in Obsidian's reading view: the definitions leave
 * their place in the text, and every note referred to is listed, numbered, at
 * the end of the document. While editing, nothing: the definitions are where
 * they were written.
 */
export function buildFootnoteList(state: EditorState): DecorationSet {
  if (!state.readOnly) return Decoration.none;
  const { allDefs, notes, numberAt } = footnotes(state);
  const defs = linkDefs(state);
  const doc = state.doc;
  const ranges: Range<Decoration>[] = [];
  for (const def of allDefs) {
    // With the blank lines above it, which would otherwise stack up into a gap
    // where the notes were.
    let first = doc.lineAt(def.from);
    while (first.number > 1 && !doc.line(first.number - 1).text.trim()) first = doc.line(first.number - 1);
    ranges.push(Decoration.replace({ block: true }).range(first.from, doc.lineAt(def.to).to));
  }
  if (notes.length) {
    const listed = notes.map((note) => ({ n: note.n, ref: note.ref, segments: cellSegments(note.body, doc, defs, undefined, numberAt) }));
    ranges.push(Decoration.widget({ widget: new FootnoteListWidget(listed), block: true, side: 1 }).range(doc.length));
  }
  return Decoration.set(ranges, true);
}

export const footnoteListField = StateField.define<DecorationSet>({
  create: buildFootnoteList,
  update: (value, tr) => (
    tr.docChanged || tr.selection || drawnOtherwise(tr.startState, tr.state) ? buildFootnoteList(tr.state) : value
  ),
  provide: (field) => EditorView.decorations.from(field),
});

// The TeX a `$$` block is typeset from, or null while it shows its source:
// while it is being edited, while it is unclosed (rendering a block whose `$$`
// is still being typed would hide what is being typed), and while it is empty.
function renderedTex(state: EditorState, block: SyntaxNodeLike): string | null {
  if (rangeHasSelection(state, block.from, block.to)) return null;
  return mathTex(block, state.doc);
}

// The TeX of a closed math node, or null if it is unclosed or empty.
function mathTex(block: SyntaxNodeLike, doc: Text): string | null {
  if (block.getChildren('MathMark').length < 2) return null;
  // `$$` mid-paragraph is one MathText over all its lines, with the `>` of a
  // quote on each inside it; a block has one per line, the marks outside.
  const tex = block.getChildren('MathText').map((part) => {
    let text = '';
    let at = part.from;
    for (const mark of part.getChildren('QuoteMark')) {
      text += doc.sliceString(at, mark.from);
      at = mark.to;
    }
    return text + doc.sliceString(at, part.to);
  }).join('\n');
  return tex.trim() ? tex : null;
}

// The blocks whose text holds inline math.
const TEXT_BLOCK = /^(?:Paragraph|ATXHeading\d|SetextHeading\d)$/;

/**
 * Rendered `$$` blocks — block widgets (and `$$` or `$` inside a paragraph,
 * inline ones), so a state field, like tables above and
 * built block by block the same way. The widget compares by its TeX, so a
 * rebuild re-typesets only a block whose TeX changed.
 */
export function buildMath(state: EditorState): DecorationSet {
  return mathWidgets(state).deco;
}

function mathWidgets(state: EditorState, prev?: Prev): BlockWidgets {
  return eachBlock(state, NO_MATH, prev, (top, ranges) => {
    const blockTex = new Map<number, number>();
    walk(top, (node) => {
      // A table's own widget typesets the math in its cells.
      if (node.name === 'Table') return false;
      const block = node.name === 'MathBlock';
      if (!block && node.name !== 'DisplayMath' && node.name !== 'InlineMath') return;
      const tex = renderedTex(state, node.node);
      // MAX_TEX bounds one formula; this bounds a paragraph of them. A line is
      // drawn whole, and a rendered `$$` over several lines joins them into
      // one, so no smaller unit holds. Past it, the rest stays source.
      if (tex !== null && !block) {
        let para = node.node.parent;
        while (para && !TEXT_BLOCK.test(para.name)) para = para.parent;
        const key = para?.from ?? node.from;
        const spent = (blockTex.get(key) ?? 0) + mathCost(tex);
        blockTex.set(key, spent);
        if (spent > MAX_TEX) return false;
      }
      if (tex !== null) {
        // Mid-paragraph, `$$` is still a block-level element in the line, so
        // it sits below the text before it, as in Obsidian. `$` is in the text.
        const widget = new MathWidget(tex, node.name !== 'InlineMath');
        ranges.push(Decoration.replace({ widget, block }).range(node.from, node.to));
      }
      return false;
    });
  });
}

export const mathField = blockField(mathWidgets);

// The source a ```mermaid block is drawn from, or null while it shows its
// source: while it is being edited, while it is unclosed, and while it is empty.
function renderedMermaid(state: EditorState, block: SyntaxNodeLike): string | null {
  const info = block.getChild('CodeInfo');
  if (!info || state.doc.sliceString(info.from, info.to).toLowerCase() !== 'mermaid') return null;
  if (block.getChildren('CodeMark').length < 2) return null;
  if (rangeHasSelection(state, block.from, block.to)) return null;
  const source = block.getChildren('CodeText').map((part) => state.doc.sliceString(part.from, part.to)).join('');
  return source.trim() ? source : null;
}

/** Drawn ```mermaid blocks — block widgets, so a state field, like tables. */
export function buildMermaid(state: EditorState): DecorationSet {
  return mermaidWidgets(state).deco;
}

function mermaidWidgets(state: EditorState, prev?: Prev): BlockWidgets {
  return eachBlock(state, NO_FENCE, prev, (top, ranges) => walk(top, (node) => {
    if (node.name !== 'FencedCode') return;
    const source = renderedMermaid(state, node.node);
    if (source !== null) {
      ranges.push(Decoration.replace({ widget: new MermaidWidget(source), block: true }).range(node.from, node.to));
    }
    return false;
  }));
}

export const mermaidField = blockField(mermaidWidgets);

/**
 * Raw `<svg>` blocks, drawn sanitized (see widgets/svg.ts) — a state field and
 * built block by block, like tables. A ```` ```svg ```` fence stays code.
 *
 * An HTML block, or a paragraph (a one-line `<svg>…</svg>`, or one whose
 * opening tag runs over several lines), at the top level whose source is a
 * single `<svg>` element. Anything else stays source, as it was.
 *
 * ponytail: CommonMark ends an HTML block at a blank line, so an SVG with one
 * inside stays source, as does one in a quote or a list, whose source carries
 * the `> ` or the indent.
 */
export function buildSvg(state: EditorState): DecorationSet {
  return svgWidgets(state).deco;
}

function svgWidgets(state: EditorState, prev?: Prev): BlockWidgets {
  return eachBlock(state, NOT_SVG, prev, (node, ranges) => {
    // Checked here, not left to NOT_SVG: an indented code block can hold an `<svg>` too.
    if (node.name !== 'HTMLBlock' && node.name !== 'Paragraph') return;
    // From the line's start: an indented `<svg>` would leave its indent
    // behind as a blank line above the image. Revealed from there too, as
    // that is where a tap on the image puts the caret.
    const from = state.doc.lineAt(node.from).from;
    if (rangeHasSelection(state, from, node.to)) return;
    const source = state.doc.sliceString(node.from, node.to).trim();
    if (!/^<svg[\s>]/i.test(source) || !/<\/svg>$/i.test(source)) return;
    const svg = sanitizedSvg(source);
    if (svg === null) return;
    ranges.push(Decoration.replace({ widget: new SvgWidget(svg), block: true }).range(from, node.to));
  });
}

export const svgField = blockField(svgWidgets);

/**
 * The live-preview decoration plugin. Rebuilds on document, viewport and
 * selection changes (the last so syntax reveals/hides as the cursor moves).
 */
export const livePreviewPlugin = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    // Just the hidden markers, for `atomicRanges`.
    hidden: DecorationSet;

    touch: Touched | null = null;

    // The pointer behind the next mousedown: a tap synthesizes one too.
    private pointer = '';
    private readonly view: EditorView;

    constructor(view: EditorView) {
      this.view = view;
      this.decorations = buildDecorations(view);
      this.hidden = onlyHidden(this.decorations);
      // On the window, so after CodeMirror's own, on the document.
      window.addEventListener('mouseup', this.release);
      window.addEventListener('mousemove', this.moved);
      window.addEventListener('dragend', this.release);
      window.addEventListener('blur', this.release);
    }

    destroy(): void {
      window.removeEventListener('mouseup', this.release);
      window.removeEventListener('mousemove', this.moved);
      window.removeEventListener('dragend', this.release);
      window.removeEventListener('blur', this.release);
    }

    update(update: ViewUpdate): void {
      const before = this.decorations;
      if (
        update.docChanged ||
        update.viewportChanged ||
        update.selectionSet ||
        drawnOtherwise(update.startState, update.state)
      ) {
        this.decorations = buildDecorations(update.view);
        this.hidden = onlyHidden(this.decorations);
      }
      if (update.selectionSet && !update.docChanged) this.afterTouch(update.view, before);
    }

    pointerDown(event: PointerEvent): void {
      this.pointer = event.pointerType;
    }

    // While the button is down, what was hidden stays hidden (see reveal.ts).
    // Not for a finger: a tap puts the caret in one go, and holding its reveal
    // back made WebKit put the caret back before the markup.
    mouseDown(event: MouseEvent): void {
      if (this.pointer !== 'mouse' || event.button !== 0 || this.view.state.readOnly) return;
      this.view.dispatch({ effects: holdReveal.of(true) });
    }

    // The button may have been let go where no mouseup reached us.
    private readonly moved = (event: MouseEvent): void => {
      if (event.buttons === 0) this.release(event);
    };

    private readonly release = (event: Event): void => {
      const { view } = this;
      if (!isHeld(view.state)) return;
      const spec: TransactionSpec = { effects: holdReveal.of(false) };
      const sel = view.state.selection;
      if (event.type === 'mouseup' && event instanceof MouseEvent && sel.ranges.length === 1) {
        const { from, to, empty } = sel.main;
        const run = hiddenEnd(view.state, this.decorations, from);
        // A selection of nothing but hidden markup was a click: CodeMirror can
        // read one place beside the markup as before it and then as after it,
        // and what was typed next would delete the markup unseen.
        if (empty ? run > from : run >= to) {
          // A click to the right of a formatted word can land before its
          // hidden closing markup, as a tap can.
          const caret = view.coordsAtPos(from, -1);
          const past = caret && event.clientX > caret.right && event.clientY >= caret.top && event.clientY <= caret.bottom;
          const anchor = past ? pastHidden(view.state, this.decorations, from) : from;
          if (!empty || anchor !== from) Object.assign(spec, { selection: { anchor }, userEvent: 'select.pointer' });
        }
      }
      view.dispatch(spec);
    };

    // A tap puts the browser's own caret, and beside hidden text that is
    // always on the hidden markup's left: a tap just right of a bold word put
    // the caret before its closing `**`, and what was typed next was bold too.
    // If the tap was right of where the browser drew that caret, put it past
    // the markup, where a replaced range used to let the tap land.
    afterTouch(view: EditorView, before: DecorationSet): void {
      const touch = this.touch;
      this.touch = null;
      if (!touch || Date.now() - touch.at > 1000) return;
      const sel = view.state.selection;
      if (sel.ranges.length > 1 || !sel.main.empty) return;
      const pos = sel.main.head;
      const end = pastHidden(view.state, before, pos);
      if (end <= pos) return;
      // Only the caret this touch put down, on either side of the hidden run or
      // in it, which are drawn at one place: a tap on a footnote reference moves it
      // elsewhere, on purpose.
      if (touch.pos < pos || touch.pos > end) return;
      if (touch.x <= touch.caret) return;
      // Not from within this update. A peer's edit in between would move the
      // positions, so then leave the caret be.
      const doc = view.state.doc;
      setTimeout(() => {
        if (view.state.doc !== doc || view.state.selection.main.head !== pos || !view.state.selection.main.empty) return;
        view.dispatch({ selection: { anchor: end }, userEvent: 'select.pointer' });
      });
    }
  },
  {
    eventObservers: {
      pointerdown(event: PointerEvent) {
        this.pointerDown(event);
      },
      // Before CodeMirror's handler, which selects at once.
      mousedown(event: MouseEvent) {
        this.mouseDown(event);
      },
      touchstart(event: TouchEvent, view: EditorView) {
        const t = event.touches[0];
        // Nothing drawn differently in view, nothing to correct: no layout read.
        this.touch = t && event.touches.length === 1 && this.decorations.size
          ? caretAt(view, t.clientX, t.clientY)
          : null;
      },
    },
    decorations: (v) => v.decorations,
    // Hidden text is still text to the caret: without this, a press of an
    // arrow key on a line drawn with its markers hidden (read mode keeps them
    // hidden under the caret) would step into one, where nothing can be drawn.
    provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)?.hidden ?? Decoration.none),
  },
);

// Where the hidden markup that `pos` stands before or in ends, as drawn by
// `drawn`: `pos` itself if there is none.
function hiddenEnd(state: EditorState, drawn: DecorationSet, pos: number): number {
  let end = pos;
  const lineEnd = state.doc.lineAt(pos).to;
  // Not `between`, which does not go in order.
  for (const at = drawn.iter(pos); at.value && at.from <= Math.min(end, lineEnd); at.next()) {
    if (at.value === hidden || at.value === replaced) end = Math.max(end, at.to);
  }
  return end;
}

// Where a caret put down at `pos` by a press to its right belongs: past the
// hidden markup there, if it is a word's closing markup.
function pastHidden(state: EditorState, drawn: DecorationSet, pos: number): number {
  const end = hiddenEnd(state, drawn, pos);
  const line = state.doc.lineAt(pos);
  if (end === pos || directionAt(state, line) === 'rtl') return pos;
  // Only just after a word: past a space the caret is in the gap before a
  // formatted word, or at the end of a row that wrapped before it. Not so if
  // nothing is drawn after the markup.
  if (end < line.to && (pos === line.from || /\s/.test(state.doc.sliceString(pos - 1, pos)))) return pos;
  return end;
}

// Hidden markup is a class, except at a line's ends. CodeMirror's ArrowUp and
// ArrowDown ask for the coordinates of a line's first and last position to tell
// its text from padding, and there are none beside `display: none` text: the
// line would be stepped over. A line of nothing but hidden markup (a bare `#`, a
// lone `>`, a `****` rule) would also collapse, since CSS gives it no line box.
// So a run of hidden markup that touches either end of its line is replaced,
// which CodeMirror draws with a place for the caret, as before. Markers inside
// a line, most of them, stay plain text that the stylesheet hides.
//
// The same holds for a selection's ends in read mode, which keeps the markup
// hidden under the selection: the selection is drawn from those coordinates
// too, and was drawn nowhere, or over the whole page. And while a mouse button
// is down, which holds back the markup's reveal (see reveal.ts).
//
// A hidden range that runs over a line break (a link title may) is cut at it
// first: a replaced range must not hold one.
function replaceAtLineEnds(ranges: Range<Decoration>[], state: EditorState): Range<Decoration>[] {
  const doc = state.doc;
  const ends = state.readOnly || isHeld(state) ? state.selection.ranges.flatMap((r) => [r.from, r.to]) : [];
  const out: Range<Decoration>[] = [];
  // Hidden pieces, each within one line, by the line's start.
  const byLine = new Map<number, Range<Decoration>[]>();
  const add = (from: number, to: number, start: number): void => {
    let list = byLine.get(start);
    if (!list) byLine.set(start, (list = []));
    list.push(hidden.range(from, to));
  };
  for (const r of ranges) {
    if (r.value !== hidden) {
      out.push(r);
      continue;
    }
    for (let pos = r.from; pos < r.to;) {
      const line = doc.lineAt(pos);
      const end = Math.min(r.to, line.to);
      if (end > pos) add(pos, end, line.from);
      pos = line.to + 1;
    }
  }
  for (const [start, list] of byLine) {
    const line = doc.lineAt(start);
    list.sort((a, b) => a.from - b.from);
    // Runs of touching pieces; a run at either end is replaced.
    for (let i = 0; i < list.length;) {
      let j = i + 1;
      let to = list[i]!.to;
      while (j < list.length && list[j]!.from <= to) to = Math.max(to, list[j++]!.to);
      const from = list[i]!.from;
      const edge = from === line.from || to === line.to || ends.some((pos) => pos >= from && pos <= to);
      for (let k = i; k < j; k++) out.push(edge ? replaced.range(list[k]!.from, list[k]!.to) : list[k]!);
      i = j;
    }
  }
  return out;
}

// The last touch: where it went down, when, and the caret the browser puts
// there, its position and where it draws it, while the markup around it is
// still hidden.
interface Touched { x: number; at: number; pos: number; caret: number }

function caretAt(view: EditorView, x: number, y: number): Touched | null {
  const doc = document as Document & { caretRangeFromPoint?: (x: number, y: number) => globalThis.Range | null };
  let node: Node | undefined;
  let offset = 0;
  if (doc.caretPositionFromPoint) {
    const at = doc.caretPositionFromPoint(x, y);
    if (at) ({ offsetNode: node, offset } = at);
  } else {
    const range = doc.caretRangeFromPoint?.(x, y);
    if (range) ({ startContainer: node, startOffset: offset } = range);
  }
  if (!node || !view.contentDOM.contains(node)) return null;
  // What is beside the caret, measured: a collapsed range has no box in every
  // engine. The character or element before it, or at the start the one after.
  // The caret is in an element, not a text, beside a line's replaced markup.
  const length = node.nodeType === Node.TEXT_NODE ? (node as globalThis.Text).length : node.childNodes.length;
  const before = offset > 0;
  if (!before && !length) return null;
  const range = document.createRange();
  range.setStart(node, before ? offset - 1 : offset);
  range.setEnd(node, before ? offset : offset + 1);
  const rect = range.getBoundingClientRect();
  if (!rect.width && !rect.height) return null;
  return { x, at: Date.now(), pos: view.posAtDOM(node, offset), caret: before ? rect.right : rect.left };
}

function onlyHidden(set: DecorationSet): DecorationSet {
  return set.update({ filter: (_from, _to, deco) => deco === hidden });
}
