import type { Locator } from '@playwright/test';
import { test, expect, peer, press } from './fixtures';

// What the unit tests (happy-dom) cannot see: a real engine's layout, focus and
// event order. The mobile projects tap instead of click, which is where iOS
// differs — the toolbar and checkboxes act on synthesized mousedown.
//
// Text goes in with insertText, the way a phone's IME commits it. Synthetic
// Enter keys are not what a phone sends, and CodeMirror's mobile input paths
// (rightly) drop some of them.

test.beforeEach(async ({ page }) => {
  // A named peer: the mock pins its dev-tools panel over the mobile toolbar for
  // the default `device0`.
  await page.goto(peer('alice'));
  await page.locator('.cm-content').click();
});

test('renders markdown live as you type', async ({ page }) => {
  await page.keyboard.insertText('# Title\nsome **bold** text');
  // Off the cursor line the markers are hidden, so the heading reads clean.
  await expect(page.locator('.cm-line.md-h1')).toHaveText('Title');
  await expect(page.locator('.md-strong')).toContainText('bold');
  await expect(page.locator('#toolbar')).toBeInViewport();
});

test('==🟢done== is a green highlight, its == and emoji hidden off the line', async ({ page }) => {
  await page.keyboard.insertText('==🟢done==\n\nafter');
  // The cursor is on the last line, so the first reads as its rendered text alone.
  await expect(page.locator('.cm-line').first()).toHaveText('done');
  await expect(page.locator('.md-highlight-green')).toHaveText('done');
});

test('#editor scrolls the document, not a scroller inside CodeMirror', async ({ page }) => {
  // On iPhone a double tap inside CodeMirror's own scroller selected from the
  // top of the document to the tap; a bare contenteditable scrolled by
  // #editor selected the word. iOS can't be driven here, so hold the layout.
  await page.keyboard.insertText(Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n'));
  await page.keyboard.press('ControlOrMeta+Home');
  const scroller = await page.locator('.cm-scroller').evaluate((el) => ({
    overflow: getComputedStyle(el).overflowY,
    fits: el.scrollHeight <= el.clientHeight,
  }));
  expect(scroller).toEqual({ overflow: 'visible', fits: true });
  await page.locator('#editor').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  // CodeMirror draws the lines that scroll into view of an outer scroller too.
  await expect(page.locator('.cm-line', { hasText: /^line 300$/ })).toBeInViewport();
});

test('PageDown and PageUp page by the editor area and keep the caret where it was on screen', async ({ page, isMobile }) => {
  test.skip(isMobile, 'no hardware keyboard');
  // With #editor doing the scrolling, CodeMirror's own page commands fell back
  // to the window's height: the caret jumped to the bottom edge and the view
  // moved by a few lines only.
  await page.keyboard.insertText(Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n'));
  await page.keyboard.press('ControlOrMeta+Home');
  const editor = page.locator('#editor');
  await page.locator('.cm-line', { hasText: /^line 3$/ }).click();
  const caretY = () => page.evaluate(() => getSelection()!.getRangeAt(0).getBoundingClientRect().top);
  const before = await caretY();
  const start = await editor.evaluate((el) => el.scrollTop);
  const height = await editor.evaluate((el) => el.clientHeight);
  await page.keyboard.press('PageDown');
  await expect.poll(() => editor.evaluate((el) => el.scrollTop)).toBeGreaterThan(height * 0.8);
  expect(Math.abs((await caretY()) - before)).toBeLessThan(30);
  await page.keyboard.press('PageUp');
  // Back to within a line: a page is rounded to whole lines each way, and at
  // some window heights (672 px of editor) the two roundings differ by one.
  await expect.poll(() => editor.evaluate((el) => el.scrollTop)).toBeLessThan(start + 30);
  expect(Math.abs((await caretY()) - before)).toBeLessThan(30);
});

test('Ctrl+Up and Ctrl+Down move the caret\'s line', async ({ page, isMobile }) => {
  test.skip(isMobile, 'no hardware keyboard');
  // On a Mac (CI's WebKit) Ctrl+arrows stay the system's, and ⌥ moves lines.
  const mod = (await page.evaluate(() => /Mac/.test(navigator.platform))) ? 'Alt' : 'Control';
  await page.keyboard.insertText('one\ntwo\nthree');
  // The caret is on "three": up past "two", then back down.
  const lines = () => page.locator('.cm-line').allInnerTexts();
  await page.keyboard.press(`${mod}+ArrowUp`);
  await expect.poll(lines).toEqual(['one', 'three', 'two']);
  await page.keyboard.press(`${mod}+ArrowUp`);
  await expect.poll(lines).toEqual(['three', 'one', 'two']);
  await page.keyboard.press(`${mod}+ArrowDown`);
  await expect.poll(lines).toEqual(['one', 'three', 'two']);
  // The caret travels with the line, so typing goes on where it was.
  await page.keyboard.insertText('!');
  await expect.poll(lines).toEqual(['one', 'three!', 'two']);
});

test('typing at the end of a long note keeps the caret in view', async ({ page }) => {
  // CodeMirror scrolls through the first ancestor that overflows: with
  // #editor doing the scrolling, that must not be a .cm-editor that can't.
  await page.keyboard.insertText(Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join('\n'));
  await expect(page.locator('.cm-line', { hasText: /^line 300$/ })).toBeInViewport();
});

test('toolbar formats the selection and keeps the editor focused', async ({ page, isMobile }) => {
  await page.keyboard.insertText('word');
  await page.keyboard.press('ControlOrMeta+a');
  await press(page.getByRole('button', { name: 'Bold' }), isMobile);
  await expect(page.locator('.md-strong')).toContainText('word');
  // Losing focus here would drop the on-screen keyboard after every tap.
  await expect(page.locator('.cm-editor')).toHaveClass(/cm-focused/);
});

test('the shortcut a button announces is the one that works', async ({ page, isMobile }) => {
  test.skip(isMobile, 'no hardware keyboard');
  // aria-keyshortcuts says Control on Windows and Linux, Meta on a Mac: what
  // the help and the tooltip show has to be what CodeMirror binds there.
  for (const [name, cls] of [['Bold', 'md-strong'], ['Italic', 'md-emphasis'], ['Strikethrough', 'md-strike']]) {
    const keys = await page.getByRole('button', { name, exact: true }).getAttribute('aria-keyshortcuts');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('word');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press(keys!);
    await expect(page.locator(`.${cls}`), `${name}: ${keys}`).toContainText('word');
  }
});

test('bold follows the text that is already bold', async ({ page, isMobile }) => {
  await page.keyboard.insertText('- **one**\n- two');
  await page.keyboard.press('ControlOrMeta+a');
  const bold = page.getByRole('button', { name: 'Bold' });
  await press(bold, isMobile);
  // One run per list item, each after its bullet (the selection shows the
  // markers); `one` keeps the ones it had.
  await expect(page.locator('.md-strong')).toHaveText(['**one**', '**two**']);
  await press(bold, isMobile); // all bold now, so this takes it off
  await expect(page.locator('.md-strong')).toHaveCount(0);
  await expect(page.locator('.cm-content')).toContainText('one');
});

test('a checkbox toggles its task', async ({ page, isMobile }) => {
  await page.keyboard.insertText('- [ ] task\n');
  const box = page.locator('.md-task-checkbox');
  await press(box, isMobile);
  await expect(box).toBeChecked();
});

// Where a list line's text sits: the left edge of each row it wraps onto
// (from the first word on), and the right edge of the marker box before it.
const textRows = (line: Locator, first: string) => line.evaluate((el, first) => {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let last: Text | undefined;
  for (let n = walker.nextNode() as Text | null; n; n = walker.nextNode() as Text | null) {
    const at = n.data.indexOf(first);
    if (at >= 0 && !last) range.setStart(n, at);
    if (last || at >= 0) last = n;
  }
  range.setEnd(last!, last!.length);
  const rows = new Map<number, number>();
  for (const r of range.getClientRects()) {
    if (r.width === 0) continue;
    const top = Math.round(r.top);
    rows.set(top, Math.min(rows.get(top) ?? Infinity, r.left));
  }
  const prefix = el.querySelector('.md-list-prefix')!.getBoundingClientRect();
  return { lefts: [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, left]) => left), marker: prefix.right };
}, first);

test('a wrapped list item continues under its text', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const long = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau';
  await page.keyboard.insertText(`- top ${long}\n  - nested ${long}\n1. ordered ${long}\n- [ ] task ${long}\n\nafter`);
  const lines = page.locator('.cm-line.md-list');
  await expect(lines).toHaveCount(4);
  const starts: number[] = [];
  for (const [i, first] of ['top', 'nested', 'ordered', 'task'].entries()) {
    const { lefts, marker } = await textRows(lines.nth(i), first);
    expect(lefts.length).toBeGreaterThanOrEqual(2);
    starts.push(lefts[0]!);
    for (const left of lefts) {
      expect(Math.abs(left - lefts[0]!)).toBeLessThan(1);
      expect(left).toBeGreaterThanOrEqual(marker - 1);
    }
  }
  expect(starts[1]!).toBeGreaterThan(starts[0]! + 1);
});

test("a bullet's text stays put when the caret enters its line", async ({ page }) => {
  await page.keyboard.insertText('- bullet text that is here\n\nafter');
  const line = page.locator('.cm-line.md-list');
  await expect(line.locator('.md-bullet')).toHaveCount(1);
  const before = (await textRows(line, 'bullet')).lefts[0]!;
  await line.getByText('text that', { exact: false }).click();
  await expect(line.locator('.md-bullet')).toHaveCount(0);
  const after = (await textRows(line, 'bullet')).lefts[0]!;
  expect(Math.abs(after - before)).toBeLessThan(1);
});

test('the toolbar and checkboxes work from the keyboard', async ({ page, isMobile }) => {
  test.skip(isMobile, 'no hardware keyboard to Tab with');
  await page.keyboard.insertText('word');
  await page.keyboard.press('ControlOrMeta+a');
  // Enter on a focused button fires only click, never the mousedown a pointer sends.
  await page.getByRole('button', { name: 'Bold' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.md-strong')).toContainText('word');

  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText('\n- [ ] task\n');
  const box = page.getByRole('checkbox', { name: 'Done' });
  await box.focus();
  await page.keyboard.press('Space');
  await expect(box).toBeChecked();
  // Focus stays on the box, so Space again unticks it.
  await expect(box).toBeFocused();
  await page.keyboard.press('Space');
  await expect(box).not.toBeChecked();
  // A mouse press ticks on mousedown, and CodeMirror re-inserts the box, so
  // no click follows. The keyboard must still work on it afterwards.
  await box.click();
  await expect(box).toBeChecked();
  await box.focus();
  await page.keyboard.press('Space');
  await expect(box).not.toBeChecked();
  // Tab leaves the box; it doesn't indent the line at the editor's caret.
  const before = await page.locator('.cm-content').innerText();
  await page.keyboard.press('Tab');
  await expect(box).not.toBeFocused();
  expect(await page.locator('.cm-content').innerText()).toBe(before);
});

test('a raw <script> block is highlighted like a ```js fence', async ({ page }) => {
  // lang-html highlights <script> through src/lang-javascript-lite.ts, which
  // stands in for lang-javascript (see AGENTS.md). If an upgraded lang-html
  // needs more from it, this is where it breaks: only once a script is typed.
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.keyboard.insertText('```js\nconst a = 1;\n```\n\n<script>\nconst b = 2;\n</script>\n');
  const keyword = (line: string): Locator =>
    page.locator('.cm-line', { hasText: line }).getByText('const', { exact: true });
  const fenced = await keyword('const a = 1;').evaluate((el) => getComputedStyle(el).color);
  await expect(keyword('const b = 2;')).toHaveCSS('color', fenced);
  expect(errors).toEqual([]);
});

test('a raw <svg> block draws sanitized, a ```svg fence stays code', async ({ page, isMobile }) => {
  // The issue's example (#49), with things a peer must not get to run, and
  // indented as it is there: a tap must still open the source.
  await page.keyboard.insertText(`  <svg width="200" height="100" onload="alert(1)">
  <script>alert(2)</script>
  <rect x="20" y="20" width="120" height="60" rx="10" fill="steelblue" />
</svg>

\`\`\`svg
<rect fill="red" />
\`\`\`

after`);
  const img = page.locator('img.md-svg');
  await expect(img).toHaveJSProperty('naturalWidth', 200);
  const svg = decodeURIComponent((await img.getAttribute('src'))!.split(',')[1]);
  expect(svg).toContain('fill="steelblue"');
  expect(svg).not.toMatch(/script|alert/);
  // The fence is highlighted as XML: its tag name is coloured, not plain text.
  const tag = page.locator('.cm-line', { hasText: 'fill="red"' }).getByText('rect', { exact: true });
  await expect(tag).not.toHaveCSS('color', await page.locator('.cm-line', { hasText: 'after' }).evaluate((el) => getComputedStyle(el).color));
  // A tap opens the source, as on a table.
  await press(img, isMobile);
  await expect(img).toHaveCount(0);
  await expect(page.locator('.cm-content')).toContainText('alert(2)');
  // Focused, so a phone's keyboard comes up to edit it.
  await expect(page.locator('.cm-editor')).toHaveClass(/cm-focused/);
});

test('a pinch zooms an SVG and lets go of it, without opening its source', async ({ page, browserName, isMobile }) => {
  test.skip(!isMobile || browserName !== 'chromium', 'two-finger touch is sent over CDP');
  await page.keyboard.insertText('<svg width="100" height="100"><rect width="90" height="90"/></svg>\n\nafter');
  const img = page.locator('img.md-svg');
  const box = (await img.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', spread: number): Promise<unknown> => cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: type === 'touchEnd' ? [] : [{ x: x - spread, y }, { x: x + spread, y }],
  });
  await touch('touchStart', 10);
  await touch('touchMove', 30);
  // Three times as far apart: three times the size, about the same place.
  expect(await img.evaluate((el) => el.style.transform)).toContain('scale(3)');
  await touch('touchEnd', 0);
  await expect(img).toHaveJSProperty('style.transform', '');
  await expect(img).toHaveCount(1);
});

test('an SVG saved from the image runs, opens and loads nothing', async ({ page, context }) => {
  // What a peer could put in an `<svg>` to act once the image is saved (a
  // long-press on a phone) and opened, each of which got through an earlier
  // version of the sanitizer.
  const evil = 'http://evil.test';
  const xhtml = 'http://www.w3.org/1999/xhtml';
  const cases = [
    '<svg onload="alert(1)"><script>alert(1)</script><rect width="9" height="9"/></svg>',
    '<svg><x:script xmlns:x="http://www.w3.org/2000/svg">alert(1)</x:script><rect width="9" height="9"/></svg>',
    '<svg xmlns:x="http://www.w3.org/1999/xlink"><a x:href="javascript:alert(1)"><rect width="500" height="500"/></a></svg>',
    `<svg><h:iframe xmlns:h="${xhtml}" src="javascript:alert(1)"/><h:img xmlns:h="${xhtml}" src="${evil}/i"/><rect width="9" height="9"/></svg>`,
    '<svg><a><set attributeName="href" to="javascript:alert(1)"/><rect width="500" height="500"/></a></svg>',
    '<svg><a><animate attributeName="href" values="javascript:alert(1)" dur="1s" fill="freeze"/><rect width="500" height="500"/></a></svg>',
    `<svg><rect width="9" height="9"/><foreignObject width="500" height="500"><iframe xmlns="${xhtml}" src="javascript:alert(1)"/></foreignObject></svg>`,
    `<svg><style>@import url(${evil}/a); rect { fill: url(${evil}/b) }</style><rect width="9" height="9"/></svg>`,
    `<svg><rect width="9" height="9" fill="url(${evil}/c#a)" mask="url(${evil}/d)" style="filter:url(${evil}/e)"/></svg>`,
    `<svg><rect width="9" height="9" fill="u\\72l(${evil}/f#a)" filter="u\\rl(${evil}/g#f)"/></svg>`,
    `<svg><image href="${evil}/h" width="9" height="9"/><use href="${evil}/u.svg#a"/><rect width="9" height="9"/></svg>`,
  ];
  await page.keyboard.insertText(`${cases.join('\n\n')}\n\nafter`);
  // A caret on a block shows it as source. Chromium now and then leaves it at
  // the document's start after an insert this long (about 1 run in 30), so the
  // first case stayed source and only 10 images drew: put it at the end.
  await page.keyboard.press('ControlOrMeta+End');
  const images = page.locator('img.md-svg');
  await expect(images).toHaveCount(cases.length);
  const saved = await images.evaluateAll((els) => els.map((el) => decodeURIComponent((el as HTMLImageElement).src.split(',')[1])));

  // Opened the way someone opens the saved file: a top-level .svg document.
  const file = await context.newPage();
  const fired: string[] = [];
  file.on('dialog', (d) => { fired.push(`dialog ${d.message()}`); void d.dismiss(); });
  file.on('request', (r) => { if (r.url().startsWith(evil)) fired.push(`request ${r.url()}`); });
  await file.route('http://saved.test/**', (route) => route.fulfill({
    contentType: 'image/svg+xml',
    body: saved[Number(new URL(route.request().url()).pathname.slice(1))],
  }));
  for (const [i, svg] of saved.entries()) {
    expect(svg, cases[i]).toContain('<rect');
    await file.goto(`http://saved.test/${i}`);
    await file.mouse.click(5, 5);
    await file.waitForTimeout(100);
    expect(file.url(), svg).toBe(`http://saved.test/${i}`);
  }
  expect(fired).toEqual([]);
});

test('an edit made right before closing survives the relaunch', async ({ page }) => {
  await page.keyboard.insertText('keep me');
  await page.reload();
  await expect(page.locator('.cm-content')).toContainText('keep me');
});

test('peers see each other type', async ({ page, context }) => {
  const bob = await context.newPage();
  await bob.goto(peer('bob'));
  await expect(bob.locator('.cm-editor')).toBeVisible();
  // ponytail: the mock connects realtime 500ms after joining and drops frames
  // until then; there is nothing to wait on instead.
  await bob.waitForTimeout(600);
  await page.keyboard.insertText('hello bob');
  await expect(bob.locator('.cm-content')).toContainText('hello bob');
});

test('a $$ block typesets, with its fonts, and a tap opens its source', async ({ page, isMobile }) => {
  // The example from #27, verbatim: a bare `\\` between two lines.
  await page.keyboard.insertText(String.raw`$$
\Omega = \{ (\omega_1 , \omega_2) \, | \, \omega \in \{1,2,3\} \}
\\
\Omega = \{ (1,2), (1,3), (2,1), (2,3), (3,1), (3,2) \}
$$

after`);
  const math = page.locator('.md-math');
  await expect(math.locator('.katex-newline')).toHaveCount(1);
  await expect(math.locator('.katex-error')).toHaveCount(0);
  // The bundled fonts have their hinting and glyph names stripped (see
  // scripts/strip-katex-fonts.py), and each engine has its own font parser:
  // every face the formula used must have loaded, not been rejected.
  await expect.poll(() => page.evaluate(() => [...document.fonts]
    .filter((f) => f.family.replace(/"/g, '').startsWith('KaTeX') && f.status !== 'unloaded')
    .map((f) => `${f.family.replace(/"/g, '')} ${f.style} ${f.status}`).sort()))
    .toEqual(expect.arrayContaining(['KaTeX_Main normal loaded', 'KaTeX_Math italic loaded']));
  expect(await page.evaluate(() => [...document.fonts].filter((f) => f.status === 'error').length)).toBe(0);
  await press(math.locator('.katex'), isMobile);
  await expect(math).toHaveCount(0);
  await expect(page.locator('.cm-content')).toContainText(String.raw`\Omega = \{ (1,2)`);
});

test('a ```mermaid block is drawn, and a tap opens its source', async ({ page, isMobile }) => {
  // The example from #50.
  await page.keyboard.insertText('```mermaid\npie title NETFLIX\n  "Time spent looking for movie" : 90\n  "Time spent watching it" : 10\n```\n\nafter');
  const diagram = page.locator('.md-mermaid');
  await expect(diagram.locator('svg.pele')).toBeVisible();
  await expect(diagram).toContainText('NETFLIX');
  await expect(diagram).not.toHaveClass(/md-mermaid-error/);
  await press(diagram.locator('svg.pele'), isMobile);
  await expect(diagram).toHaveCount(0);
  await expect(page.locator('.cm-content')).toContainText('pie title NETFLIX');
  // Leaving it draws it again — from the cache, so at once.
  await page.keyboard.press('ControlOrMeta+End');
  await expect(page.locator('.md-mermaid svg.pele')).toBeVisible();
});

test('a drawn ```mermaid block opens full screen, zooms, and closes again', async ({ page, isMobile }) => {
  await page.keyboard.insertText('```mermaid\nflowchart LR\n  A --> B\n```\n\nafter');
  const expand = page.locator('.md-mermaid-expand');
  await page.locator('.md-mermaid svg.pele').hover().catch(() => {});
  await press(expand, isMobile);
  const full = page.locator('.md-mermaid-full');
  await expect(full.locator('svg.pele')).toBeVisible();
  // Not the source opened under it.
  await expect(page.locator('.md-mermaid')).toHaveCount(1);
  const stage = full.locator('.md-mermaid-stage');
  if (!isMobile) {
    await page.mouse.move(200, 200);
    await page.mouse.wheel(0, -300);
    await expect(stage).toHaveAttribute('style', /scale\((?!1\))/);
    // A drag pans, without selecting the diagram's text.
    await page.mouse.down();
    await page.mouse.move(400, 300, { steps: 10 });
    await page.mouse.up();
    expect(await page.evaluate(() => getSelection()!.toString())).toBe('');
  }
  await page.keyboard.press('Escape');
  await expect(full).toHaveCount(0);
  await expect(page.locator('.md-mermaid svg.pele')).toBeVisible();
});

test('a full-screen diagram pans with one finger and pinch-zooms with two', async ({ page, browserName, isMobile }) => {
  // Real touch points, which Playwright sends only through Chromium's CDP.
  test.skip(!isMobile || browserName !== 'chromium');
  await page.keyboard.insertText('```mermaid\nflowchart LR\n  A --> B --> C --> D --> E\n```\n\nafter');
  await page.locator('.md-mermaid-expand').tap();
  const stage = page.locator('.md-mermaid-stage');
  const cdp = await page.context().newCDPSession(page);
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', points: number[][]) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: points.map(([x, y], id) => ({ x: x!, y: y!, id })),
  });
  const gesture = async (from: number[][], to: number[][]) => {
    await touch('touchStart', from);
    for (let i = 1; i <= 10; i++) {
      await touch('touchMove', from.map(([x, y], k) => [x! + (to[k]![0]! - x!) * i / 10, y! + (to[k]![1]! - y!) * i / 10]));
    }
    for (let k = to.length; k > 0; k--) await touch('touchEnd', to.slice(0, k - 1));
  };
  const transform = async () => (await stage.evaluate((el) => el.style.transform))
    .match(/[-\d.]+/g)!.map(Number); // [x, y, scale]

  await gesture([[180, 400], [240, 400]], [[60, 400], [360, 400]]);
  const [x, , scale] = await transform();
  expect(scale).toBeCloseTo(5);
  await gesture([[300, 500]], [[150, 500]]);
  expect((await transform())[0]! - x!).toBeCloseTo(-150, 0);
  // The page under it neither zoomed nor scrolled.
  expect(await page.evaluate(() => [visualViewport!.scale, scrollX, scrollY])).toEqual([1, 0, 0]);
  // At once: Chrome may not make a tap this soon after a gesture a click.
  await page.locator('.md-mermaid-close').tap();
  await expect(stage).toHaveCount(0);
});

test('the mermaid example in the help draws', async ({ page }) => {
  // Read off the help, so the example cannot drift into one that fails.
  const example = await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('[title="Help & markdown syntax"]')!.click();
    return [...document.querySelectorAll('#help-overlay pre')]
      .map((pre) => pre.textContent!).find((text) => text.startsWith('```mermaid'))!;
  });
  await page.keyboard.press('Escape');
  await page.locator('.cm-content').click();
  await page.keyboard.insertText(`${example}\n\nafter`);
  await expect(page.locator('.md-mermaid svg.pele')).toBeVisible();
  await expect(page.locator('.md-mermaid-error')).toHaveCount(0);
});

test('a ```mermaid block that does not parse keeps its source, the error shown under it', async ({ page }) => {
  await page.keyboard.insertText('```mermaid\nflowchart LR\n  A -->\n```\n\nafter');
  const diagram = page.locator('.md-mermaid.md-mermaid-error');
  // On screen, not in a tooltip: a phone cannot hover.
  await expect(diagram.locator('div')).toBeVisible();
  await expect(diagram.locator('div')).not.toBeEmpty();
  await expect(diagram).toContainText('flowchart LR\n  A -->');
  await expect(diagram.locator('svg.pele')).toHaveCount(0);
});

test('$$ in the middle of a line typesets below the text, as in Obsidian', async ({ page, isMobile }) => {
  // The second runs over three lines of its paragraph, closed by a `$$` alone.
  await page.keyboard.insertText('hello $$ E = mc^2 $$\n\nWe get $$\na^2\n$$\n\nafter');
  const math = page.locator('.md-math');
  await expect(math.locator('.katex')).toHaveCount(2);
  await expect(math.locator('.katex-error')).toHaveCount(0);
  for (const [i, word] of ['hello', 'We get'].entries()) {
    const line = page.locator('.cm-line', { hasText: word });
    const bottom = await line.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el.firstChild!);
      return range.getBoundingClientRect().bottom;
    });
    expect((await math.nth(i).boundingBox())!.y).toBeGreaterThanOrEqual(bottom - 1);
  }
  await press(math.nth(1).locator('.katex'), isMobile);
  await expect(math).toHaveCount(1);
  await expect(page.locator('.cm-content')).toContainText('a^2');
});

test('$ … $ typesets in the line, and money stays text', async ({ page, isMobile }) => {
  await page.keyboard.insertText(String.raw`the area is $\pi r^2$, roughly` + '\n\nfrom $5 to $10\n\nafter');
  const math = page.locator('.md-math-inline');
  await expect(math.locator('.katex')).toHaveCount(1);
  await expect(math.locator('.katex-error')).toHaveCount(0);
  const line = page.locator('.cm-line', { hasText: 'the area is' });
  await expect(line).toContainText('roughly');
  // On the line, not below it: the formula is within the line's own box.
  const [box, lineBox] = [await math.boundingBox(), await line.boundingBox()];
  expect(box!.y).toBeGreaterThanOrEqual(lineBox!.y - 1);
  expect(box!.y + box!.height).toBeLessThanOrEqual(lineBox!.y + lineBox!.height + 1);
  await expect(page.locator('.cm-content')).toContainText('from $5 to $10');
  await press(math.locator('.katex'), isMobile);
  await expect(math).toHaveCount(0);
  await expect(page.locator('.cm-content')).toContainText(String.raw`$\pi r^2$`);
});

test('math in a table cell typesets in the table', async ({ page }) => {
  await page.keyboard.insertText('| a | b |\n|---|---|\n| $x^2$ | $5 |\n\nafter');
  const table = page.locator('.md-table');
  await expect(table.locator('.md-math-inline .katex')).toHaveCount(1);
  await expect(table.locator('.katex-error')).toHaveCount(0);
  await expect(table.locator('td').nth(1)).toHaveText('$5');
});

test('a footnote reads as a superscript number, and its definition as a note', async ({ page }) => {
  // The cursor ends on `after`, away from both lines, so their markup is hidden.
  await page.keyboard.insertText('a note[^1] here\n\n[^1]: the text\n\nafter');
  const ref = page.locator('.md-footnote-ref');
  await expect(ref).toHaveText('1');
  await expect(ref).toHaveCSS('vertical-align', 'super');
  // As read: hidden markup is still text in the DOM, kept out of innerText.
  await expect(page.locator('.cm-line', { hasText: 'a note' })).toHaveText('a note1 here', { useInnerText: true });
  // The definition keeps its `[^1]:`: that is how a reader knows which note it is.
  await expect(page.locator('.cm-line.md-footnote-def')).toHaveText('[^1]: the text');
});

test('a tap on a footnote reference goes to its note while editing', async ({ page }) => {
  await page.keyboard.insertText('see[^1] here\n\nmiddle\n\n[^1]: the note\n\nend');
  await page.locator('.md-footnote-ref').click();
  // The caret lands at the start of the note's text.
  await page.keyboard.insertText('X');
  await expect(page.locator('.cm-line.md-footnote-def')).toHaveText('[^1]: Xthe note');
});

test('read mode numbers the footnotes and lists them at the end', async ({ page, isMobile }) => {
  await page.keyboard.insertText(
    'b[^b] a[^a] again[^b] inline^[in place]\n\n[^a]: note a\n[^b]: note **b**\n\nlast line',
  );
  await press(page.getByRole('button', { name: 'Toggle read / edit mode' }), isMobile);
  // Numbered by first reference, named ones too; the inline note joins in.
  await expect(page.locator('sup.md-footnote-ref')).toHaveText(['1', '2', '1', '3']);
  await expect(page.locator('.md-footnote-def')).toHaveCount(0);
  const items = page.locator('.md-footnotes li');
  await expect(items).toHaveText(['note b↩', 'note a↩', 'in place↩']);
  await expect(items.nth(0).locator('.md-strong')).toHaveText('b');
  await page.locator('sup.md-footnote-ref').nth(1).click();
  await expect(items.nth(1)).toHaveClass(/md-footnote-flash/);
  // Back to editing, the definitions are where they were written.
  await press(page.getByRole('button', { name: 'Toggle read / edit mode' }), isMobile);
  await expect(page.locator('.md-footnotes')).toHaveCount(0);
  await expect(page.locator('.md-footnote-def')).toHaveCount(2);
});

test('a table cell draws a colored highlight and a footnote reference', async ({ page }) => {
  await page.keyboard.insertText('| a |\n|---|\n| ==🔴x== y[^1] |\n\n[^1]: note\n\nend');
  const cell = page.locator('.md-table td');
  await expect(cell.locator('.md-highlight-red')).toHaveText('x');
  await expect(cell.locator('sup.md-footnote-ref')).toHaveText('1');
  await expect(cell).toHaveText('x y1');
});

test('the Highlight button wraps the selection in ==', async ({ page, isMobile }) => {
  await page.keyboard.insertText('word');
  await page.keyboard.press('ControlOrMeta+a');
  await press(page.getByRole('button', { name: 'Highlight' }), isMobile);
  await expect(page.locator('.md-highlight')).toHaveText('==word==');
});

test('after an opening ==, a menu picks the highlight color', async ({ page, isMobile }) => {
  await page.keyboard.insertText('a ==');
  const menu = page.getByRole('listbox', { name: 'Highlight color' });
  await expect(menu).toBeVisible();
  await press(menu.getByRole('option', { name: 'purple highlight' }), isMobile);
  await expect(menu).toHaveCount(0);
  await page.keyboard.insertText('idea==');
  // A closing `==` opens no menu.
  await expect(menu).toHaveCount(0);
  await page.keyboard.insertText('\n\nnext');
  await expect(page.locator('.md-highlight-purple')).toHaveText('idea', { useInnerText: true });
});

test('the arrow keys pick a highlight color from the menu', async ({ page }) => {
  await page.keyboard.insertText('a ==');
  const menu = page.getByRole('listbox', { name: 'Highlight color' });
  await expect(menu).toBeVisible();
  // Until ArrowDown steps in, nothing in the menu is chosen.
  await expect(menu.locator('[aria-selected="true"]')).toHaveCount(0);
  await page.keyboard.press('ArrowDown');
  await expect(menu.getByRole('option', { selected: true })).toHaveAccessibleName('red highlight');
  await expect(page.locator('.cm-content')).toHaveAttribute('aria-activedescendant', 'md-hl-color-0');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(menu.getByRole('option', { selected: true })).toHaveAccessibleName('yellow highlight');
  // ArrowLeft wraps from the first color to the last.
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(menu.getByRole('option', { selected: true })).toHaveAccessibleName('purple highlight');
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await page.keyboard.insertText('idea==');
  await page.keyboard.press('Enter');
  // On Android CodeMirror runs Enter a moment later, so wait for its new line.
  await expect(page.locator('.cm-line')).toHaveCount(2);
  await page.keyboard.insertText('next');
  await expect(page.locator('.md-highlight-purple')).toHaveText('idea', { useInnerText: true });
});

test('the color menu leaves Enter and the arrows alone until ArrowDown, and Escape closes it', async ({ page }) => {
  await page.keyboard.insertText('a ==');
  const menu = page.getByRole('listbox', { name: 'Highlight color' });
  await expect(menu).toBeVisible();
  // ArrowUp in the text moves nothing in the menu; Escape closes it.
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowRight');
  // Back after the `==`, it offers the colors again; Enter is a new line.
  await expect(menu).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect(page.locator('.cm-line')).toHaveCount(2);
});

test('the Highlight button with no selection offers the colors', async ({ page, isMobile }) => {
  await press(page.getByRole('button', { name: 'Highlight' }), isMobile);
  const menu = page.getByRole('listbox', { name: 'Highlight color' });
  await press(menu.getByRole('option', { name: 'red highlight' }), isMobile);
  await page.keyboard.insertText('hot');
  await page.keyboard.press('End');
  await page.keyboard.insertText('\n\nnext');
  await expect(page.locator('.md-highlight-red')).toHaveText('hot');
});

test('a negative size in TeX cannot make its line endlessly tall', async ({ page }) => {
  // KaTeX caps positive sizes only: this made a line 33 million px tall.
  await page.keyboard.insertText(String.raw`a $\raisebox{-99999999em}{X}$ b` + '\n\n$$\\rule[-99999em]{1em}{1em}$$\n\nafter');
  await expect(page.locator('.md-math-inline .katex')).toHaveCount(1);
  await expect(page.locator('.md-math .katex')).toHaveCount(1);
  const tallest = await page.locator('.cm-line').evaluateAll((lines) => Math.max(...lines.map((l) => l.clientHeight)));
  expect(tallest).toBeLessThan(2000);
});

test('a $$ formula in a table cell gets the width it needs', async ({ page }) => {
  await page.keyboard.insertText(String.raw`| a | b |
|---|---|
| x | $$\int_0^1 f(x)\,dx = F(1)-F(0)$$ |
| y | ok |

after`);
  const math = page.locator('.md-table .md-math');
  await expect(math.locator('.katex')).toHaveCount(1);
  // Not squashed to the column's other content behind a scrollbar.
  expect(await math.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test('a table too wide for the screen scrolls sideways instead of being squeezed', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.keyboard.insertText(`| Name | Kind | Size | Owner | Notes |
|---|---|---|---|---|
| one | two | three | four | A longer note that has to wrap onto several rows |

| a | b |
|---|---|
| 1 | 2 |

after`);
  const [wide, small] = [page.locator('.md-table').nth(0), page.locator('.md-table').nth(1)];
  await expect(small).toBeVisible();
  const box = (cell: Locator) => cell.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height };
  });
  const wrap = (table: Locator) => table.evaluate((el) => {
    const w = el.closest('.md-table-wrap') ?? el.parentElement!;
    return { scrollWidth: w.scrollWidth, clientWidth: w.clientWidth };
  });
  const w = await wrap(wide);
  expect(w.scrollWidth).toBeGreaterThan(w.clientWidth);
  const editor = await page.locator('.cm-scroller').evaluate((el) => ({ s: el.scrollWidth, c: el.clientWidth }));
  expect(editor.s).toBeLessThanOrEqual(editor.c);

  const header = await box(wide.locator('th').nth(0));
  const word = await box(wide.locator('td').nth(0));
  const prose = await box(wide.locator('td').nth(4));
  const oneRow = await box(small.locator('td').nth(0));
  // A short cell stays on one row; the prose one is as wide and wraps (a row
  // is as tall as its tallest cell, so the one-row height is the small table's).
  expect(header.height).toBeLessThan(oneRow.height * 1.5);
  expect(prose.width).toBeGreaterThanOrEqual(word.width);
  expect(prose.height).toBeGreaterThan(oneRow.height * 1.5);

  const s = await wrap(small);
  expect(s.scrollWidth).toBeLessThanOrEqual(s.clientWidth);
  expect((await box(small)).width).toBeLessThan(w.clientWidth / 2);
});

test('tapping a formula while the editor is not focused focuses it, so typing lands', async ({ page, isMobile }) => {
  // On a phone this is how the keyboard opens: there is no caret to tap beside.
  await page.keyboard.insertText(String.raw`the area is $\pi r^2$, roughly` + '\n\nafter');
  const math = page.locator('.md-math-inline');
  await expect(math.locator('.katex')).toHaveCount(1);
  await page.locator('.cm-content').blur();
  await expect(page.locator('.cm-editor')).not.toHaveClass(/cm-focused/);
  await press(math.locator('.katex'), isMobile);
  await expect(math).toHaveCount(0);
  await expect(page.locator('.cm-editor')).toHaveClass(/cm-focused/);
  await page.keyboard.insertText('2');
  await expect(page.locator('.cm-content')).toContainText(String.raw`the area is 2$\pi r^2$`);
});

test('a wide inline formula scrolls on its own, not the whole editor', async ({ page }) => {
  // Nothing like `+` or `=` to break at, so KaTeX cannot wrap it.
  const tex = Array.from({ length: 40 }, (_, i) => `a_{${i}}`).join('');
  await page.keyboard.insertText(`wide $${tex}$ end\n\nafter`);
  await expect(page.locator('.md-math-inline .katex')).toHaveCount(1);
  const { scrollWidth, clientWidth } = await page.locator('.cm-scroller')
    .evaluate((el) => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});

for (const [kind, source, rendered] of [
  ['$$ block', '$$\na^2\n$$', '.md-math'],
  ['table', '| a | b |\n|---|---|\n| 1 | 2 |', '.md-table'],
] as const) {
  test(`ArrowUp and ArrowDown stop at a ${kind} instead of jumping over it`, async ({ page, isMobile }) => {
    test.skip(isMobile, 'no hardware keyboard');
    await page.keyboard.insertText(`top\n\n${source}\n\nbelow`);
    const block = page.locator(rendered);
    await page.keyboard.press('ControlOrMeta+Home');
    await expect(block).toHaveCount(1);
    // Down from `top`: the blank line, then the block, whose source opens.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(block).toHaveCount(0);
    // Up from `below`: the blank line, then the block again.
    await page.keyboard.press('ControlOrMeta+End');
    await expect(block).toHaveCount(1);
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await expect(block).toHaveCount(0);
  });
}

test('ArrowUp and ArrowDown visit every line, whatever markup it hides', async ({ page, isMobile }) => {
  test.skip(isMobile, 'no hardware keyboard');
  // Each kind of line starts or ends with markup hidden off the caret's line.
  const lines = [
    'abc def ghi', '**bold** start here', 'ends in **bold**', '[link](http://x) start',
    'ends in [link](http://x)', '- [ ] task item', '## Heading two', '> > nested quote',
    'ends in ==mark==', 'abc def ghi',
  ];
  await page.keyboard.insertText(lines.join('\n'));
  // The line the DOM caret is in, by its index.
  const at = () => page.evaluate(() => {
    const node = getSelection()!.focusNode!;
    const line = (node instanceof Element ? node : node.parentElement)!.closest('.cm-line');
    return [...document.querySelectorAll('.cm-content .cm-line')].indexOf(line!);
  });
  const up: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    await page.keyboard.press('ArrowUp');
    up.push(await at());
  }
  expect(up).toEqual([8, 7, 6, 5, 4, 3, 2, 1, 0]);
  const down: number[] = [];
  for (let i = 1; i < lines.length; i++) {
    await page.keyboard.press('ArrowDown');
    down.push(await at());
  }
  expect(down).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

for (const [line, word, edge, typed] of [
  ['aa **bold** cc', 'bold', 'right', 'aa **bold**Z cc'],
  ['aa **bold** cc', 'bold', 'left', 'aa Z**bold** cc'],
  ['aa *it* cc', 'it', 'right', 'aa *it*Z cc'],
  ['see [link](http://e.com) now', 'link', 'right', 'see [link](http://e.com)Z now'],
] as const) {
  test(`a tap just ${edge} of a formatted word puts the caret outside its markup: ${line}`, async ({ page, isMobile }) => {
    // A phone takes the browser's own caret, which beside hidden text always
    // lands on the hidden markup's left: typing after a bold word stayed bold.
    test.skip(!isMobile, 'touch');
    await page.keyboard.insertText(`top\n${line}\nend`);
    const box = await page.evaluate(([word, edge]) => {
      const line = document.querySelectorAll('.cm-content > .cm-line')[1]!;
      const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      for (let node = walk.nextNode() as Text | null; node; node = walk.nextNode() as Text | null) {
        const i = node.data.indexOf(word);
        if (i < 0 || node.parentElement!.closest('.md-hidden')) continue;
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + word.length);
        const r = range.getBoundingClientRect();
        return { x: edge === 'right' ? r.right + 1 : r.left - 1, y: (r.top + r.bottom) / 2 };
      }
      return null;
    }, [word, edge] as const);
    await page.touchscreen.tap(box!.x, box!.y);
    await page.waitForTimeout(400);
    await page.keyboard.insertText('Z');
    await expect(page.locator('.cm-line').nth(1)).toHaveText(typed);
  });
}

test('in read mode a selection that ends at a formatted word is drawn where it is', async ({ page, isMobile }) => {
  // Read mode keeps the markup hidden under the selection, and CodeMirror has
  // no coordinates beside hidden text to draw a selection's ends from.
  test.skip(isMobile, 'a mouse drag');
  await page.keyboard.insertText('first line\naa **bold** cc [link](http://e.com) dd\nthird ==hl== line\nend');
  await page.getByRole('button', { name: 'Toggle read / edit mode' }).click();
  const edge = (word: string, side: 'left' | 'right') => page.evaluate(([word, side]) => {
    const walk = document.createTreeWalker(document.querySelector('.cm-content')!, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode() as Text | null; node; node = walk.nextNode() as Text | null) {
      const i = node.data.indexOf(word);
      if (i < 0 || node.parentElement!.closest('.md-hidden')) continue;
      const range = document.createRange();
      range.setStart(node, i);
      range.setEnd(node, i + word.length);
      const r = range.getBoundingClientRect();
      return { x: side === 'right' ? r.right + 1 : r.left - 1, y: (r.top + r.bottom) / 2 };
    }
    throw new Error(word);
  }, [word, side] as const);
  for (const [from, to] of [
    [['aa', 'left'], ['bold', 'right']],
    [['bold', 'left'], ['dd', 'right']],
    [['first', 'left'], ['hl', 'right']],
  ] as const) {
    const a = await edge(from[0], from[1]);
    const b = await edge(to[0], to[1]);
    await page.mouse.move(a.x, a.y);
    await page.mouse.down();
    await page.mouse.move(b.x, b.y, { steps: 5 });
    await page.mouse.up();
    const rects = await page.locator('.cm-selectionBackground').evaluateAll((els) => els.map((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, height: r.height };
    }));
    expect(rects.length, `${from[0]} to ${to[0]}`).toBeGreaterThan(0);
    for (const r of rects) expect(r.height, `${from[0]} to ${to[0]}`).toBeLessThan(100);
  }
});

test('a tap in the blank end of a wrapped row stays out of the formatted word below it', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'touch');
  await page.keyboard.insertText(`top\na a a **${'boldword'.repeat(8)}** tail\nend`);
  const at = await page.evaluate(() => {
    const line = document.querySelectorAll('.cm-content > .cm-line')[1]!;
    const first = line.firstChild!;
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(first, 1);
    const row = range.getBoundingClientRect();
    return { x: line.getBoundingClientRect().right - 8, y: (row.top + row.bottom) / 2 };
  });
  await page.touchscreen.tap(at.x, at.y);
  await page.waitForTimeout(400);
  await page.keyboard.insertText('Z');
  await expect(page.locator('.cm-line').nth(1)).toContainText('a a a Z**');
});

test('ArrowDown through a $$ block keeps the column it came from', async ({ page, isMobile }) => {
  test.skip(isMobile, 'no hardware keyboard');
  await page.keyboard.insertText('0123456789\n\n$$\na^2\n$$\n\n0123456789');
  await page.keyboard.press('ControlOrMeta+Home');
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
  for (let i = 0; i < 6; i++) await page.keyboard.press('ArrowDown');
  await page.keyboard.insertText('|');
  await expect(page.locator('.cm-line').last()).toHaveText('01234|56789');
});

for (const [kind, doc, up, typed] of [
  // The far edge ends the move here, which skipped the block.
  ['in a quote', 'top\n\n> | a | b |\n> |---|---|\n> | 1 | 2 |\n\nbelow', true, '| 1 | 2 |X'],
  ['at the end', 'top\n\n| a | b |\n|---|---|\n| 1 | 2 |', false, '\nX| a | b |'],
] as const) {
  test(`the arrows stop at the near edge of a block ${kind}`, async ({ page, isMobile }) => {
    test.skip(isMobile, 'no hardware keyboard');
    await page.keyboard.insertText(doc);
    await page.keyboard.press(up ? 'ControlOrMeta+End' : 'ControlOrMeta+Home');
    for (let i = 0; i < 2; i++) await page.keyboard.press(up ? 'ArrowUp' : 'ArrowDown');
    await page.keyboard.insertText('X');
    expect(await page.evaluate(() => (document.querySelector('.cm-content') as HTMLElement).innerText))
      .toContain(typed);
  });
}

test('arrow keys move the caret the way a right-to-left line reads', async ({ page }) => {
  // The caret ends at the Arabic word's logical end, which is its left edge, so
  // ArrowRight steps back into the word and ArrowLeft forward. Without
  // perLineTextDirection the line is moved through as if LTR, and Y lands at
  // the far end: مYرحبXا.
  await page.keyboard.insertText('hello\nمرحبا');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.insertText('X');
  await expect(page.locator('.cm-line').nth(1)).toHaveText('مرحبXا');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.insertText('Y');
  await expect(page.locator('.cm-line').nth(1)).toHaveText('مرحبXاY');
});

test('right-to-left lines, quotes and tables sit on the right edge', async ({ page }) => {
  await page.keyboard.insertText('hello\n\nمرحبا\n\n> اقتباس\n\n| مصطلح | ترجمة |\n|---|---|\n| كتاب | book |\n\nend');
  // The space left and right of what an element holds. Zero-width boxes (a
  // hidden marker, a widget buffer) would otherwise pin a range to one edge.
  const gaps = (el: Locator): Promise<{ left: number; right: number }> => el.evaluate((box) => {
    const range = document.createRange();
    range.selectNodeContents(box);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0);
    const outer = box.getBoundingClientRect();
    return {
      left: Math.min(...rects.map((r) => r.left)) - outer.left,
      right: outer.right - Math.max(...rects.map((r) => r.right)),
    };
  });
  const line = (text: string): Locator => page.locator('.cm-line', { hasText: text });
  const ltr = await gaps(line('hello'));
  expect(ltr.left).toBeLessThan(ltr.right);
  for (const placed of [line('مرحبا'), line('اقتباس'), page.locator('.md-table-wrap')]) {
    const rtl = await gaps(placed);
    expect(rtl.right).toBeLessThan(rtl.left);
  }
  await expect(line('اقتباس')).toHaveCSS('border-right-width', '3px');
  await expect(line('اقتباس')).toHaveCSS('border-left-width', '0px');
  // Columns read right to left: the first header is the rightmost.
  const [first, second] = await page.locator('.md-table th').evaluateAll((ths) =>
    ths.map((th) => th.getBoundingClientRect().left));
  expect(first).toBeGreaterThan(second);
});

test('a click in the space below the text puts the cursor at the end', async ({ page, isMobile }) => {
  // Taller than the screen, so the room below it is the scroller's padding to
  // scroll past the end, not .cm-content stretched to fill the editor.
  await page.keyboard.insertText('line\n'.repeat(60) + 'last');
  await page.keyboard.press('ControlOrMeta+Home');
  const editor = page.locator('#editor');
  await page.locator('#editor').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const box = (await editor.boundingBox())!;
  const point = { x: box.x + box.width / 2, y: box.y + box.height - 20 };
  if (isMobile) await page.touchscreen.tap(point.x, point.y);
  else await page.mouse.click(point.x, point.y);
  await page.keyboard.insertText('!');
  await expect(page.locator('.cm-content')).toContainText('last!');
});

test('a drag from the text into the space below keeps its selection', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a touch drag scrolls instead of selecting');
  await page.keyboard.insertText('line\n'.repeat(60) + 'last');
  await page.locator('#editor').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const from = (await page.locator('.cm-line', { hasText: 'last' }).boundingBox())!;
  const box = (await page.locator('#editor').boundingBox())!;
  await page.mouse.move(from.x + 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 20, { steps: 5 });
  await page.mouse.up();
  // Typing replaces the selected "last"; a caret at the end would append.
  await page.keyboard.insertText('!');
  await expect(page.locator('.cm-content')).not.toContainText('last');
});

test('the help lists keyboard shortcuts on a desktop, not on a phone', async ({ page, isMobile }) => {
  if (isMobile) await page.locator('.md-tool-more').tap();
  await page.getByRole('button', { name: 'Help & markdown syntax' }).click();
  const section = page.locator('#help-overlay .help-keys');
  await expect(page.getByRole('heading', { name: 'Keyboard shortcuts' })).toHaveCount(isMobile ? 0 : 1);
  if (isMobile) await expect(section).toBeHidden();
  else {
    await expect(section).toContainText('Bold');
    // An up/down pair is one keycap, so the key column stays narrow.
    const mac = await page.evaluate(() => /Mac/.test(navigator.platform));
    await expect(section.locator('tr', { hasText: 'Move line up or down' }).locator('kbd'))
      .toHaveText(mac ? ['⌥↑/↓'] : ['Ctrl+↑/↓', 'Alt+↑/↓']);
  }
});
