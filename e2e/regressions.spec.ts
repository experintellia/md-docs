import {
  test, expect, press, serveMockWebxdc, chat, editor, open, write, peer, REALTIME_UP, realtimeUp,
} from './fixtures';

// Bugs the app has had, pinned where they lived: in the wiring between
// modules, in CSS, or in how a real engine behaves. Bugs in a single module's
// logic are pinned by the unit tests beside it (src/**/*.test.ts).

const DRAFT_KEY = 'md-docs-draft'; // must match src/collab.ts

test('reopening the app publishes nothing', async ({ page, context }) => {
  // 0.1.11: the device draft was applied before the channel replay, so every
  // plain open re-sent the whole document as a fresh edit and fired the chat's
  // "updated the document" notification. It takes a messenger that hands the
  // log over after setUpdateListener returns, as real ones may; the mock
  // replays synchronously unless told otherwise.
  await serveMockWebxdc(context, `{
    const deliver = window.webxdc.setUpdateListener;
    window.webxdc.setUpdateListener = (cb, serial) =>
      new Promise((resolve) => setTimeout(() => resolve(deliver(cb, serial)), 50));
  }`);
  await open(page);
  await write(page, 'hello');
  await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), DRAFT_KEY)).not.toBeNull();
  await page.reload(); // closing flushes the edit to the chat
  await expect(editor(page)).toContainText('hello');
  const published = await chat(page);
  expect(published).toEqual(['alice info summary']);

  // Twice: the second close flushes whatever the first reopen queued.
  await page.reload();
  await page.reload();
  await expect(editor(page)).toContainText('hello');
  expect(await chat(page)).toEqual(published);
});

test('watching someone else type publishes nothing', async ({ page, context }) => {
  // 0.1.11: every peer re-published what reached it over realtime, under its
  // own name, notifying the chat as if it had made the edit.
  await serveMockWebxdc(context, REALTIME_UP);
  await open(page);
  const bob = await context.newPage();
  await open(bob, 'bob');
  // First, bob's close does flush: an edit of his own goes out under his name.
  await write(bob, 'hi');
  await bob.reload();
  expect(await chat(bob)).toEqual(['bob info summary']);

  await realtimeUp(bob);
  await write(page, 'hello bob');
  await expect(editor(bob)).toContainText('hello bob');
  // Nothing new is published, so it came over realtime: the path under test.
  expect(await chat(page)).toEqual(['bob info summary']);
  await bob.reload(); // closing flushes whatever bob queued
  // His close sent no claim of his own. (His reopen may pass alice's edit on,
  // quietly; e2e/draft-resend.spec.ts covers what that sends.) Read on bob's
  // page, where his writes land first.
  expect((await chat(bob)).filter((u) => u.includes('summary'))).toEqual(['bob info summary']);
});

test('a device that joins an existing document shows it and keeps up', async ({ page, context }) => {
  // The editor used to start empty on a second device while the synced
  // document already held the text, so the next incoming edit landed at a
  // position the editor did not have ("Invalid change range").
  await serveMockWebxdc(context, REALTIME_UP);
  await open(page);
  await write(page, 'written before bob joined');
  await page.reload(); // into the chat log

  const bob = await context.newPage();
  await open(bob, 'bob');
  await expect(editor(bob)).toContainText('written before bob joined');
  await realtimeUp(bob);
  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.insertText(', and after');
  await expect(editor(bob)).toContainText('written before bob joined, and after');
});

test('runs on a read-only webxdc object, like the one Delta Chat provides', async ({ page, context }) => {
  // The history shim once wrapped webxdc in a Proxy. Delta Chat's methods are
  // read-only and non-configurable, which a Proxy may not report differently,
  // so the app died on a real device while the configurable mock was fine.
  await serveMockWebxdc(context, 'Object.freeze(window.webxdc);');
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));

  await open(page);
  await write(page, 'still works');
  await page.reload();
  await expect(editor(page)).toContainText('still works');
  expect(errors).toEqual([]);
});

test('a draft that cannot be kept on the device says so', async ({ page, context }) => {
  // #26: with localStorage full or blocked, the crash net failed silently and
  // the status line still read "saved".
  await context.addInitScript((draftKey) => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string): void {
      // Peers' keys carry a prefix here (see serveMockWebxdc).
      if (key.endsWith(draftKey)) throw new DOMException('full', 'QuotaExceededError');
      setItem.call(this, key, value);
    };
  }, DRAFT_KEY);
  await open(page);
  await write(page, 'not backed up');
  await expect(page.locator('#status')).toHaveText('no device backup');
});

test('restoring an earlier version goes through the in-app dialog', async ({ page, isMobile }) => {
  // 0.1.8: restore asked via window.confirm, which the iOS webview suppresses
  // (it returns false), so restoring silently did nothing there.
  await open(page);
  await write(page, 'version one');
  await page.reload();
  await editor(page).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('version two');
  await page.reload();
  await expect(editor(page)).toContainText('version two');

  // On a phone, history sits behind the ⋮ menu.
  const more = page.getByRole('button', { name: 'More' });
  if (await more.isVisible()) await press(more, isMobile);
  await press(page.getByRole('button', { name: 'Document history' }), isMobile);
  await press(page.locator('.hist-row').nth(1), isMobile); // newest first
  await press(page.locator('#history-overlay [data-act="restore"]'), isMobile);
  await press(page.locator('#confirm-overlay [data-act="ok"]'), isMobile);
  await expect(editor(page)).toContainText('version one');
  await expect(editor(page)).not.toContainText('version two');
});

test('a selection inside code is visible', async ({ page }) => {
  // 0.2.0: code backgrounds were opaque, and CodeMirror paints the selection
  // in a layer behind the text, so selecting inside code showed nothing.
  await open(page);
  await write(page, '```\nsome code\n```\ntext with `inline` code\n');
  for (const code of [page.locator('.cm-line.md-code-block').first(), page.locator('.md-inline-code')]) {
    const alpha = await code.evaluate((el) => {
      const channels = getComputedStyle(el).backgroundColor.match(/[\d.]+/g) ?? [];
      return channels.length === 4 ? Number(channels[3]) : 1;
    });
    expect(alpha, 'code lost its background').toBeGreaterThan(0);
    expect(alpha, 'an opaque code background hides the selection').toBeLessThan(1);
  }
});

test('on a phone the status line clears the toolbar and tasks are big enough to tap', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'touch layout');
  // 0.1.6: the status line overlaid the toolbar (a CSS source-order bug), and
  // task checkboxes were too small to hit with a finger.
  await open(page);
  await write(page, '- [ ] task\n');
  const status = (await page.locator('#status').boundingBox())!;
  const toolbar = (await page.locator('#toolbar').boundingBox())!;
  expect(status.y + status.height, 'status line overlaps the toolbar').toBeLessThanOrEqual(toolbar.y);
  // Scaled against its own line: 1.35 on touch, 1.15 on a desktop.
  const scale = await page.locator('.md-task-checkbox').evaluate((box) =>
    parseFloat(getComputedStyle(box).fontSize) / parseFloat(getComputedStyle(box.parentElement!).fontSize));
  expect(scale, 'checkbox is the desktop size').toBeGreaterThan(1.3);
});

test('Escape closes a full-screen diagram opened from history, and only that', async ({ page, isMobile }) => {
  // The history screen's Rendered view draws diagrams too, and its own
  // Escape handler on document closed it along with the diagram.
  await open(page);
  await write(page, '```mermaid\nflowchart LR\n  A --> B\n```\n\nafter');
  await page.reload();
  const more = page.getByRole('button', { name: 'More' });
  if (await more.isVisible()) await press(more, isMobile);
  await press(page.getByRole('button', { name: 'Document history' }), isMobile);
  await press(page.locator('.hist-row').first(), isMobile);
  await press(page.locator('#history-overlay .md-mermaid-expand'), isMobile);
  await expect(page.locator('.md-mermaid-full')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.md-mermaid-full')).toHaveCount(0);
  await expect(page.locator('#history-overlay')).toBeVisible();
  // The next Escape is history's again.
  await page.keyboard.press('Escape');
  await expect(page.locator('#history-overlay')).toBeHidden();
});

test('Ctrl+Z in read mode changes nothing and publishes nothing', async ({ page, isMobile }) => {
  // Present since read mode shipped: the browser's own undo reached
  // y-codemirror, which undid the session's edits and sent them to peers.
  await open(page);
  await write(page, 'hello');
  await page.reload(); // publish the edit, so anything later would show
  await write(page, ' world');
  await press(page.getByTitle('Toggle read / edit mode'), isMobile);
  await page.keyboard.press('ControlOrMeta+z');
  await page.waitForTimeout(300);
  await expect(editor(page)).toContainText('hello world');
  await page.reload(); // what was published is what peers get
  await expect(editor(page)).toContainText('hello world');
});

test('a document waits for the stored updates, with a progress bar after 4 s', async ({ page, context }) => {
  // Nothing may show while the log replays, and the bar only on a slow
  // replay. This messenger takes 7 s to hand the log over.
  await serveMockWebxdc(context, `{
    const deliver = window.webxdc.setUpdateListener;
    window.webxdc.setUpdateListener = (cb, serial) =>
      new Promise((resolve) => setTimeout(() => resolve(deliver(cb, serial)), 7000));
  }`);
  await page.goto(peer('alice'));
  const loading = page.locator('#loading');
  await expect(page.locator('#editor')).toBeHidden();
  await page.waitForTimeout(2000);
  await expect(loading, 'no bar on a short wait').toBeHidden();
  await expect(loading).toBeVisible({ timeout: 4000 });
  await expect(page.locator('.cm-editor')).toBeVisible({ timeout: 5000 });
  await expect(loading).toBeHidden();
});

test('the stored updates replay before the editor is created', async ({ page, context }) => {
  // Replayed into a live editor, every stored batch was a full editor update:
  // over a minute to open a long-edited document on a phone. This messenger
  // hands the log over after setUpdateListener returns, as real ones do, and
  // notes whether an editor was there to receive any of it.
  await serveMockWebxdc(context, `{
    const deliver = window.webxdc.setUpdateListener;
    window.webxdc.setUpdateListener = (cb, serial) => new Promise((resolve) => setTimeout(() => resolve(deliver((u) => {
      if (document.querySelector('.cm-editor')) window.boundDuringReplay = true;
      cb(u);
    }, serial)), 50));
  }`);
  await open(page);
  await write(page, 'first');
  await page.reload(); // closing flushes the edit to the chat
  await write(page, ' second');
  await page.reload();
  await expect(editor(page)).toContainText('first second');
  expect(await page.evaluate(() => 'boundDuringReplay' in window)).toBe(false);
  // Still bound to the document: an edit goes on from what was replayed.
  await write(page, ' third');
  await page.reload();
  await expect(editor(page)).toContainText('first second third');
});

test('a replay that never settles shows the page after 10 s', async ({ page, context }) => {
  // The wait for the replay is capped. This messenger delivers the log but
  // never settles its promise.
  await serveMockWebxdc(context, `{
    const deliver = window.webxdc.setUpdateListener;
    window.webxdc.setUpdateListener = (cb, serial) => {
      deliver(cb, serial);
      return new Promise(() => {});
    };
  }`);
  await page.goto(peer('alice'));
  await expect(page.locator('#loading')).toBeVisible({ timeout: 6000 });
  await expect(page.locator('.cm-editor')).toBeVisible({ timeout: 10_000 });
  await write(page, 'still editable');
  await expect(editor(page)).toContainText('still editable');
});

test('on a narrow phone only the editing commands scroll, not the buttons at the end', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'touch layout');
  // The whole toolbar used to scroll, so the read toggle and ⋮ bounced along
  // with the commands on iOS, held at the edge only by position: sticky.
  await page.setViewportSize({ width: 300, height: 640 });
  await open(page);
  const cmds = page.locator('.md-tool-cmds');
  const end = page.locator('.md-tool-end');
  expect(await page.locator('#toolbar').evaluate((el) => el.scrollWidth <= el.clientWidth), 'toolbar scrolls').toBe(true);
  expect(await cmds.evaluate((el) => el.scrollWidth > el.clientWidth), 'commands overflow at 300px').toBe(true);
  const before = (await end.boundingBox())!;
  await cmds.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
  expect((await end.boundingBox())!.x).toBe(before.x);
  // The last command can be scrolled to, out from under the end group.
  const last = (await page.getByRole('button', { name: 'Indent list item' }).boundingBox())!;
  expect(last.x + last.width).toBeLessThanOrEqual(before.x + 1);
});

test('the toolbar fades the side its commands scroll on to', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'touch layout');
  const cmds = page.locator('.md-tool-cmds');
  const mask = (): Promise<string> => cmds.evaluate((el) => getComputedStyle(el).maskImage);
  await open(page);
  // Everything fits at the phone's width: nothing to hint at.
  await expect(cmds).not.toHaveClass(/more-/);
  expect(await mask()).toBe('none');
  await page.setViewportSize({ width: 300, height: 640 });
  await expect(cmds).toHaveClass(/\bmore-after\b/);
  await expect(cmds).not.toHaveClass(/more-before/);
  expect(await mask()).toContain('linear-gradient');
  await cmds.evaluate((el) => { el.scrollLeft = 40; });
  await expect(cmds).toHaveClass(/more-before.*more-after|more-after.*more-before/);
  // At the end the last button is not faded, only the side scrolled past.
  await cmds.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
  await expect(cmds).toHaveClass(/\bmore-before\b/);
  await expect(cmds).not.toHaveClass(/more-after/);
});
