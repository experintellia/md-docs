import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import * as Y from 'yjs';
import type { EditorView } from '@codemirror/view';

GlobalRegistrator.register();
const { setupMergeRepair } = await import('./merge-repair.ts');
const { createEditor } = await import('./editor.ts');
const { insertNewlineContinueMarkup, toggleChecklist } = await import('./commands.ts');
const { Awareness } = await import('y-protocols/awareness');

// Two people editing through the real editor binding, since how it turns an
// edit into Yjs items is what the repair reads. `id` sets which of two
// concurrent insertions comes first.
interface Person {
  ydoc: Y.Doc;
  view: EditorView;
  undoManager: Y.UndoManager;
  text(): string;
  enter(after: string): void;
  tick(task?: string): void;
  type(at: number, text: string, cut?: number): void;
  /** Updates this person sends as their own edits. */
  sent: Uint8Array[];
  /** Everything else, as the app would not send it. */
  silent: Uint8Array[];
}

const people: Person[] = [];
after(async () => {
  for (const p of people) {
    p.view.destroy();
    p.ydoc.destroy();
  }
  await GlobalRegistrator.unregister();
});

function join(id: number, from?: Y.Doc, start = true): Person {
  const ydoc = new Y.Doc();
  ydoc.clientID = id;
  const ytext = ydoc.getText('codemirror');
  const undoManager = new Y.UndoManager(ytext, { captureTimeout: 0 });
  const repair = setupMergeRepair(ytext, undoManager);
  if (from) Y.applyUpdateV2(ydoc, Y.encodeStateAsUpdateV2(from), ydoc.clientID);
  const sent: Uint8Array[] = [];
  const silent: Uint8Array[] = [];
  ydoc.on('updateV2', (u: Uint8Array, origin: unknown) => (origin === ydoc.clientID ? silent : sent).push(u));
  if (start) repair.start();
  const awareness = new Awareness(ydoc);
  const view = createEditor(document.body, ytext.toString(), [], { ytext, awareness, undoManager } as never);
  const lineOf = (text: string) => {
    const at = view.state.doc.toString().indexOf(text);
    assert.ok(at >= 0, `no ${text}`);
    return at;
  };
  const person: Person = {
    ydoc, view, undoManager, sent, silent,
    text: () => {
      assert.equal(view.state.doc.toString(), ytext.toString(), 'the editor shows the document');
      return ytext.toString();
    },
    enter: (text) => {
      view.dispatch({ selection: { anchor: lineOf(text) + text.length } });
      assert.ok(insertNewlineContinueMarkup(view));
    },
    tick: (task = 'Milk') => {
      view.dispatch({ selection: { anchor: lineOf(task) } });
      toggleChecklist(view);
    },
    type: (at, text, cut = 0) => view.dispatch({ changes: { from: at, to: at + cut, insert: text } }),
  };
  people.push(person);
  return person;
}

/** Deliver what each lacks, both ways, until nothing is left to deliver. */
function sync(...peers: Person[]): void {
  for (let round = 0; round < 4; round++) {
    const states = peers.map((p) => Y.encodeStateAsUpdateV2(p.ydoc));
    for (const p of peers) for (const s of states) Y.applyUpdateV2(p.ydoc, s, p.ydoc.clientID);
  }
  for (const p of peers) assert.equal(p.text(), peers[0].text(), 'everyone has the same text');
}

/** Alice and Ben on one document; both orders of their insertions are tried. */
function bothOrders(doc: string, run: (alice: Person, ben: Person) => void): void {
  for (const [a, b] of [[1, 2], [2, 1]]) {
    const base = new Y.Doc();
    base.clientID = 100;
    base.getText('codemirror').insert(0, doc);
    run(join(a, base), join(b, base));
  }
}

test('two people ticking the same task at once leave it ticked', () => {
  bothOrders('Shop\n- [ ] Milk\n- [ ] Bread', (alice, ben) => {
    alice.tick();
    ben.tick();
    sync(alice, ben);
    assert.equal(alice.text(), 'Shop\n- [x] Milk\n- [ ] Bread');
  });
  bothOrders('- [x] Milk', (alice, ben) => {
    alice.tick();
    ben.tick();
    sync(alice, ben);
    assert.equal(alice.text(), '- [ ] Milk');
  });
});

test('ticking and unticking against one tick leaves one checkbox', () => {
  bothOrders('> 1. [ ] Milk', (alice, ben) => {
    alice.tick();
    alice.tick();
    ben.tick();
    sync(alice, ben);
    assert.match(alice.text(), /^> 1\. \[[ x]\] Milk$/);
    alice.tick();
    ben.tick();
    ben.tick();
    ben.tick();
    sync(alice, ben);
    assert.match(alice.text(), /^> 1\. \[[ x]\] Milk$/);
  });
});

test('each edit delivered on its own leaves one checkbox too', () => {
  bothOrders('- [ ] Milk', (alice, ben) => {
    alice.tick();
    ben.tick();
    ben.tick();
    for (const u of [...ben.sent]) Y.applyUpdateV2(alice.ydoc, u, alice.ydoc.clientID);
    for (const u of [...alice.sent]) Y.applyUpdateV2(ben.ydoc, u, ben.ydoc.clientID);
    sync(alice, ben);
    assert.match(alice.text(), /^- \[[ x]\] Milk$/);
  });
});

test('three people ticking at once leave one checkbox', () => {
  const base = new Y.Doc();
  base.getText('codemirror').insert(0, '- [ ] Milk');
  const [a, b, c] = [1, 2, 3].map((id) => join(id, base));
  for (const p of [a, b, c]) p.tick();
  sync(b, c); // these two repair before the first is seen
  b.tick();
  sync(a, b, c);
  assert.match(a.text(), /^- \[[ x]\] Milk$/);
});

test('two people pressing Enter in a numbered list leave whole numbers', () => {
  bothOrders('1. one\n2. two\n3. three\n4. four', (alice, ben) => {
    alice.enter('one');
    ben.enter('two');
    sync(alice, ben);
    assert.equal(alice.text(), '1. one\n2. \n3. two\n3. \n4. three\n5. four');
  });
});

test('Enter while someone else edits the start of a line in the list keeps every number', () => {
  bothOrders('1. a\n2. b\n3. c', (alice, ben) => {
    alice.enter('a');
    ben.type(ben.text().indexOf('3. c'), '  '); // Tab
    ben.type(ben.text().indexOf('2. b'), '2. x\n');
    sync(alice, ben);
    assert.equal(alice.text(), '1. a\n2. \n2. x\n3. b\n  4. c');
  });
});

test('undoing an Enter that won brings back every digit', () => {
  bothOrders('9. a\n1. b', (alice, ben) => {
    alice.type(6, '0'); // `10.` in two Yjs items
    sync(alice, ben);
    alice.enter('a');
    ben.enter('a');
    sync(alice, ben);
    assert.match(alice.text(), /\n11\. b$/);
    const winner = alice.ydoc.clientID < ben.ydoc.clientID ? alice : ben;
    winner.undoManager.undo();
    assert.match(winner.text(), /\n10\. b$/);
  });
  bothOrders('9. a\n1. b', (alice, ben) => {
    alice.type(6, '0');
    sync(alice, ben);
    alice.enter('a');
    ben.enter('a');
    sync(alice, ben);
    const loser = alice.ydoc.clientID < ben.ydoc.clientID ? ben : alice;
    loser.undoManager.undo();
    assert.match(loser.text(), /\n11\. b$/); // the winner's Enter still stands
  });
});

test('one Enter against one leaves two-digit numbers whole', () => {
  bothOrders('8. a\n9. b\n10. c\n11. d', (alice, ben) => {
    alice.enter('a');
    ben.enter('b');
    sync(alice, ben);
    for (const line of alice.text().split('\n').filter((l) => /[abcd]$/.test(l))) {
      assert.match(line, /^(8|9|1\d)\. [abcd]$/);
    }
  });
});

test('people who only open the app later see it whole, and announce no edit', () => {
  bothOrders('1. one\n2. [ ] Milk\n3. three', (alice, ben) => {
    alice.tick();
    ben.tick();
    alice.enter('one');
    ben.enter('one');
    const log = new Y.Doc();
    for (const p of [alice, ben]) Y.applyUpdateV2(log, Y.encodeStateAsUpdateV2(p.ydoc));
    assert.match(log.getText('codemirror').toString(), /\[xx\]/, 'the log holds the doubled marker');
    const cleo = join(3, log);
    const dan = join(4, log);
    assert.equal(cleo.text(), '1. one\n2. \n2. \n3. [x] Milk\n4. three');
    assert.equal(cleo.sent.length, 0);
    assert.equal(cleo.silent.length, 1);
    sync(cleo, dan, alice, ben);
    assert.equal(cleo.text(), '1. one\n2. \n2. \n3. [x] Milk\n4. three');
  });
});

test('undo after a merge does not bring the double back', () => {
  bothOrders('1. one\n2. two\n3. [ ] Milk\n4. four', (alice, ben) => {
    alice.enter('one');
    ben.enter('two');
    sync(alice, ben);
    ben.undoManager.undo();
    sync(alice, ben);
    assert.match(ben.text(), /^1\. one\n2\. \n3\. two\n[34]\. \[ \] Milk\n[45]\. four$/);
    ben.undoManager.redo();
    sync(alice, ben);
    assert.match(ben.text(), /\n\d\. \[ \] Milk\n\d\. four$/);
  });
  bothOrders('- [ ] Milk', (alice, ben) => {
    alice.tick();
    ben.tick();
    sync(alice, ben);
    ben.undoManager.undo();
    sync(alice, ben);
    assert.match(ben.text(), /^- \[[ x]\] Milk$/);
  });
});

test('editing a marker by hand is left alone, key by key', () => {
  bothOrders('- [ ] Milk\n3. three', (alice, ben) => {
    ben.type(4, 'x'); // `[ x]` until the space is deleted
    sync(alice, ben);
    assert.equal(alice.text(), '- [ x] Milk\n3. three');
    ben.type(3, '', 1);
    sync(alice, ben);
    assert.equal(alice.text(), '- [x] Milk\n3. three');
    ben.type(ben.text().indexOf('3.') + 1, '3');
    sync(alice, ben);
    alice.type(alice.text().indexOf('33.') + 2, '3');
    sync(alice, ben);
    assert.equal(alice.text(), '- [x] Milk\n333. three');
  });
});

test('a number typed by hand after a repair is left alone', () => {
  bothOrders('1. one\n2. two\n3. three', (alice, ben) => {
    alice.enter('one');
    ben.enter('one');
    sync(alice, ben);
    const at = ben.text().indexOf('4. three');
    ben.type(at + 1, '0');
    sync(alice, ben);
    assert.match(ben.text(), /\n40\. three$/);
  });
});

test('nor when someone opens the app after it', () => {
  bothOrders('1. one\n2. two\n3. [ ] three', (alice, ben) => {
    alice.enter('one');
    ben.enter('one');
    alice.tick('three');
    ben.tick('three');
    const log: Uint8Array[] = [Y.encodeStateAsUpdateV2(alice.ydoc), Y.encodeStateAsUpdateV2(ben.ydoc)];
    sync(alice, ben);
    const seen = ben.sent.length;
    ben.type(ben.text().indexOf('4. [') + 1, '0');
    ben.type(ben.text().indexOf('] three'), 'x');
    log.push(...ben.sent.slice(seen));
    sync(alice, ben);
    assert.match(ben.text(), /\n40\. \[xx\] three$/);
    assert.equal(join(3, ben.ydoc).text(), ben.text(), 'from the full state');
    const replay = new Y.Doc();
    for (const u of log) Y.applyUpdateV2(replay, u);
    assert.equal(join(4, replay).text(), ben.text(), 'from a log without the repair');
  });
});

test('undo and redo of one person alone are untouched', () => {
  const base = new Y.Doc();
  base.getText('codemirror').insert(0, '- [ ] Milk');
  const ann = join(1, base);
  const states = [ann.text()];
  const edit = (at: number, text: string, cut = 0): void => {
    ann.type(at, text, cut);
    states.push(ann.text());
  };
  edit(4, 'x');
  edit(3, '', 1);
  edit(3, 'x');
  edit(0, '', 11);
  for (const want of states.slice(0, -1).reverse()) {
    ann.undoManager.undo();
    assert.equal(ann.text(), want);
  }
  for (const want of states.slice(1)) {
    ann.undoManager.redo();
    assert.equal(ann.text(), want);
  }
});

test('ticking is one undo step and one update', () => {
  const base = new Y.Doc();
  base.getText('codemirror').insert(0, '1. a\n2. [ ] Milk');
  const ann = join(1, base);
  ann.tick();
  ann.enter('a');
  assert.equal(ann.text(), '1. a\n2. \n3. [x] Milk');
  assert.equal(ann.view.state.selection.main.head, 8);
  assert.equal(ann.sent.length, 2);
  ann.undoManager.undo();
  assert.equal(ann.text(), '1. a\n2. [x] Milk');
  ann.undoManager.undo();
  assert.equal(ann.text(), '1. a\n2. [ ] Milk');
});

test('text that is no list marker is left alone', () => {
  for (const doc of ['call 5 now', 'a [ ] b', '- see [ ](x)', '3.5 km']) {
    bothOrders(doc, (alice, ben) => {
      const at = doc.search(/\d|(?<=\[) /);
      const insert = /\d/.test(doc[at]) ? '7' : 'x';
      alice.type(at, insert, 1);
      ben.type(at, insert, 1);
      sync(alice, ben);
      assert.ok(alice.text().includes(insert + insert), alice.text());
    });
  }
});
