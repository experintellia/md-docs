import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

// A file of its own: KaTeX loads once per process, and this is about the table
// that is built before it has.
GlobalRegistrator.register();
Object.defineProperty(document, 'compatMode', { value: 'CSS1Compat' });
const { TableWidget } = await import('./table.ts');
after(() => GlobalRegistrator.unregister());

test('a math cell shows its TeX until KaTeX loads, then typesets and re-measures', async () => {
  let measured = 0;
  let anchor: number | undefined;
  const view = {
    requestMeasure: () => { measured++; },
    posAtDOM: () => 7,
    dispatch: (tr: { selection: { anchor: number } }) => { anchor = tr.selection.anchor; },
  } as unknown as import('@codemirror/view').EditorView;
  const widget = new TableWidget({
    header: [[{ text: '$x^2$', math: { tex: 'x^2', display: false } }]],
    rows: [[[{ text: '$$y$$', math: { tex: 'y', display: true } }]]],
    align: [null],
    dir: null,
    source: '| $x^2$ |\n|---|\n| $$y$$ |',
  });
  const dom = document.body.appendChild(widget.toDOM(view));
  const [inline, display] = [dom.querySelector('th .md-math-inline')!, dom.querySelector('td .md-math')!];
  assert.equal(inline.textContent, 'x^2', 'the TeX, while KaTeX loads');
  assert.equal(display.textContent, 'y');
  for (let tick = 0; tick < 100 && !display.querySelector('.katex'); tick++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.ok(inline.querySelector('.katex') && display.querySelector('.katex-display'), 'typeset once loaded');
  assert.ok(measured > 0, 'and the table, now another size, is measured again');

  // A tap on a formula opens the table's source, as a tap elsewhere in it does.
  inline.querySelector('.katex')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  assert.equal(anchor, 7);
  dom.remove();
});

test('a link in a cell opens in window.open only, not in the app page too', () => {
  // A real <a href>: the click's default would also follow the link in this
  // page and take the app's page away.
  const widget = new TableWidget({
    header: [[{ text: 'site', cls: 'md-link', href: 'https://example.org' }]],
    rows: [],
    align: [null],
    dir: null,
    source: '| [site](https://example.org) |\n|---|',
  });
  const dom = document.body.appendChild(widget.toDOM({} as import('@codemirror/view').EditorView));
  const opened: unknown[][] = [];
  const open = window.open;
  window.open = ((...args: unknown[]) => { opened.push(args); return null; }) as typeof window.open;
  try {
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    dom.querySelector('a')!.dispatchEvent(click);
    assert.equal(click.defaultPrevented, true, 'the page itself does not follow the link');
    assert.deepEqual(opened, [['https://example.org', '_blank']], 'window.open does');
  } finally {
    window.open = open;
    dom.remove();
  }
});

test('a table cell is prose only past twenty characters, and math does not count', () => {
  const cell = (text: string, math?: { tex: string; display: boolean }) => [{ text, ...(math && { math }) }];
  const widget = new TableWidget({
    header: [cell('a'.repeat(20)), cell('a'.repeat(21))],
    rows: [[cell('$' + 'x'.repeat(30) + '$', { tex: 'x'.repeat(30), display: false }), cell('ab')]],
    align: [null, null],
    dir: null,
    source: '',
  });
  const dom = widget.toDOM({ requestMeasure() {}, dispatch() {} } as unknown as import('@codemirror/view').EditorView);
  const [h20, h21] = [...dom.querySelectorAll('th')];
  const [math, short] = [...dom.querySelectorAll('td')];
  assert.equal(h20!.className, '', 'twenty characters');
  assert.equal(h21!.className, 'md-table-prose', 'twenty-one');
  assert.equal(math!.className, '', 'a long formula alone');
  assert.equal(short!.className, '');
});

test('a character set a full em wide counts as two', () => {
  // Ten of them are as wide as twenty letters: counted singly, a Japanese
  // table that fitted the screen was held to one row and no longer did.
  const widget = new TableWidget({
    header: [[{ text: '会議の日程について確' }], [{ text: '会議の日程について確認' }]],
    rows: [],
    align: [null, null],
    dir: null,
    source: '',
  });
  const dom = widget.toDOM({} as unknown as import('@codemirror/view').EditorView);
  assert.deepEqual([...dom.querySelectorAll('th')].map((th) => th.className), ['', 'md-table-prose']);
});

test('a press on a wide table\'s scrollbar scrolls it, not open its source', () => {
  let opened = 0;
  const widget = new TableWidget({ header: [[{ text: 'a' }]], rows: [], align: [null], dir: null, source: '' });
  const wrap = widget.toDOM({ posAtDOM: () => 0, dispatch() { opened++; } } as unknown as import('@codemirror/view').EditorView);
  // happy-dom lays nothing out: give the wrapper an overflow and a press below
  // its content box, where the scrollbar is.
  Object.defineProperties(wrap, { scrollWidth: { value: 500 }, clientWidth: { value: 100 }, clientHeight: { value: 20 } });
  const press = (offsetY: number): void => {
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'offsetY', { value: offsetY });
    wrap.dispatchEvent(event);
  };
  press(25);
  assert.equal(opened, 0, 'the caret stays');
  press(5);
  assert.equal(opened, 1, 'a press on the table itself opens it');
});

test('a changed table keeps its wrapper, where a reader\'s sideways scroll is', () => {
  // A peer typing in a wide table rebuilt it, and sent whoever was reading it
  // back to its first column at every letter.
  const view = { requestMeasure() {}, posAtDOM: () => 0, dispatch() {} } as unknown as import('@codemirror/view').EditorView;
  const table = (text: string, dir: 'rtl' | null): InstanceType<typeof TableWidget> =>
    new TableWidget({ header: [[{ text }]], rows: [], align: [null], dir, source: text });
  const wrap = table('a', 'rtl').toDOM(view);
  assert.equal(table('b', null).updateDOM(wrap, view), true);
  assert.deepEqual([...wrap.querySelectorAll('th')].map((th) => th.textContent), ['b'], 'the new cells, and only those');
  assert.equal(wrap.hasAttribute('dir'), false, 'and the new direction');
});
