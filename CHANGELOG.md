# Changelog

All notable changes to MD-Docs are documented here. This project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed
- Checklist, Bullet and Heading change every selected line, not just one. Code,
  tables and separators in the selection stay as they are.
- Checklist and Bullet work on numbered items: Checklist adds a checkbox after
  the number or ticks the one there, Bullet turns the number into a bullet.

### Fixed
- Two people ticking the same task at once no longer destroys its checkbox
  (#109), and two people pressing Enter in the same numbered list no longer runs
  numbers together (`44.`). That can still happen if both press it several times
  without a connection.
- Checklist and Bullet leave the cursor in the text instead of moving it in
  front of the line's first word.
- In a quote or callout, Checklist, Bullet and Heading put their marker after
  the `>` instead of in front of it.
- One press of Indent nests an item under a numbered one, which takes three
  spaces or more, and one press of Outdent takes it out again.
- An emoji where a long first line is cut for the document's title no longer
  stops edits from being saved to the chat.
- The document's title keeps the underscores of `snake_case` names, and no
  longer keeps the end of a link whose address has parentheses.

## [0.6.2] - 2026-12-28

### Changed
- On touch, a task's checkbox can be hit over 44 px in width and the full height
  of its row. It looks the same.

### Fixed
- On a phone the restore dialog is a small card, instead of filling the
  whole screen.

## [0.6.1] - 2026-12-27

### Changed
- Buttons are at least 44 px in both directions: the toolbar's, the rows of the
  ⋮ menu, and those of the history screen and its restore dialog. On a phone the
  toolbar's are 44 px high but stay 36 px wide, so that they all fit.
- An empty document says that everyone in the chat sees and edits it.
- The empty document's hint has more contrast, and the author and change counts
  in the history are larger.

### Fixed
- On touch, a peer's name flag no longer stops stepping aside for the cursor
  after the document gets much shorter, as on a restore ("CodeMirror plugin
  crashed: RangeError: Invalid position").

## [0.6.0] - 2026-12-22

### Added
- Ctrl+↑ and Ctrl+↓ move the caret's line, or the selected lines, up or down.
  Alt+↑/↓, as in VS Code and Zed, does the same. On a Mac it is ⌥↑/⌥↓, since
  Ctrl+arrows belong to the system there.
- On a desktop, the help lists the keyboard shortcuts, as Ctrl+B or ⌘B to match the
  platform, and a toolbar button's tooltip shows its shortcut (#64).
- Obsidian callouts: a quote whose first line is `> [!info] Title` is drawn as
  a box in its type's colour, with the type's icon in place of the marker. The
  syntax is Obsidian's, so a note copied across keeps its look. Types: `note`,
  `abstract`, `info`, `todo`, `tip`, `success`, `question`, `warning`,
  `failure`, `danger`, `bug`, `example`, `quote`, with Obsidian's aliases; an
  unknown type is a note, and the type is shown in title case when there is no
  title. Callouts nest, each level in its own colour. Folding (`[!info]-`) is
  not drawn yet: the sign is read and ignored.
- Strikethrough has a shortcut, Ctrl/Cmd+Shift+X, and a toolbar button on wide
  screens.
- Highlights, as in Obsidian: `==text==` is drawn highlighted, and nests with
  bold, italic and strikethrough. A color emoji right after the opening `==`
  picks the color: `==🔴Important==` is red, 🟠 orange, 🟡 yellow, 🟢 green,
  🔵 blue, 🟣 purple. The `==` and the emoji are hidden off the line, as the
  other markup is. Right after an opening `==` a menu offers the six colors
  (↓ steps into it, ← → choose, Enter picks, Esc closes it),
  and a Highlight button joins the toolbar. Highlights are drawn in table
  cells too.
- Footnotes, as in Obsidian: `text[^1]` shows a superscript number, and
  `[^1]: note` defines it (indent a continued line by two spaces). `^[note]` is
  an inline footnote. The brackets are hidden off the line the cursor is on, and
  a definition's `[^1]:` stays visible, muted. A tap on a reference goes to its
  note. In read mode the footnotes are numbered as in Obsidian's reading view,
  named and inline ones included, and listed at the end of the document, each
  with a ↩ back to the text.
- Mermaid diagrams open full screen: a button in a diagram's top right corner
  (shown on hover where there is a mouse) draws it over the whole window,
  fitted to it. A drag pans it, the wheel or a pinch zooms about the pointer,
  and Escape or the × closes it. It works from the history's Rendered view
  too. (#68)
- A raw `<svg>` block keeps its SMIL animation (`<animate>`,
  `<animateTransform>`, `<animateMotion>`, `<set>`), so a drawing in a note
  can move. Only how a shape looks may change: paint, opacity, placement and
  size. An animation of a link, a reference, a style, a path's points, a
  blur's strength or the drawing's own size is removed, as is `<mpath>`, and
  a drawing with more than 100 animations is kept still: each one costs
  work on every frame.

### Changed
- The `.xdc` is 698 KB, down from 712 KB in 0.5.0.
- Scrolling past math is smoother: a formula is drawn once, as HTML, instead of
  also as a hidden MathML copy that the browser laid out too (about a quarter
  less time frozen while scrolling a math-heavy note on a phone-speed CPU).
  Screen readers now read a formula as its TeX source.
- Scrolling through prose is smoother: hidden markup (`**`, `[`, `](url)`,
  `## `…) is hidden by the stylesheet instead of being drawn as empty
  placeholders, three elements each (about half the time frozen while
  scrolling a long prose note on a phone-speed CPU).
- A table too wide for the screen scrolls sideways instead of being squeezed
  to fit, where its words used to break mid-word into columns a few letters
  wide. A short cell stays on one line; a long one wraps, in a column that
  keeps a readable width. The table stays where it was scrolled to while
  someone else types in it.
- A list item that wraps continues under its own text rather than back at the
  margin under its bullet, number or checkbox, and a nested item starts under
  its parent's text. The text also stays where it is when the cursor enters
  the line and the bullet turns back into `- `.
- The `.xdc` is 35 KB (5%) smaller, 709 KB instead of 745 KB, with nothing
  left out: it is zipped with zopfli (the same deflate format, packed tighter),
  and the build drops code the app never runs: the HTML and CSS
  autocompletion tables, unused code-highlighting dialects, and a schema
  module Yjs's logging pulled in. The app also parses 37 KB less script at
  start.
- On a narrow screen only the toolbar's editing commands scroll sideways;
  the read-mode button and the ⋮ menu stay put after them instead of
  bouncing along on iOS. The side with more commands to scroll to fades out,
  and nothing fades once everything fits. (#63)
- The editor keeps a 10px gutter at the window's sides, so no box, bar or line
  touches the edge.
- Bold, italic and strikethrough (buttons and shortcuts) follow the text that
  is already styled. A selection inside bold text is cut out of it; one that
  reaches past its edge extends it instead of adding a second pair of markers.
  Over several lines or list items each line gets its own markers, after its
  bullet, checkbox, number, `>` or `#`, and tight around the words.
- Separators work as in Obsidian: `***` and `___` (and spaced forms such as
  `* * *`) draw a rule as `---` does, the rule sits centred in its line, and
  while the cursor is on the line only the raw markers show, with no rule
  underneath.
- Read mode is remembered per user and follows you to each of your devices: the
  document opens in the mode you last chose, and a switch on one device reaches
  your others a moment later. The choice is a status update of its own, not a
  document edit, so it posts no notice to the chat and does not touch the
  document's updates. Devices agree on the latest choice whatever order the
  chat delivers updates in and whatever their clocks say, and a choice whose
  send did not get out before the app closed goes out on the next open. (#58)
- A document waits to appear until the chat's stored updates have loaded, so
  it does not fill in piece by piece. If that takes more than 4 seconds, a
  progress bar shows; after 10 seconds the document appears regardless.

### Fixed
- On iPhone a double tap on a word selects that word again, instead of
  everything from the top of the document to it. iOS got this wrong in
  CodeMirror's own scrolling box; the editor area around it now does the
  scrolling.
- Bold, italic or strikethrough on a select-all of a long document no longer
  takes seconds: 20,000 lines went from 4.6 s to 0.3 s.
- Typing and moving the caret in a long document is quicker. Every keystroke
  and caret move rebuilt every table, formula, diagram and SVG in the
  document; now only the ones an edit or the caret touched are. On a
  phone-speed CPU, in a 232 KB document, a keystroke went from about 120 ms
  to 85 ms and an arrow key from 80 ms to 45 ms.
- Scrolling back over formulas no longer typesets them again: each formula's
  output is kept and copied, which takes about a fifth off the work of
  scrolling through a math-heavy note.
- Bold, italic and strikethrough on a selection: toggling twice gets back to
  the text it started from. Bold could not be removed again from a link that
  spans two lines, and a literal `**` right next to the selection (`a**,b**`)
  was taken into the new marker and lost when the style was removed. Escapes
  added for literal marker characters stay inside the selection.
- Inline code on a selection that holds backticks itself (``a`b``) is fenced
  with a longer run of backticks, and padded with spaces where the text starts
  or ends with one, so it shows as one code span. Toggling it again removes
  that fence.
- Bold, italic or strikethrough on a word that touches code, math, a link or
  the other kind of style takes that markup along, since no marker fits
  between them, in the selection and in what a cut leaves behind. A literal
  marker character right outside the selection joins the new marker:
  striking through `~a~` gives `~~a~~`, not a `~~~` code fence. (#67)
- An edit built on someone else's edit whose send to the chat was lost no
  longer stays invisible to other devices until someone reopens the app. A
  device that holds the lost edit passes it on quietly, without claiming it,
  once it has been missing from the chat for a minute or two (#39).
- The history panel opens faster and holds far less memory on a long-edited
  document. It rebuilt every version from the first edit each time it opened,
  and again for each edit arriving while open, keeping every version's full
  text: 230 MB for a 232 KB document with 2000 saved batches. Versions are now
  built once, as edits arrive, and kept as differences (12 MB); reopening the
  panel there went from 12 s to under 1 s on a phone-speed CPU.
- A document with a long edit history opens many times faster. The stored
  edits used to be replayed into the open editor, one full redraw per saved
  batch; they now load before the editor is built. On a phone-speed CPU a
  58 KB document with 600 saved batches took 10 s to open and now takes about
  1 s, and one of 232 KB with 2000 batches went from over a minute to about 3 s.
- Clicking a link no longer closes the app on Delta Chat Desktop. y-webxdc
  answered the `beforeunload` that Desktop fires for its "Open link?" dialog
  by closing the window itself; that listener is no longer registered, and
  the flush it did on close is kept, without cancelling or closing.
- A link in a table opens only in the browser: the click no longer also
  follows the link inside the app, which took the app's page away.
- In read mode the browser's own undo (Ctrl/Cmd+Z, the Edit menu, shaking an
  iPhone) undid this session's edits and sent the change to everyone. It now
  does nothing, like every other edit while reading.
- A tap on a table opens its source wherever the table has moved to. After
  text was typed above it, the cursor went to where the table used to start
  and the table stayed closed.
- A raw `<svg>` that would draw more than 10,000 elements stays source,
  counting each `<use>`, pattern or mask reference as a copy and a marker once
  per vertex it is drawn at. A few KB of nested `<use>`, or a marker on a long
  path, froze every member's app whenever the block came into view. A very
  large plain drawing (over 10,000 elements) now stays source too.
- A peer's cursor colour must be a plain CSS colour, and its cursor and name
  well-formed. A modified client could inject CSS through the colour and
  cover the whole app, or crash the display of everyone's cursors.
- A batch is quarantined only after the app died decoding it on two launches
  in a row. Being swiped away or killed for memory during the startup replay
  could quarantine a good batch, leaving the document empty or stale on that
  device for good.
- The unsent edits recovered on startup are compared with the document only
  once the replay has finished, not after 10 s. A slow replay made edits the
  chat already had go out again, some under your name with a notification.
- An undo right after reopening no longer deletes the unsent edits recovered
  from the device, for everyone.
- What is typed while a slow startup replay is still running is saved on the
  device too, together with the unsent edits still waiting to be recovered.

## [0.5.0] - 2026-10-31

### Added
- The project is MIT-licensed (`LICENSE`). The `.xdc` now carries
  `THIRD-PARTY-LICENSES.txt`, the license notice of every package bundled into
  it, written by the build; `CREDITS.md` lists the non-MIT ones.
- Mermaid diagrams: a ` ```mermaid ` block is drawn in place while the cursor
  is elsewhere, and a tap opens its source, as with a `$$` block. Drawn by
  [Pele](https://pele.run), Obsidian's renderer, in a worker that starts with
  the first diagram a document shows; one that takes over 5 seconds is given up
  on, so a diagram from another chat member cannot hang the editor. Links and
  images in a diagram are off. A diagram that does not parse keeps its source
  up, with the error under it. (#50)
- Math in the middle of a line, as in Obsidian. `hello $$ E = mc^2 $$` typesets
  the formula on a row of its own below the text before it, and such a formula
  may run over the paragraph's next lines, closed by a `$$` line: `We get $$`,
  the TeX, then `$$`. A `$$` in code, a link or a table cell is never taken for
  one. (#42)
- Inline math: `$x^2$` typesets inside the line. Pandoc's rules, which Obsidian
  follows, keep most money as text: no space just inside either `$`, and a `$`
  with a digit right after it closes nothing, so `from $5 to $10` stays as
  written. `\$` is a dollar sign. A formula too wide for the line scrolls on its
  own instead of widening the editor on a phone. (#43)
- Math in table cells, `$x$` and `$$x$$` alike, typeset by the table; write a
  pipe inside one as `\|`, as in code. (#43)
- A raw `<svg>…</svg>` in the note, on its own lines or one line, draws as an
  image; tap it to edit, as a table or a `$$` block, or pinch it to zoom in
  until you let go. Only drawing is kept: no script, link out of the file,
  animation, stylesheet or anything else that runs or loads. A ```` ```svg ````
  fence stays code. (#49)
- ```` ```svg ````, ```` ```xml ```` and ```` ```html ```` fences are highlighted.

### Changed
- The `.xdc` is 712 KB, up from 452 KB, nearly all of it the worker that draws
  Mermaid diagrams; it loads only once a note shows one.
- On a narrow screen the help shows a multi-line example (a code block, table,
  `$$` block, diagram or SVG) above its description, at full width, instead
  of squeezing the description beside it to a word or two a line.
- What a note's math can cost every reader's editor is bounded, beyond the
  10,000-character limit on one formula: each paragraph, heading and table
  typesets up to that much in all, counting a little for every formula, and
  leaves the rest as source; a formula nested too deeply, in its TeX or in what
  KaTeX makes of it, stays source; and a formula is at most 50em tall, since
  KaTeX does not cap a negative size. Measured before: 300 pasted formulas, 6 s
  a keystroke; 900 nested `\color`, 22 s frozen; `\raisebox{-99999999em}`, a
  line 33 million px tall and the rest of the note out of reach. (#43)
- Tapping a formula focuses the editor, so the keyboard opens on a phone; in
  read mode the tap does nothing, and math in a link's text follows the link. A
  right-to-left line that starts with math reads in its prose's direction, not
  the TeX's. (#43)

### Fixed
- A `$$` block nested about 150 environments deep (`\begin{matrix}` inside
  `\begin{matrix}` …, 4 KB) crashed the app's page for everyone who opened the
  note, on every open. It shows its source instead. (#43)
- ArrowUp and ArrowDown stepped right over a rendered table or `$$` block, so
  its source could only be reached with Left and Right. They stop on its near
  edge now, which opens it, and keep the column they came from. (#45)
- Clicking or tapping in the empty space below the end of the document did
  nothing in WebKit webviews (iOS among them). That space sits outside the
  editable text, where CodeMirror doesn't listen. It now puts the cursor at
  the end of the document, as Chromium already did. (#44)
- Enter at the end of a short line continuing a list item deleted the line:
  ` 2,5h` under an empty `- [ ] ` vanished. CodeMirror's markdown Enter
  measured the item's first line to decide the item was empty. Enter now never
  deletes more than whitespace and list or quote markers; where it would have,
  it starts a plain new line. (#48)

## [0.4.0] - 2026-10-14

### Added
- Playwright end-to-end tests (`e2e/`, `npm run test:e2e`) against the built
  bundle: live preview, highlighting in raw `<script>` blocks, toolbar and
  checkboxes under touch, persistence across a relaunch, and two peers syncing.
  `.github/workflows/e2e.yml` runs them on Chromium (desktop and Android
  emulation) on Linux and on WebKit (desktop and iPhone emulation) on macOS.
- End-to-end tests for right-to-left text, which happy-dom cannot lay out:
  arrow keys follow a line's visual order, and right-to-left lines, quotes and
  tables sit against the right edge with the quote bar on the right. (#37)
- An end-to-end test of the poison-batch guard with the real batch from #19,
  and one that settles #22 for single-process engines: Chromium commits
  `localStorage` about 5 s after a write, so an abort sooner than that after
  the note loses it and the document stays bricked. The test pins that
  behaviour so a fix shows up as a failure to flip.
- Math blocks: LaTeX between `$$` lines (or `$$ x^2 $$` on one line) is typeset
  with KaTeX while the cursor is elsewhere, and shows as source, styled like a
  code block, while you edit it. Tap a formula to edit it. Half-typed TeX shows
  as a red error in place. KaTeX loads the first time a document shows math, so
  documents without math open as before. A note cannot define macros (`\def`,
  `\newcommand`, …): the TeX comes from other chat members, and a macro lets a
  few bytes take minutes to typeset. The `.xdc` grows by 239 KB, mostly KaTeX's
  fonts; see `docs/math-rendering.md` for the size work. (#27)
- End-to-end tests for past bugs that lived between modules, in CSS, or in a
  real engine, where the unit tests cannot see them: a reopen or a watching
  peer publishing an edit nobody made (0.1.11), a second device starting with
  an empty editor, the app on Delta Chat's read-only `webxdc` object, a failed
  device draft showing "no device backup" (#26), restoring a version through
  the in-app dialog (0.1.8), selections in code staying visible (0.2.0), and
  the phone layout's status line and checkbox size (0.1.6). Each was checked
  by putting its bug back and watching the test fail.
- A unit test for a large document's realtime catch-up, which once overflowed
  the call stack by spreading the frame into call arguments.
- Read mode. The book button in the toolbar switches the editor to reading:
  no keyboard, no caret, and no line turns back into its markdown, so a tap on
  a link opens it instead of starting an edit. The formatting buttons step
  aside while reading; the pen button switches back. Read mode is local to
  you: peers keep editing and their changes keep arriving, and your cursor
  leaves their screens until you edit again. (#32)

### Changed
- The `.xdc` is about half the size: 400 KB → 210 KB, with no feature removed.
  Math blocks then add 239 KB, so this release's `.xdc` is 452 KB.
  - The app icon was a 1254 px truecolor PNG taking 40% of the file. It is now
    512 px with a 64-colour palette (165 KB → 9 KB) and looks the same.
  - Raw `<script>` blocks in a note were highlighted with the full Lezer
    JavaScript grammar, which markdown support pulls in through its HTML
    support. They now use the legacy JavaScript mode that ```` ```js ````
    fences already bundle (−34 KB), so they are highlighted the same way as
    those fences. `<style>` blocks and auto-closing HTML tags are unchanged.
  - The JavaScript is minified with terser instead of esbuild (−5 KB).
- On a phone, or any screen under 480px wide, history, theme and help fold
  into a ⋮ menu at the end of the toolbar, so the formatting row fits a 375px
  iPhone SE again. On an even narrower screen the row scrolls under the menu
  button, which stays pinned to the edge. (#32)
- On a screen up to 560px wide, help opens as a full screen with a back
  button, like the history view, instead of a card over the editor. Wider
  screens keep the dialog. (#32)
- Help's syntax list is grouped into text, lists and blocks, a little apart,
  and adds what the editor already rendered but the help never mentioned:
  strikethrough, numbered lists, fenced code blocks (with the language name
  that picks their highlighting) and tables. Multi-line examples (code, tables, math)
  show as one block, and the toolbar's buttons are a table instead of one
  long sentence. (#32)

### Fixed
- `npm test` dropped unit-test results: each run reported a different subset,
  mostly missing live-preview decoration tests, and a failure could show only
  as a failed file with no test name or message. `--test-force-exit` stopped
  the reporter before it had printed everything; it was only there because the
  realtime tests never destroyed their Yjs `Awareness`, whose timer kept the
  process alive. They do now, and the flag is gone. CI's `check` job now gives
  up after 10 minutes, in case a test leaks a timer again.
- The history viewer revealed a line's markdown wherever you selected text,
  and ticking a task box there changed the version on screen. A read-only
  view now reveals nothing and leaves its tasks alone. (#32)
- In a desktop window too narrow for the toolbar, the toolbar showed a
  vertical scrollbar beside its horizontal one: the horizontal scrollbar took
  its height out of the bar and squeezed the buttons. The bar now grows by
  the scrollbar's height instead. (#32)
- Reopening the app could post "*name* updated the document" and set "Last
  edit: *name*" for someone who had only watched. Their device backup held
  another person's edits that had come in live, and on reopen it sent them
  again as their own edit. Those edits still go out again, since the chat may
  never have got them, but quietly: no chat line, no summary change, and the
  history shows them as re-sent until their author's own copy of the same
  edits arrives. Your own unsent edits still go out under your name, except
  an edit that only deletes text, which goes out quietly.
- Accessibility, from an axe-core scan and a keyboard and screen-reader pass:
  - The formatting buttons and task checkboxes did nothing from the keyboard:
    they acted on mousedown only, which Enter and Space don't send.
  - Help, history and the restore confirmation now take focus when they open,
    keep Tab inside them, and hand focus back when they close.
  - Enter on the confirmation's Cancel button restored the version anyway,
    and Escape there also closed the history screen behind it.
  - Text follows the system text size instead of a fixed 16px: Dynamic Type
    in iOS webviews (`font: -apple-system-body`, so 17px at the default
    setting) and `<meta name="text-scale">` where Android Chrome supports it.
    Sizes in the help, history, menus and status line moved from px to rem to
    follow it; the icon toolbar stays fixed. Pinch zoom stays off by design.
  - The editor, the history viewer and task checkboxes have accessible names;
    the app is a `main` landmark; the selected history row is marked current;
    the history view-mode picker is announced by the mode it shows and as
    expanded or collapsed, and no longer claims to be an ARIA menu.
  - Contrast: muted text and code comments in light mode, +/− counts and the
    diff in dark mode, the restored-version icon, and the white text and tick
    on the light-blue accent in dark mode now reach 4.5:1 (3:1 for the tick).

## [0.3.1] - 2026-09-19

### Fixed
- A link destination is peer-controlled, and `[click me](javascript:…)` was
  clickable. Only `http(s):` and `mailto:` links open now; anything else is
  left unclickable. `<mailto:a@b.com>` and bare email autolinks resolve to
  `mailto:` instead of a dead `https://mailto:…` link. (#14)
- Links in `[![alt](img)](href)` badge form clicked through to the image, not
  the href; `[text](<url>)` produced no link; a link's `"title"` and a
  reference link's `[label]` leaked into the preview as text; the `:` of a
  `[a]: url` definition was hidden. Link parts are now read from the syntax
  tree rather than the source text, in both the inline and table-cell paths.
  (#25)
- A bare URL as a table cell's whole content rendered an empty cell, and
  `[www.a.com](https://b.com)` — link text that itself looks like a URL —
  vanished from the preview entirely. (#17)
- The checklist button on an empty `- [ ]` at the end of a line inserted a
  second checkbox instead of ticking the first. (#14)
- `![alt](url)` on the first line titled the chat document `!alt`. (#14)
- A corrupt or hostile batch on the channel could abort the process while
  decoding, and since the log replays on every launch, the document became
  permanently unopenable on every peer's device. A batch that killed the
  previous run is now recognised on the next start and quarantined. A batch
  that merely throws is contained instead, so one bad listener can no longer
  end the replay or silently drop that peer's later edits. (#18)
- A truncated history batch threw on every render of the history view, and a
  history error could swallow a document update before it reached the
  provider — stopping sync until restart. Malformed realtime frames from the
  ephemeral channel are dropped instead of escaping the decoder. (#14, #18)
- The on-device crash-safety draft failed silently once `localStorage` was
  full or blocked (Firefox with cookies disabled, a third-party-blocked
  iframe) — and a blocked `getItem` stopped the editor from starting at all.
  Every storage access is guarded, and a failed save shows "no device backup"
  in the status line instead of "saved". (#26)

### Changed
- 31 edge-case tests pinning the fixes above and neighbouring behaviour that
  was already correct. (#16)

## [0.3.0] - 2026-09-16

### Added
- Right-to-left text. Each line is laid out in the direction of its own first
  strong character, so an Arabic or Hebrew paragraph reads from the right while
  an English one beside it stays on the left, and a note may mix the two freely.
  Because the direction is known per line rather than assumed for the whole
  editor, the caret and click-to-position follow the visual order in mixed text
  instead of the logical one. Applies to the editor and to the rendered mode of
  the history viewer.
  - The direction comes from the document text, so revealing a line's markdown
    markers by putting the cursor on it cannot turn that line around, and
    neither can ticking a task in an Arabic list — block syntax is not content.
  - A line with no letters of its own takes the direction of the quote or list
    it sits in, so a `>` between two paragraphs, or an item you have just
    opened with Enter, does not start at the far side and jump across on the
    first keystroke.
  - Code and tables read one way throughout: fenced and indented code stay
    left-to-right whatever they contain, and a table follows its header, or a
    single Arabic row would reverse its pipes and slide its cells under the
    wrong columns.
  - A blockquote's bar takes the quote's direction rather than each line's, so
    it stays on one side even where the quote holds an English sentence among
    Arabic ones, or a code block, which is always left-to-right.
  - A selection spanning several lines is still drawn in the editor's own
    direction — CodeMirror reads one direction for that.
- Tables render. A markdown table is drawn as a table while the cursor is
  elsewhere and turns back into its source as soon as the selection touches it,
  the same way the inline markers reveal themselves. Columns line up on their
  own, so the pipes no longer have to be padded by hand to stay readable, and
  `:---`, `:---:` and `---:` set the column's alignment. Cell contents keep the
  formatting the rest of the editor paints — bold, italic, inline code,
  strikethrough — and a link in a cell is a link rather than its source. The
  table carries its own text direction, so an Arabic table is placed at the
  right and reads from there, with its columns and alignment mirrored. Screen readers are handed a real table instead
  of a row of pipes.
- Live-preview decorations now take their side from the text rather than from
  the page: the blockquote bar, the bullet's gap and the task checkbox's gap
  use the logical sides (`border-inline-start`, `padding-inline-start`,
  `margin-inline-end`), so on a right-to-left line each of them sits on the
  side of the words it belongs to. Two stay physical on purpose: the copy
  button, which sits on a fence line and fenced code is always laid out
  left-to-right, and the checkmark inside a checkbox, which is centred and is
  not a glyph that mirrors. A collaborator's name flag mirrors with the line
  too — on a right-to-left line it used to hang off the far edge, panning the
  editor sideways by the width of the name.

## [0.2.0] - 2026-09-16

### Added
- Separator lines: three or more minuses on their own line (`---`,
  `----------`, spaced `- - -`) now render as a horizontal rule, with the raw
  markers revealed again when the cursor is on the line. Near-misses stay plain
  text: two minuses, markers with trailing text, minuses mid-line, `---` under
  a paragraph (that is a setext heading), anything inside a fenced code block,
  and the `***` / `___` breaks CommonMark also allows.
- Syntax highlighting inside fenced code blocks for javascript, json,
  typescript, python, c, c++, java, c#, kotlin, scala, dart, objective-c,
  shell, rust, go, yaml and toml (plus the usual aliases: `js`, `ts`, `py`,
  `cs`, `kt`, `bash`, `rs`, `yml`, …). Unlisted languages stay plain text.
  Token colours are theme-aware in light and dark. The block's outer corners
  are rounded, and the fence's language reads as a quiet label rather than
  as the block's first line of content.
- A **Copy** button on every fenced code block, copying the block body without
  the ``` fences.
- `.github/workflows/preview.yml`: every pull request gets a sticky comment
  linking the built `.xdc` and reporting how much the bundle grew or shrank
  against the base branch.

### Fixed
- A list item holding a quote (`- > text`) rendered as both at once: the line
  carried the blockquote bar *and* the bullet. The shape is valid CommonMark — a
  list item directly containing a blockquote — so the quote styling now stands
  down when the quote is a list item's own content, and the line reads as the
  plain list item it is.
- Selecting text in a code block showed no highlight: the code background was
  opaque and CodeMirror paints the selection in a layer *behind* the content,
  so the fenced-block and inline-code backgrounds covered it. Selections that
  spanned a code block appeared to stop at its edge. The code background is now
  translucent (same rendered colour over the page background), so the selection
  shows through in fenced blocks, inline code, and mixed selections alike.

## [0.1.11] - 2026-07-20

### Fixed
- The "updated the document" chat notification fired when a peer merely opened
  the app, not only on real edits. Two paths fed the sync queue with non-edits:
  the `localStorage` draft was restored *before* the channel replay (so the
  whole document looked like a fresh local edit on every open), and incoming
  realtime frames were applied so that each receiver re-published a peer's edits
  under its own name. The draft restore now waits for the replay to finish, and
  realtime frames carry the provider's "not a local edit" marker — so the
  notification fires exactly once per session, only on a genuine edit.

## [0.1.10] - 2026-07-15

### Fixed
- Bare and autolinked URLs (`https://…`, `www.…`, `<https://…>`) were hidden in
  the live preview: the decoration builder blanket-hid every `URL` node, which
  is only correct for the destination inside `[text](url)` / `![alt](url)`. A
  standalone autolink is itself the visible link, so it now renders as a styled,
  clickable link (bare `www.` links get an `https://` scheme).

## [0.1.9] - 2026-06-29

### Fixed
- Edits are persisted to `localStorage`, so an abrupt iOS app exit no longer
  loses unsaved work.

## [0.1.8] - 2026-06-28

### Fixed
- Restoring a past version used `window.confirm`, which is unreliable in the iOS
  webxdc runtime. Replaced with an in-app confirmation dialog.

## [0.1.7] - 2026-06-28

### Fixed
- Making a heading on a blank line now parks the cursor after the marker instead
  of before it.

## [0.1.6] - 2026-06-28

### Fixed
- Mobile status line overlaid the toolbar (a CSS source-order bug).
- Task checkboxes were too small to tap comfortably; enlarged them, more so on
  touch devices.

## [0.1.5] - 2026-06-28

### Added
- Bullet button converts a checkbox list item back into a plain bullet.

### Changed
- Mobile status line is laid out as a row above the toolbar rather than an
  overlay.
- Chat summary reads "updated the document" with the last-edit time.

### Fixed
- List continuation on Enter no longer inserts blank lines (loose lists).

## [0.1.4] - 2026-06-28

### Fixed
- iOS keyboard no longer hides the mobile toolbar: `#app` is sized to the visual
  viewport.

## [0.1.3] - 2026-06-28

### Fixed
- Realtime sync could crash (`RangeError`) on large documents: the frame builder
  spread the update body into `Uint8Array.of(...)`, overflowing the argument-count
  limit during a full-state catch-up. Build the frame with allocate-and-set.

## [0.1.2] - 2026-06-28

### Fixed
- Crash on launch in the real Delta Chat client (`TypeError: 'get' on proxy …`):
  the webxdc history shim wrapped the native `webxdc` object in a `Proxy`, which
  is illegal over its read-only, non-configurable methods. Replaced with a plain
  delegating object.

## [0.1.1] - 2026-06-28

### Fixed
- Document history is now mentioned in the in-app help overlay.

## [0.1.0] - 2026-06-28

First release.

### Added
- Collaborative Obsidian-style markdown editor for webxdc, built on CodeMirror
  6 with real-time sync over Yjs (`y-webxdc`).
- Live-preview markdown: inline reveal of formatting markers, heading styles,
  bold/italic/code, blockquotes, links, bullet and task lists.
- Formatting toolbar (bold, italic, inline code, headings, bullets, checklists)
  with light/dark theme toggle and a help overlay.
- Scrollable document history timeline reconstructing past versions.
- App icon.
