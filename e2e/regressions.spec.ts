import {
  test, expect, press, serveMockWebxdc, chat, editor, open, write, peer, UPDATES_KEY, REALTIME_UP, realtimeUp,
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

test('a replay that never settles shows the page after 10 s, in the stored read mode', async ({ page, context }) => {
  // The wait for the replay is capped, for the page and for read mode alike.
  // This messenger delivers the log but never settles its promise.
  await serveMockWebxdc(context, `{
    const deliver = window.webxdc.setUpdateListener;
    window.webxdc.setUpdateListener = (cb, serial) => {
      deliver(cb, serial);
      return new Promise(() => {});
    };
  }`);
  await context.addInitScript(([key, update]) => {
    if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify([update]));
  }, [UPDATES_KEY, {
    payload: { readMode: { addr: 'alice@local.host', on: true, n: 1, dev: 'seed' } },
    serial: 1,
    _sender: 'alice@local.host',
  }] as const);
  await page.goto(peer('alice'));
  await expect(page.locator('#loading')).toBeVisible({ timeout: 6000 });
  await expect(page.locator('.cm-editor')).toBeVisible({ timeout: 10_000 });
  await expect(editor(page)).toHaveAttribute('contenteditable', 'false');
});

test('a read-mode tap right before closing is kept, and tells the chat nothing', async ({ page, isMobile }) => {
  // #59 review: the choice is debounced, so closing inside the debounce has to
  // send it. Reloading right after the tap is that close.
  await open(page);
  await press(page.getByTitle('Toggle read / edit mode'), isMobile);
  await page.reload();
  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(editor(page)).toHaveAttribute('contenteditable', 'false');
  // One update from alice, with no info line and no summary.
  expect(await chat(page)).toEqual(['alice']);
});

test('a desktop close sends a read-mode choice still in its debounce', async ({ page, isMobile }) => {
  // #59 review: desktop closes through beforeunload, with no visibilitychange.
  // Fired on its own here, well inside the 1 s debounce.
  await open(page);
  await press(page.getByTitle('Toggle read / edit mode'), isMobile);
  const log = await page.evaluate((key) => {
    window.dispatchEvent(new Event('beforeunload'));
    return localStorage.getItem(key);
  }, UPDATES_KEY);
  expect(log).toContain('"readMode"');
});

test('a read-mode choice whose send was lost goes out on the next open, once', async ({ page, context, isMobile }) => {
  // #59 review: iOS can freeze the page before an async send lands. This
  // messenger drops read-mode sends while the tab is flagged.
  await serveMockWebxdc(context, `{
    const send = window.webxdc.sendUpdate;
    window.webxdc.sendUpdate = (u, d) => {
      if (u.payload.readMode && sessionStorage.getItem('drop-read-mode')) return;
      return send(u, d);
    };
  }`);
  await open(page);
  await page.evaluate(() => sessionStorage.setItem('drop-read-mode', '1'));
  await press(page.getByTitle('Toggle read / edit mode'), isMobile);
  await page.waitForTimeout(1500); // the debounce runs out; the send is dropped
  expect(await chat(page)).toEqual([]);

  await page.evaluate(() => sessionStorage.removeItem('drop-read-mode'));
  await page.reload();
  await expect(editor(page)).toHaveAttribute('contenteditable', 'false');
  expect(await chat(page)).toEqual(['alice']);

  await page.reload(); // the log has it now: nothing more goes out
  await expect(editor(page)).toHaveAttribute('contenteditable', 'false');
  expect(await chat(page)).toEqual(['alice']);
});

test('a read-mode switch reaches the same user’s other device, and no one else', async ({ page, context, isMobile }) => {
  // The feature's headline, end to end: two pages as alice are two of her
  // devices; bob is someone else in the chat.
  await open(page);
  const laptop = await context.newPage();
  await open(laptop, 'alice');
  const bob = await context.newPage();
  await open(bob, 'bob');
  const toggle = (p: typeof page) => press(p.getByTitle('Toggle read / edit mode'), isMobile);

  await toggle(page);
  await expect(editor(laptop)).toHaveAttribute('contenteditable', 'false');
  await expect(editor(bob)).toHaveAttribute('contenteditable', 'true');

  await toggle(laptop);
  await expect(editor(page)).toHaveAttribute('contenteditable', 'true');
  // Two silent updates from alice, nothing from bob, no info lines.
  expect(await chat(page)).toEqual(['alice', 'alice']);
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

test('buttons are at least 44 px, and the empty page says the document is shared', async ({ page, isMobile }) => {
  await open(page);
  const hint = page.locator('.cm-placeholder');
  await expect(hint).toContainText('Everyone in this chat sees and edits this document.');
  // Both in the theme's muted colour, 4.5:1 or better; CodeMirror's grey was 3.5:1.
  const color = (el: Element): string => getComputedStyle(el).color;
  expect(await hint.evaluate(color)).toBe(await page.locator('#status').evaluate(color));

  const bigEnough = async (selector: string, minWidth = 44): Promise<void> => {
    const sizes = await page.locator(selector).evaluateAll((els) => els
      .map((el) => ({ name: el.getAttribute('aria-label') ?? el.textContent, box: el.getBoundingClientRect() }))
      .filter(({ box }) => box.width > 0)
      .map(({ name, box }) => ({ name, width: box.width, height: box.height })));
    expect(sizes.length, selector).toBeGreaterThan(0);
    expect(sizes.filter((s) => s.width < minWidth || s.height < 44), selector).toEqual([]);
  };
  await write(page, 'one');
  await page.reload();
  // Narrower on a phone, so that all of them fit.
  await bigEnough('#toolbar button', isMobile ? 36 : 44);
  const more = page.getByRole('button', { name: 'More' });
  if (await more.isVisible()) {
    await press(more, isMobile);
    await bigEnough('.md-tool-menu button');
  }
  await press(page.getByRole('button', { name: 'Document history' }), isMobile);
  await press(page.locator('.hist-row').first(), isMobile);
  await press(page.locator('#history-overlay [data-act="mode"]'), isMobile);
  await bigEnough('#history-overlay button');
  await page.keyboard.press('Escape');
  await press(page.locator('#history-overlay [data-act="restore"]'), isMobile);
  await bigEnough('#confirm-overlay button');
});

test('the restore dialog is a card, not a full screen like the help', async ({ page, isMobile }) => {
  // 0.6.1: the rule that makes the help full screen on a phone matched every
  // .help-card, and stretched the dialog to the whole height with it.
  await open(page);
  await write(page, 'one');
  await page.reload();
  const more = page.getByRole('button', { name: 'More' });
  if (await more.isVisible()) await press(more, isMobile);
  await press(page.getByRole('button', { name: 'Document history' }), isMobile);
  await press(page.locator('.hist-row').first(), isMobile);
  await press(page.locator('#history-overlay [data-act="restore"]'), isMobile);
  const card = (await page.locator('.confirm-card').boundingBox())!;
  const screen = page.viewportSize()!;
  expect(card.height).toBeLessThan(screen.height / 2);
  expect(card.width).toBeLessThan(screen.width);
});

test('a finger hits a task checkbox 44 px wide and the whole row high, without covering the text', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'touch layout');
  await open(page);
  await write(page, '- [ ] one\n- [ ] two\n- [ ] three\n1. [ ] four\n  - [ ] five\n- [ ] שלום\n\nend');
  const areas = await page.locator('.md-task-checkbox').evaluateAll((boxes) => boxes.map((box) => {
    const b = box.getBoundingClientRect();
    const x = b.x + b.width / 2;
    const y = b.y + b.height / 2;
    const hit = (px: number, py: number): boolean => document.elementFromPoint(px, py) === box;
    const reach = (dx: number, dy: number): number => {
      let n = 0;
      while (hit(x + dx * (n + 0.5), y + dy * (n + 0.5))) n += 0.5;
      return n;
    };
    // The task's text: the last text node on the line.
    const line = box.closest('.cm-line')!;
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let text: Text | null = null;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.textContent!.trim()) text = n as Text;
    const range = document.createRange();
    const at = text!.data.search(/\S/);
    range.setStart(text!, at);
    range.setEnd(text!, at + 1);
    const c = range.getBoundingClientRect();
    return {
      width: reach(-1, 0) + reach(1, 0),
      height: reach(0, -1) + reach(0, 1),
      row: line.getBoundingClientRect().height,
      onText: hit(c.x + 1, c.y + c.height / 2) || hit(c.right - 1, c.y + c.height / 2),
    };
  }));
  expect(areas).toHaveLength(6);
  for (const area of areas) {
    expect(area.width, JSON.stringify(areas)).toBeGreaterThanOrEqual(43);
    expect(area.height, JSON.stringify(areas)).toBeGreaterThanOrEqual(area.row - 1.5);
    expect(area.onText, JSON.stringify(areas)).toBe(false);
  }
  // A tap beside the box, in its row, ticks it and no other.
  const second = page.locator('.md-task-checkbox').nth(1);
  const b = (await second.boundingBox())!;
  await page.touchscreen.tap(b.x - 8, b.y + b.height / 2);
  await expect(second).toBeChecked();
  await expect(page.locator('.md-task-checkbox:checked')).toHaveCount(1);
});

test('two people who tick a task and press Enter before hearing of each other leave whole markers', async ({ page, context, isMobile }) => {
  // #109: everyone got `[x][x]`, no checkbox any more, and `33.` for a number.
  // Without realtime, edits reach the others only through the chat, on close.
  await serveMockWebxdc(context, 'window.webxdc.joinRealtimeChannel = undefined;');
  await open(page);
  await write(page, 'Shop\n1. one\n2. [ ] Milk');
  await page.reload();
  const bob = await context.newPage();
  await open(bob, 'bob');
  for (const p of [page, bob]) {
    await press(p.locator('.md-task-checkbox'), isMobile);
    await press(p.getByText('one'), isMobile);
    await p.keyboard.press('End');
    await p.keyboard.press('Enter');
  }
  await page.reload();
  await bob.reload();
  for (const p of [page, bob]) {
    await expect(p.locator('.md-task-checkbox')).toBeChecked();
    await expect(editor(p).locator('.cm-line')).toHaveText(['Shop', '1. one', /^2\.\s*$/, /^2\.\s*$/, /^3\.\s*Milk$/]);
  }
});
