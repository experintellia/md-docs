import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import * as Y from 'yjs';
import { Awareness } from 'y-protocols/awareness';
import type { EditorView } from '@codemirror/view';
import type { Collab } from './collab.ts';

GlobalRegistrator.register();
// A phone: peer-flags.ts does nothing without a coarse pointer.
window.matchMedia = (): MediaQueryList =>
  ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;

const { createEditor } = await import('./editor.ts');
after(() => GlobalRegistrator.unregister());

const PEER = 4242;

/** An editor on `doc` with a peer's caret at `caret`. */
function editorWithPeer(doc: string, caret: number): { view: EditorView; ytext: Y.Text; destroy: () => void } {
  const ydoc = new Y.Doc();
  const ytext = ydoc.getText('doc');
  ytext.insert(0, doc);
  const awareness = new Awareness(ydoc);
  const collab = { ydoc, ytext, awareness, undoManager: new Y.UndoManager(ytext) } as unknown as Collab;
  const view = createEditor(document.body, doc, [], collab);
  const at = Y.createRelativePositionFromTypeIndex(ytext, caret);
  awareness.states.set(PEER, { user: { name: 'Bob', color: '#f00' }, cursor: { anchor: at, head: at } });
  awareness.emit('change', [{ added: [PEER], updated: [], removed: [] }, 'test']);
  return { view, ytext, destroy: () => { view.destroy(); awareness.destroy(); } };
}

const flag = (view: EditorView): HTMLElement => {
  const el = view.dom.querySelector<HTMLElement>('.cm-ySelectionInfo');
  assert.ok(el, "the peer's name flag is drawn");
  return el;
};

test('a document that gets much shorter does not crash the peer flags', (t) => {
  // As a restore does it: everything out, the old version in. The flag's
  // element still stood at its place in the longer document.
  const doc = 'line\n'.repeat(4);
  const { view, ytext, destroy } = editorWithPeer(doc, doc.length);
  t.after(destroy);
  flag(view);
  const errors = t.mock.method(console, 'error', () => {});
  const onerror = t.mock.fn(() => true);
  window.onerror = onerror;
  t.after(() => { window.onerror = null; });
  ytext.doc!.transact(() => {
    ytext.delete(0, ytext.length);
    ytext.insert(0, 'short');
  });
  assert.equal(view.state.doc.toString(), 'short');
  assert.deepEqual(errors.mock.calls.map((c) => c.arguments.join(' ')), []);
  assert.equal(onerror.mock.callCount(), 0);
});

test('a peer flag is hidden by the line it is on after an edit, not before', (t) => {
  const { view, ytext, destroy } = editorWithPeer('a\nb\nc\nd\ne', 8); // the peer on line 5
  t.after(destroy);
  view.dispatch({ selection: { anchor: 2 } }); // us on line 2
  assert.equal(flag(view).style.visibility, '');
  ytext.delete(4, 4); // lines 3 and 4 go: the peer is on line 3, its flag over ours
  assert.equal(view.state.doc.toString(), 'a\nb\ne');
  assert.equal(flag(view).style.visibility, 'hidden');
  view.dispatch({ selection: { anchor: 0 } });
  assert.equal(flag(view).style.visibility, '');
});
