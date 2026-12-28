import type { Page } from '@playwright/test';
import { test, expect, editor, open, press, write } from './fixtures';

// Typing, clicking and tapping in and beside formatted text, where the preview
// hides markup and the browser puts the caret or composes a word itself.

const lines = (page: Page): Promise<string[]> =>
  page.locator('#editor .cm-line').evaluateAll((els) => els.map((el) => el.textContent ?? ''));

/** The box of `word` as drawn (not in hidden markup), in viewport pixels. */
async function boxOf(page: Page, word: string): Promise<{ left: number; right: number; y: number }> {
  return page.evaluate((word) => {
    const walk = document.createTreeWalker(document.querySelector('#editor .cm-content')!, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode() as Text | null; node; node = walk.nextNode() as Text | null) {
      const i = node.data.indexOf(word);
      if (i < 0 || node.parentElement!.closest('.md-hidden')) continue;
      const range = document.createRange();
      range.setStart(node, i);
      range.setEnd(node, i + word.length);
      const r = range.getBoundingClientRect();
      // Inline code is drawn as a box a little wider than its text.
      const code = node.parentElement!.closest('.md-inline-code')?.getBoundingClientRect();
      return { left: r.left, right: code?.right ?? r.right, y: (r.top + r.bottom) / 2 };
    }
    throw new Error(`${word} is not drawn`);
  }, word);
}

test.beforeEach(async ({ page }) => {
  await open(page);
  await editor(page).click();
});

// What the document says once every line is raw: the caret's line is, so read
// each line with the caret on it.
async function source(page: Page): Promise<string> {
  await page.keyboard.press('ControlOrMeta+a');
  return (await lines(page)).join('\n');
}

for (const [kind, text, caret, want] of [
  ['bold', 'This is **very important news** today', 'This is **very impor', 'This is **very impor\nso thentant news** today'],
  ['a highlight', 'This is ==very important news== today', 'This is ==very impor', 'This is ==very impor\nso thentant news== today'],
  ['a colored highlight', 'This is ==🔴very important news== today', 'This is ==🔴very impor', 'This is ==🔴very impor\nso thentant news== today'],
  ['inline code', 'This is `very important news` today', 'This is `very impor', 'This is `very impor\nso thentant news` today'],
  ['a link', 'This is [very important news](http://e.com) today', 'This is [very impor', 'This is [very impor\nso thentant news](http://e.com) today'],
  ['an HTML comment', 'This is <!-- very important news --> today', 'This is <!-- very impor', 'This is <!-- very impor\nso thentant news --> today'],
] as const) {
  test(`a word composed after Enter inside ${kind} goes in once`, async ({ page, browserName, isMobile }) => {
    // Playwright can only compose, as a phone keyboard does, over Chromium's protocol.
    test.skip(browserName !== 'chromium', 'composition needs CDP');
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    await page.keyboard.insertText(text);
    await page.keyboard.press('Home');
    for (let i = 0; i < [...caret].length; i++) await page.keyboard.press('ArrowRight');
    // A phone sends no Enter key that Playwright could press (see app.spec.ts).
    if (isMobile) await page.keyboard.insertText('\n');
    else await page.keyboard.press('Enter');
    const cdp = await page.context().newCDPSession(page);
    for (const word of ['so', ' then']) {
      for (let n = 1; n <= word.length; n++) {
        await cdp.send('Input.imeSetComposition', { text: word.slice(0, n), selectionStart: n, selectionEnd: n });
      }
      await cdp.send('Input.insertText', { text: word });
    }
    expect(errors).toEqual([]);
    expect(await source(page)).toBe(want);
  });
}

test('a click that slips a pixel beside a link does not select or delete anything', async ({ page, isMobile }) => {
  // The press showed the link's whole source, which moved the text under the
  // mouse: the slightest move then selected from the old place to the new one.
  test.skip(isMobile, 'a mouse');
  const line = 'See [the plan](https://example.org/a/long/path) before Monday please';
  await page.keyboard.insertText(`top\n${line}\nend`);
  const box = await boxOf(page, 'Monday');
  const x = (box.left + box.right) / 2;
  await page.mouse.move(x, box.y);
  await page.mouse.down();
  await page.waitForTimeout(100);
  await page.mouse.move(x + 1, box.y);
  await page.mouse.up();
  await expect(page.locator('.cm-line').nth(1)).toHaveText(line); // shown once released
  await page.keyboard.insertText('Z');
  await expect(page.locator('.cm-line').nth(1)).toHaveText(/^See \[the plan\]\(https:\/\/example\.org\/a\/long\/path\) before M\w*Z\w*y please$/);
});

test('a drag beside a link selects what it was drawn over, and shows the source on release', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a mouse');
  await page.keyboard.insertText('top\nSee [the plan](https://example.org/a/long/path) before Monday please\nend');
  const box = await boxOf(page, 'Monday');
  await page.mouse.move(box.left + 1, box.y);
  await page.mouse.down();
  await page.mouse.move(box.right - 1, box.y, { steps: 5 });
  // Still drawn as it was, and the selection with it.
  await expect(page.locator('.cm-line').nth(1).locator('.md-hidden').first()).toBeAttached();
  await expect(page.locator('.cm-selectionBackground')).toHaveCount(1);
  await page.mouse.up();
  await expect(page.locator('.cm-line').nth(1).locator('.md-hidden')).toHaveCount(0);
  await page.keyboard.insertText('Z');
  await expect(page.locator('.cm-line').nth(1)).toHaveText('See [the plan](https://example.org/a/long/path) before Z please');
});

test('a mouse button let go outside the window does not leave the source hidden', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a mouse');
  await page.keyboard.insertText('top\nsee **bold** word\nend');
  const box = await boxOf(page, 'word');
  await page.mouse.move(box.left + 5, box.y);
  await page.mouse.down();
  await page.evaluate(() => window.addEventListener('mouseup', (e) => e.stopImmediatePropagation(), { capture: true, once: true }));
  await page.mouse.up();
  await page.mouse.move(box.left + 8, box.y + 1);
  await expect(page.locator('.cm-line').nth(1)).toHaveText('see **bold** word');
  await expect(page.locator('.cm-line').nth(1).locator('.md-hidden')).toHaveCount(0);
});

for (const [line, word, want] of [
  ['abc **bold**', 'bold', 'abc **bold** Z'],
  ['abc[^1]', '1', 'abc[^1] Z'],
  ['abc [link](http://e.com)', 'link', 'abc [link](http://e.com) Z'],
  ['abc ==mark==', 'mark', 'abc ==mark== Z'],
  ['abc `code`', 'code', 'abc `code` Z'],
  ['abc ***both***', 'both', 'abc ***both*** Z'],
  ['abc plain', 'plain', 'abc plain Z'],
] as const) {
  for (const gap of [3, 60]) {
    test(`text typed after a press ${gap} px right of the line's end goes after its markup: ${line}`, async ({ page, isMobile }) => {
      await page.keyboard.insertText(`top\n${line}\nend`);
      const box = await boxOf(page, word);
      if (isMobile) await page.touchscreen.tap(box.right + gap, box.y);
      else await page.mouse.click(box.right + gap, box.y);
      await page.waitForTimeout(400);
      await page.keyboard.insertText(' Z');
      await expect(page.locator('.cm-line').nth(1)).toHaveText(want);
    });
  }
}

test('square brackets with no link behind them are shown as typed', async ({ page, isMobile }) => {
  await write(page, 'matrix[i][j] = 3\nCall [Anna] about [1]\nsee [docs] and [more][docs]\n\n| a |\n|---|\n| x[i] |\n\n[Docs]: https://e.com/docs\n\nend');
  const line = (n: number) => page.locator('#editor .cm-line').nth(n);
  const shown = (n: number) => line(n).evaluate((el) => (el as HTMLElement).innerText);
  await expect.poll(() => shown(0)).toBe('matrix[i][j] = 3');
  await expect(line(0).locator('.md-link')).toHaveCount(0);
  expect(await shown(1)).toBe('Call [Anna] about [1]');
  expect(await shown(2)).toBe('see docs and more');
  await expect(line(2).locator('.md-link')).toHaveCount(2);
  await expect(page.locator('td')).toHaveText('x[i]');
  await press(page.getByRole('button', { name: 'Toggle read / edit mode' }), isMobile);
  await expect.poll(() => shown(0)).toBe('matrix[i][j] = 3');
});
