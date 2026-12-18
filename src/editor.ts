import { Compartment, EditorSelection, EditorState, Prec, type Extension } from '@codemirror/state';
import {
  EditorView,
  keymap,
  drawSelection,
  dropCursor,
  type Command,
  type KeyBinding,
} from '@codemirror/view';
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { livePreview } from './live-preview/index.ts';
import { codeLanguages } from './live-preview/code-languages.ts';
import { highlight } from './live-preview/highlight.ts';
import { footnote } from './live-preview/footnote.ts';
import { mathBlock } from './live-preview/math.ts';
import { markdownKeymap, moveLineKeymap } from './commands.ts';
import { hidePeerFlagsWhenCovered } from './peer-flags.ts';
import type { Collab } from './collab.ts';

// Read mode is local to this viewer: peers keep editing and their changes keep
// arriving (readOnly only stops input, not dispatch). The live preview reads
// the same flag to stop revealing source on the caret's line.
const readMode = new Compartment();

// CodeMirror's own commands stand down in a read-only state; ours and
// y-codemirror's undo/redo don't, so guard every binding that edits.
function editing(bindings: readonly KeyBinding[]): KeyBinding[] {
  const guard = (run?: Command): Command | undefined =>
    run && ((view) => !view.state.readOnly && run(view));
  return bindings.map((b) => ({ ...b, run: guard(b.run), shift: guard(b.shift) }));
}

// The page commands for an editor scrolled by an element around it (#editor,
// the history viewer), since .cm-scroller doesn't scroll (see css/main.css).
// CodeMirror's own fall back to the window's height then and drop the caret's
// place on screen. A page is the scrolling element's height, and the caret
// keeps its distance from the top, as CodeMirror's do in its own scroller.
function scrollParent(view: EditorView): HTMLElement | null {
  for (let el = view.scrollDOM.parentElement; el; el = el.parentElement) {
    if (el.scrollHeight > el.clientHeight && /^(auto|scroll)$/.test(getComputedStyle(el).overflowY)) return el;
  }
  return null;
}

function byPage(forward: boolean, extend: boolean): Command {
  return (view) => {
    const scroller = scrollParent(view);
    if (!scroller) return false;
    const height = Math.max(view.defaultLineHeight, scroller.clientHeight - 5);
    const { state } = view;
    const selection = EditorSelection.create(state.selection.ranges.map((range) => {
      if (!extend && !range.empty) return EditorSelection.cursor(forward ? range.to : range.from);
      const moved = view.moveVertically(range, forward, height);
      return extend ? EditorSelection.range(range.anchor, moved.head, moved.goalColumn) : moved;
    }), state.selection.mainIndex);
    if (selection.eq(state.selection)) return false;
    const top = scroller.getBoundingClientRect().top;
    const start = view.coordsAtPos(state.selection.main.head);
    const inView = start && start.top > top && start.bottom < top + scroller.clientHeight;
    view.dispatch({
      selection,
      effects: inView ? EditorView.scrollIntoView(selection.main.head, { y: 'start', yMargin: start.top - top }) : [],
      scrollIntoView: !inView,
      userEvent: 'select',
    });
    return true;
  };
}

const pageKeymap: KeyBinding[] = [
  { key: 'PageDown', run: byPage(true, false), shift: byPage(true, true) },
  { key: 'PageUp', run: byPage(false, false), shift: byPage(false, true) },
];

/**
 * Build the base set of CodeMirror extensions shared by every editor instance.
 *
 * With `collab`, undo/redo and document state are driven by Yjs (`yCollab` +
 * its undo-manager keymap); without it we fall back to the local `history()`
 * stack so the editor still works standalone (and in tests).
 */
export function baseExtensions(collab?: Collab): Extension[] {
  const undo = collab
    ? [
      yCollab(collab.ytext, collab.awareness, { undoManager: collab.undoManager }),
      keymap.of(editing(yUndoManagerKeymap)),
      hidePeerFlagsWhenCovered, // mobile: keep peer flags off the local cursor
      // y-codemirror publishes our caret while the editor has focus and never
      // withdraws it. A reader has no caret, so take it off peers' screens on
      // the way into read mode; the next focus in edit mode publishes it again.
      EditorView.updateListener.of((u) => {
        if (u.state.readOnly && !u.startState.readOnly) {
          collab.awareness.setLocalStateField('cursor', null);
        }
      }),
    ]
    : [history(), keymap.of(historyKeymap)];

  return [
    // The browser's own undo and redo (Ctrl+Z, the Edit menu, iOS shake) come
    // as beforeinput events, which y-codemirror turns into an undo without
    // checking readOnly. In read mode nothing may change, so drop them first.
    Prec.highest(EditorView.domEventHandlers({
      beforeinput: (e, view) => {
        if (!view.state.readOnly) return false;
        e.preventDefault();
        return true;
      },
    })),
    ...undo,
    drawSelection(),
    dropCursor(),
    EditorView.lineWrapping,
    EditorView.contentAttributes.of({ 'aria-label': 'Document' }),
    keymap.of([...editing(markdownKeymap), ...moveLineKeymap, ...pageKeymap, ...defaultKeymap, indentWithTab]),
    // addKeymap:false — our markdownKeymap binds Enter/Backspace instead (with
    // tight-list continuation); see commands.ts.
    markdown({ base: markdownLanguage, codeLanguages, addKeymap: false, extensions: [mathBlock, highlight, footnote] }),
    livePreview(),
    readMode.of([]),
  ];
}

/** Switch this viewer between reading and editing. */
export function setReadMode(view: EditorView, on: boolean): void {
  view.dispatch({
    effects: readMode.reconfigure(
      on ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : [],
    ),
  });
}

/** Create and mount an editor into `parent`. */
export function createEditor(
  parent: HTMLElement,
  doc = '',
  extra: Extension[] = [],
  collab?: Collab,
): EditorView {
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [...baseExtensions(collab), ...extra],
    }),
  });
  // Below the last line is .cm-scroller's padding (room to scroll past the
  // end), outside .cm-content where CodeMirror listens. Chromium snaps a click
  // there to the nearest caret position; WebKit does nothing. Put it at the end.
  // Only when the press started there too: a drag from the text into the
  // padding also ends in a click on the scroller, and must keep its selection.
  let downOnScroller = false;
  view.scrollDOM.addEventListener('pointerdown', (e) => {
    downOnScroller = e.target === view.scrollDOM;
  });
  view.scrollDOM.addEventListener('click', (e) => {
    if (!downOnScroller || e.target !== view.scrollDOM) return;
    if (e.clientY < view.contentDOM.getBoundingClientRect().bottom) return;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    view.focus();
  });
  return view;
}
