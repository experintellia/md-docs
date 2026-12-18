# MD-Docs

A collaborative, **Obsidian-style Markdown editor** that runs as a
[webxdc](https://webxdc.org/) app: a single `.xdc` file you send into a chat,
where everyone in the group edits the same document together, offline-first.

[![Latest release](https://img.shields.io/github/v/release/experintellia/md-docs)](https://github.com/experintellia/md-docs/releases/latest)
[![CI](https://github.com/experintellia/md-docs/actions/workflows/ci.yml/badge.svg)](https://github.com/experintellia/md-docs/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

![A shared trip-planning note in MD-Docs: a callout, a checklist, a table, inline math and a diagram, with Bob's cursor in the callout](./assets/desktop-light.png)

<p align="center">
  <img src="./assets/phone-light.png" width="260" alt="The same note on a phone, with the toolbar at the bottom of the screen">
  &nbsp;&nbsp;
  <img src="./assets/phone-dark.png" width="260" alt="The bottom of the note on a phone in dark mode: math, a diagram, a warning callout and a footnote">
</p>

You write plain Markdown, and the formatting appears as you type: the
markup hides on every line but the one you are on. Every member of the chat
sees the same document and each other's cursors, and the note stays readable
as plain text anywhere it is copied to.

## Get it

1. Download `md-docs.xdc` from the
   [latest release](https://github.com/experintellia/md-docs/releases/latest).
2. Send it into a chat in [Delta Chat](https://delta.chat/) or another
   webxdc-capable messenger.
3. Anyone in the chat who opens it edits the same document.

There is no server and no account. The document travels as chat messages
(end-to-end encrypted in Delta Chat), so it works offline and catches up when
messages go through. Each `.xdc` you send is a separate document. The app is
about 710 KB; the diagram and math renderers load only once a note uses them.

## Features

**Writing**
- Live preview of headings, **bold**, *italic*, ~~strikethrough~~, `code`,
  links, quotes, lists, separators and checklists with tappable checkboxes.
- Tables with column alignment; a table too wide for the screen scrolls
  sideways.
- Code blocks highlighted (JavaScript, TypeScript, Python, C, Java, Rust, Go,
  shell, YAML, TOML, HTML, SVG and more), with a Copy button.
- Math typeset with KaTeX: `$x^2$` inline, `$$…$$` blocks, math in table
  cells. Money such as `$5 to $10` stays text.
- Mermaid diagrams, with a full-screen view to pan and zoom.
- A raw `<svg>` drawing in the note shows as an image.
- Right-to-left text (Arabic, Hebrew) line by line, tables included.

**Obsidian syntax** (a note copied across keeps its look)
- Callouts: `> [!tip] Title`, in 13 types with Obsidian's aliases, nestable.
- Highlights: `==text==`, and `==🔴text==` for one of six colours.
- Footnotes: `[^1]` and inline `^[note]`, listed at the end in read mode.

**Together**
- Changes merge without conflicts (Yjs), and appear as they are typed where
  the messenger supports realtime.
- Each member's cursor shows in their colour, with their name.
- History: every version of the document, shown rendered, as source or as a
  diff, and any version can be restored for everyone.
- The document's first line becomes its title in the chat, and the chat shows
  who edited last.

**On a phone and a desktop**
- On a phone the toolbar sits above the keyboard; on a desktop the usual
  shortcuts work (Ctrl/⌘+B, I, …) and the help lists them.
- Read mode, for reading without opening the keyboard by accident.
- Light and dark themes.
- Edits are saved on the device as you type, so a crash or a closed app loses
  nothing.

**Safe with every member of the chat**: links open only for `http(s)` and
`mailto`, a drawing is stripped of scripts and links, and how much time math
and diagrams may take is capped, so one member's note cannot hang or crash
another member's app.

Some of these, such as callouts, highlights and footnotes, are on `main` and
not yet in a release; [`CHANGELOG.md`](./CHANGELOG.md) says what shipped when.

## Limitations

- Images (`![alt](url)`) are not shown yet
  ([#76](https://github.com/experintellia/md-docs/issues/76)).
- Folding callouts (`> [!info]-`) are drawn open.
- No export or import of `.md` files yet.
- Pre-1.0: expect rough edges, and see the
  [issues](https://github.com/experintellia/md-docs/issues) for what's next.

Built on **CodeMirror 6** with its own live-preview layer, and
[`y-webxdc`](https://codeberg.org/webxdc/y-webxdc) for collaboration. See
[`CREDITS.md`](./CREDITS.md) for inspiration and attribution.

## Development

### Install

Needs Node 24 (the unit tests run TypeScript directly).

```sh
npm install
```

### Run

Runs the Vite dev server and the [`webxdc-dev`](https://github.com/webxdc/webxdc-dev)
simulator (which provides `webxdc.js` and lets you open multiple simulated peers):

```sh
npm start
```

### Check / lint

```sh
npm test          # typecheck + eslint + unit tests
npm run test:e2e  # Playwright end-to-end tests against the built bundle
npm run fix       # auto-fix lint
```

The end-to-end tests need browsers once: `npx playwright install chromium webkit`.

### Screenshots

The images above are taken from the built bundle by
[`scripts/screenshots.ts`](./scripts/screenshots.ts), with two simulated chat
members:

```sh
npm run build && npx vite preview --port 4173 --strictPort &
npm run screenshots
```

### Build

Produces `dist-release/md-docs.xdc`:

```sh
npm run build
```

Send the `.xdc` into a chat in any webxdc-capable messenger (e.g. Delta Chat).

To bundle the [Eruda](https://github.com/liriliri/eruda) on-device console:

```sh
ERUDA=1 npm run build
```

### Release

Push a `vX.Y.Z` tag; the GitHub Action in `.github/workflows/release.yml`
runs the tests, builds the `.xdc` and attaches it to a GitHub Release whose
notes are that version's section of `CHANGELOG.md`:

```sh
git tag v0.6.0
git push origin v0.6.0
```

Every push and pull request also runs CI (`.github/workflows/ci.yml`):
typecheck, lint, unit tests and build — and the end-to-end tests
(`.github/workflows/e2e.yml`): Chromium on Linux, WebKit on macOS as the
closest stand-in for iOS. Pull requests additionally get a preview comment
(`.github/workflows/preview.yml`) linking the built `.xdc` and reporting its
size against the base branch — bundle size is the budget that matters for an
app that travels through chats.

## Contributing

Planned work is in the [issues](https://github.com/experintellia/md-docs/issues).
[`AGENTS.md`](./AGENTS.md) explains the parts of the build that edit
dependencies, and what to check after upgrading CodeMirror.

## License

[MIT](./LICENSE). The licenses of bundled packages ship inside the `.xdc` as
`THIRD-PARTY-LICENSES.txt`.
