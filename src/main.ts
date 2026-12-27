import { placeholder } from '@codemirror/view';
import { createEditor } from './editor';
import { createCollab } from './collab';
import { connectRealtime } from './realtime';
import { mountToolbar } from './ui/toolbar';
// KaTeX's own script loads on first use (see live-preview/widgets/math.ts); its
// stylesheet is small and fetches no font until a formula needs one. Trimmed at
// build time, see vite.config.ts.
import 'katex/dist/katex.css';

// Entry point. Phase 2: a Yjs-backed document synced to chat peers via the
// webxdc persistent channel, bound to CodeMirror with undo + awareness.

// How long the stored updates may take before a progress bar appears. A quick
// open shows none, so nothing flashes.
const LOADING_BAR_DELAY_MS = 4000;

/**
 * Show nothing while the channel replays the stored updates: the page would
 * otherwise fill in piece by piece. Past LOADING_BAR_DELAY_MS a progress bar
 * says it is still working.
 */
function holdUntilReplayed(replayed: Promise<unknown>): void {
  document.body.classList.add('replaying');
  const bar = document.getElementById('loading');
  const timer = setTimeout(() => {
    if (bar) bar.hidden = false;
  }, LOADING_BAR_DELAY_MS);
  const done = (): void => {
    clearTimeout(timer);
    if (bar) bar.hidden = true;
    document.body.classList.remove('replaying');
  };
  // collab.replayed settles within 10 s and never rejects, so the page cannot
  // stay hidden for good. What runs after it may throw: the page shows anyway,
  // and the error is logged, as it was when the editor was built synchronously.
  replayed.then(done, (err: unknown) => {
    done();
    console.error('main: could not start the editor', err);
  });
}

function main(): void {
  const editorEl = document.querySelector<HTMLElement>('#editor');
  const toolbarEl = document.querySelector<HTMLElement>('#toolbar');
  const statusEl = document.querySelector<HTMLElement>('#status');
  if (!editorEl) throw new Error('#editor element not found');

  // webxdc.js is injected by the messenger / webxdc-dev, not by plain vite — so
  // it's absent when opening the dev server directly (e.g. :3000). Fall back to
  // a local-only editor in that case; collaboration lights up when the app is
  // opened in webxdc-dev (:7001/:7002) or a real messenger.
  // The status line has two independent inputs: whether edits are still queued
  // for peers, and whether the on-device crash net is working. Repaint from
  // both, so a failed draft save shows the moment it happens rather than
  // waiting for the next provider flush.
  let queued = false;
  let draftOk = true;
  const paintStatus = (): void => {
    if (!statusEl) return;
    // A broken net outranks the sync state: edits still reach peers, so this
    // does not claim lost work, only that an abrupt close is no longer covered.
    statusEl.textContent = !draftOk ? 'no device backup' : queued ? 'editing…' : 'saved';
  };

  const collab = typeof window.webxdc === 'undefined'
    ? undefined
    : createCollab((ok) => { draftOk = ok; paintStatus(); });
  if (!collab) {
    console.warn(
      'webxdc.js not found — running locally without sync. Open via webxdc-dev ' +
        '(npm start, then the :7001/:7002 peer URLs) to collaborate.',
    );
  }

  // The editor is created once the stored updates have replayed, and seeded
  // with ytext's content as of then: yCollab does NOT push pre-existing ytext
  // into the editor — it assumes the initial doc already matches. Passing '' on
  // a second device left CM empty while ytext held the document, so the next
  // incremental delta applied at an out-of-range position ("Invalid change
  // range 90 to 90 in doc of length 0").
  //
  // Not before the replay: a messenger delivers the stored updates after
  // setUpdateListener returns, and with the editor bound each batch became a
  // full editor update, the live preview's whole-document rebuilds and a
  // layout included. A document with 2000 batches took over a minute to open
  // on a phone-speed CPU, against under 3 s applied to the Y.Doc alone. The
  // page is hidden until the replay is done either way, so nothing shows later.
  // The ghost text is a native CM6 placeholder, shown only while empty. In a
  // chat it also says whose document this is, before anyone types into it.
  const mount = (): void => {
    const view = createEditor(
      editorEl,
      collab ? collab.ytext.toString() : '',
      [placeholder(collab
        ? '# Start writing…\nEveryone in this chat sees and edits this document.'
        : '# Start writing…')],
      collab,
    );
    if (toolbarEl) mountToolbar(toolbarEl, view, collab);
    // Live typing + remote cursors over the ephemeral realtime channel (no-op in
    // messengers that don't implement it yet — persistent sync still works).
    if (collab) connectRealtime(collab.ydoc, collab.awareness);
  };
  if (collab) holdUntilReplayed(collab.replayed.then(mount));
  else mount();

  if (statusEl && collab) {
    collab.provider.on('sync', ({ hasQueued }) => {
      queued = hasQueued;
      paintStatus();
    });
  }
}

main();
