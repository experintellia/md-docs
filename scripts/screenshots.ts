// Takes the README screenshots in assets/ from the built bundle.
//
//   npm run build && npx vite preview --port 4173 --strictPort &
//   npm run screenshots
//
// Each shot opens the note as Alice, with Bob in the same chat so his cursor
// and name flag show, the way the e2e tests do (e2e/fixtures.ts).
import { chromium, devices, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { REALTIME_UP, peer, realtimeUp, serveMockWebxdc } from '../e2e/fixtures.ts';

const BASE = process.env.BASE_URL ?? 'http://localhost:4173';

const NOTE = `# Summer trip to Lisbon

Five of us, ten days in **July**. Edit this note together in the chat: what's ==🟡still open== is highlighted, and anything [booked](https://example.com) is linked.

> [!tip] Flights
> Book by **Friday**: prices go up after that.

## To do

- [x] Pick the dates
- [x] Find a flat in Alfama
- [ ] Book the flights
- [ ] Reserve the tram tour

## Budget

| Item | Per person | Paid |
| :--- | ---: | :---: |
| Flat | €320 | ✅ |
| Flights | €180 | |
| Food | €250 | |

Split five ways, the flat comes to $\\frac{1600}{5} = 320$ euros each.

\`\`\`mermaid
flowchart LR
  F[Our flat] --> A[Alfama walk]
  F --> B[Belém]
  F --> S[Sintra day trip]
\`\`\`

> [!warning] Check-in
> The flat's check-in closes at **22:00**.[^1]

[^1]: Ask the host about a key box if the flight is late.
`;

async function openPeers(browser: Browser, opts: Parameters<Browser['newContext']>[0], dark: boolean) {
  const context: BrowserContext = await browser.newContext({ ...opts, baseURL: BASE, colorScheme: dark ? 'dark' : 'light' });
  await serveMockWebxdc(context, REALTIME_UP);
  await context.addInitScript((d) => localStorage.setItem('color-schema', d ? 'dark' : 'light'), dark);
  const alice = await context.newPage();
  await alice.goto(peer('Alice'));
  await alice.locator('.cm-editor').waitFor();
  await alice.locator('#editor .cm-content').click();
  await alice.keyboard.insertText(NOTE);
  const bob = await context.newPage();
  await bob.goto(peer('Bob'));
  await bob.locator('.cm-editor').waitFor();
  await Promise.all([realtimeUp(alice), realtimeUp(bob)]);
  return { context, alice, bob };
}

/** Put a page's cursor at the end of the line showing `text`. */
async function cursorAt(page: Page, text: string): Promise<void> {
  await page.locator('#editor .cm-line', { hasText: text }).first().click();
  await page.keyboard.press('End');
  await page.waitForTimeout(300); // CodeMirror scrolls the cursor into view on its next frame
}

const toTop = (page: Page) => page.evaluate(() => {
  for (const el of [document.scrollingElement, ...document.querySelectorAll('*')]) {
    if (el && el.scrollTop > 0) { el.scrollTop = 0; }
  }
});

/** Scroll so the line showing `text` is at the top. */
const scrollToLine = (page: Page, text: string) =>
  page.locator('#editor .cm-line', { hasText: text }).first().evaluate((el) => el.scrollIntoView({ block: 'start' }));

/** On a desktop a peer's name shows while the pointer is on their cursor. */
const hoverPeer = (page: Page) => page.locator('.cm-ySelectionCaret').first().hover();

const shot = (page: Page, name: string) => page.screenshot({ path: `assets/${name}.png` });

const browser = await chromium.launch();
try {
  // Desktop, light: the top of the note, Alice editing the "Book the flights"
  // line so its markup shows, Bob's cursor in the callout.
  {
    const { context, alice, bob } = await openPeers(browser, { viewport: { width: 1000, height: 850 }, deviceScaleFactor: 2 }, false);
    await cursorAt(alice, 'Book the flights');
    await toTop(alice);
    await cursorAt(bob, 'prices go up');
    await alice.waitForTimeout(1000);
    await hoverPeer(alice);
    await alice.waitForTimeout(300);
    await shot(alice, 'desktop-light');
    await context.close();
  }
  // Phone, light: the top of the note with the toolbar.
  {
    const { context, alice, bob } = await openPeers(browser, { ...devices['iPhone 15'] }, false);
    await cursorAt(alice, 'Reserve the tram tour');
    await toTop(alice);
    await cursorAt(bob, 'Find a flat in Alfama');
    await alice.waitForTimeout(1500);
    await shot(alice, 'phone-light');
    await context.close();
  }
  // Phone, dark: the bottom of the note, read as it renders.
  {
    const { context, alice, bob } = await openPeers(browser, { ...devices['iPhone 15'] }, true);
    await cursorAt(bob, 'check-in closes');
    await alice.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await scrollToLine(alice, 'Split five ways');
    await alice.waitForTimeout(2000);
    await shot(alice, 'phone-dark');
    await context.close();
  }
} finally {
  await browser.close();
}
