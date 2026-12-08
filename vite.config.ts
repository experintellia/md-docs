import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { deflate } from '@gfx/zopfli';
import { defineConfig, type PluginOption } from 'vite';
import { mockWebxdc } from '@webxdc/vite-plugins';

// Inject the Eruda mobile console into the bundle when ERUDA=1 is set, so the
// `.xdc` can be debugged on a real device. See README.
function eruda(): PluginOption {
  const erudaSrc = readFileSync('./node_modules/eruda/eruda.js', 'utf-8');
  return {
    name: 'vite-plugin-eruda',
    transformIndexHtml(html) {
      return {
        html,
        tags: [
          { tag: 'script', children: erudaSrc, injectTo: 'head' },
          { tag: 'script', children: 'eruda.init();', injectTo: 'head' },
        ],
      };
    },
  };
}

// KaTeX's stylesheet names every font three times over — woff2, woff, ttf — and
// Vite bundles whatever a stylesheet points at: 59 files, 1 MB, most of the
// `.xdc`. Every webview we target reads woff2, so the other two go. So do the
// sans-serif and typewriter faces (`\mathsf`, `\mathtt`): the system's own
// sans-serif and monospace keep what they mean, and save another 47 KB. And
// two bold faces KaTeX never lays out with (14 KB): bold calligraphic has no
// command at all, and bold Fraktur — only reached by pasting 𝕬-style
// characters — is measured with the regular face's metrics anyway, so the
// browser's synthetic bold of it fits.
//
// ponytail: Fraktur, script and calligraphic (`\mathfrak`, `\mathscr`,
// `\mathcal`) stay, 45 KB together: no system font stands in for them, and
// `\mathfrak{g}` shown as a plain g says something else.
//
// The fonts that remain come from fonts/katex-<version>/: KaTeX's own, minus
// their TrueType hinting (only Windows runs it) and glyph names (no browser
// reads them), 36 KB together. See scripts/strip-katex-fonts.py, which also
// checks that nothing else changed.
function katexFonts(): PluginOption {
  const { version } = JSON.parse(readFileSync('./node_modules/katex/package.json', 'utf-8'));
  const dir = `/fonts/katex-${version}`;
  return {
    name: 'katex-fonts',
    // Before Vite's own CSS plugin resolves the url()s into bundled files.
    enforce: 'pre',
    transform(css, id) {
      // Any of KaTeX's stylesheets (katex.min.css, katex-swap.css), so that
      // switching to one fails the check below instead of silently bundling
      // every font again.
      if (!/\/katex\/dist\/katex[^/]*\.css(\?|$)/.test(id)) return;
      const out = css
        .replace(/, url\([^)]+\.(?:woff|ttf)\) format\("(?:woff|truetype)"\)/g, '')
        .replace(/@font-face \{[^}]*KaTeX_(?:SansSerif|Typewriter|Caligraphic-Bold|Fraktur-Bold)[^}]*\}\n?/g, '')
        .replace(/font-family: KaTeX_SansSerif;/g, 'font-family: sans-serif;')
        // The app's code font, not a bare `monospace`: alone, that keyword
        // also shrinks the text to the browser's 13/16 monospace size.
        .replace(/font-family: KaTeX_Typewriter;/g, 'font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;')
        .replace(/url\(fonts\/(KaTeX_[\w-]+\.woff2)\)/g, `url(${dir}/$1)`);
      // Fail the build, not the size budget, if a KaTeX upgrade reshapes this.
      if (/\.(?:woff|ttf)\)|KaTeX_(?:SansSerif|Typewriter|Caligraphic-Bold|Fraktur-Bold)|url\(fonts\//.test(out) || !out.includes('.woff2)')) {
        this.error('katex-fonts: katex.css no longer matches; update the patterns');
      }
      // Fonts stripped from an older KaTeX would not match its glyph metrics.
      for (const [, path] of out.matchAll(/url\((\/fonts\/[^)]+)\)/g)) {
        if (!existsSync(`.${path}`)) {
          this.error(`katex-fonts: no ${path}; run scripts/strip-katex-fonts.py for KaTeX ${version}`);
        }
      }
      return out;
    },
  };
}

// Every npm package with code in the `.xdc` (the app and the mermaid worker)
// asks, by its license, that its notice ship with it; Terser strips them from
// the code. So the build writes them, package by package, to
// THIRD-PARTY-LICENSES.txt in the `.xdc`. A package counts only if some of its
// code survived tree-shaking, so the list follows the bundle on its own.
const bundledPackages = new Set<string>();
function thirdPartyLicenses({ emit }: { emit: boolean }): PluginOption {
  return {
    name: 'third-party-licenses',
    apply: 'build',
    generateBundle(_, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue;
        for (const [id, { renderedLength }] of Object.entries(chunk.modules)) {
          // Greedy, so a nested node_modules names the innermost package.
          const dir = /^(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(id)?.[1];
          if (dir && renderedLength > 0) bundledPackages.add(dir);
        }
      }
      // The worker is bundled first, while the app's modules are transformed.
      if (!emit) return;
      const notices = [...bundledPackages].sort().map((dir) => {
        const { name, version, license, author } = JSON.parse(readFileSync(`${dir}/package.json`, 'utf-8'));
        const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)/i.test(f));
        const text = file
          ? readFileSync(`${dir}/${file}`, 'utf-8').trim()
          : `${license}, by ${typeof author === 'string' ? author : author?.name}. The package ships no license file.`;
        return `${name} ${version} — ${license}\n\n${text}`;
      });
      this.emitFile({
        type: 'asset',
        fileName: 'THIRD-PARTY-LICENSES.txt',
        source: `MD-Docs bundles the following third-party packages.\n\n${notices.join(`\n\n${'-'.repeat(72)}\n\n`)}\n`,
      });
    },
  };
}

// The app never turns on autocompletion, but lang-markdown, lang-html and
// lang-css each attach a completion source to their language, and with it the
// tables it draws on: every HTML tag and attribute, every CSS property and
// value. Unreachable, but referenced, so tree-shaking keeps them: 23 KB of
// script parsed on every start, 8 KB of the `.xdc`. lang-html's auto-closing
// of tags is a separate extension and stays.
function noCompletion(): PluginOption {
  const cuts: [RegExp, string, string][] = [
    [/\/@codemirror\/lang-markdown\/dist\/index\.js$/, 'support.push(lang.data.of({ autocomplete: htmlTagCompletion }));', ''],
    [/\/@codemirror\/lang-html\/dist\/index\.js$/, 'htmlLanguage.data.of({ autocomplete: htmlCompletionSourceWith(config) }),', ''],
    [/\/@codemirror\/lang-css\/dist\/index\.js$/, 'cssLanguage.data.of({ autocomplete: cssCompletionSource })', '[]'],
  ];
  return {
    name: 'no-completion',
    enforce: 'pre',
    transform(code, id) {
      const cut = cuts.find(([file]) => file.test(id));
      if (!cut) return;
      // Fail the build, not the size budget, if an upgrade reshapes this.
      if (!code.includes(cut[1])) this.error(`no-completion: ${id} no longer matches; update the pattern`);
      return { code: code.replace(cut[1], cut[2]), map: null };
    },
  };
}

// Calls Rollup can't tell are free of side effects, so it keeps them even when
// nothing uses the result.
// - The legacy modes build each dialect with a call (`clike({...})`), so
//   importing c/cpp/java also keeps the shader, nesC, Squirrel, Ceylon and
//   Objective-C++ dialects, JSON-LD and Cython: 6 KB of script.
// - Yjs logs through lib0/logging, which imports lib0/dom, whose top-level
//   `$.$custom(...)` schemas keep all of lib0/schema: 8 KB of script.
function pureCalls(): PluginOption {
  const marks: [RegExp, RegExp][] = [
    [/\/@codemirror\/legacy-modes\/mode\/\w+\.js$/, /(?<!function )\b(?:clike|mkJavaScript|mkPython|mkXML|words)\(/g],
    [/\/lib0\/dom\.js$/, /\$\.\$custom\(/g],
  ];
  return {
    name: 'pure-calls',
    enforce: 'pre',
    transform(code, id) {
      const mark = marks.find(([file]) => file.test(id));
      if (!mark) return;
      const out = code.replace(mark[1], '/*@__PURE__*/$&');
      if (out === code && /clike\.js$|dom\.js$/.test(id)) this.error(`pure-calls: ${id} no longer matches; update the pattern`);
      return { code: out, map: null };
    },
  };
}

// Writes the `.xdc`: a plain zip, each file deflated (method 8, what every zip
// reader and messenger inflates) or stored where deflate doesn't help (fonts,
// icon). The deflate stream comes from zopfli rather than zlib's level 9: it
// spends ~6 s searching for a shorter encoding of the same format, and the
// `.xdc` comes out 23 KB (3%) smaller. Entries carry a fixed date, so the same
// build gives the same file.
function xdc(fileName: string): PluginOption {
  let outDir = 'dist';
  return {
    name: 'xdc',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir;
    },
    async closeBundle() {
      const files: string[] = [];
      (function walk(dir: string) {
        for (const f of readdirSync(dir).sort()) {
          const path = join(dir, f);
          if (statSync(path).isDirectory()) walk(path);
          else files.push(path);
        }
      })(outDir);
      const DATE = 0x0021; // 1980-01-01, the earliest a zip can say.
      const local: Buffer[] = [];
      const central: Buffer[] = [];
      let offset = 0;
      for (const path of files) {
        const name = Buffer.from(relative(outDir, path).split('\\').join('/'));
        const data = readFileSync(path);
        const packed = Buffer.from(await new Promise<Uint8Array>((resolve, reject) =>
          deflate(data, { numiterations: 15 }, (err, out) => (err ? reject(err) : resolve(out)))));
        const stored = packed.length >= data.length;
        const body = stored ? data : packed;
        const header = Buffer.alloc(30);
        header.writeUInt32LE(0x04034b50, 0);
        header.writeUInt16LE(20, 4); // version needed: 2.0, plain deflate
        header.writeUInt16LE(stored ? 0 : 8, 8);
        header.writeUInt16LE(DATE, 12);
        header.writeUInt32LE(crc32(data), 14);
        header.writeUInt32LE(body.length, 18);
        header.writeUInt32LE(data.length, 22);
        header.writeUInt16LE(name.length, 26);
        const entry = Buffer.alloc(46);
        entry.writeUInt32LE(0x02014b50, 0);
        entry.writeUInt16LE(20, 4);
        entry.writeUInt16LE(20, 6);
        header.copy(entry, 8, 6, 30); // flags … name length
        entry.writeUInt32LE(offset, 42);
        local.push(header, name, body);
        central.push(entry, name);
        offset += header.length + name.length + body.length;
      }
      const directory = Buffer.concat(central);
      const end = Buffer.alloc(22);
      end.writeUInt32LE(0x06054b50, 0);
      end.writeUInt16LE(files.length, 8);
      end.writeUInt16LE(files.length, 10);
      end.writeUInt32LE(directory.length, 12);
      end.writeUInt32LE(offset, 16);
      mkdirSync('dist-release', { recursive: true });
      writeFileSync(join('dist-release', fileName), Buffer.concat([...local, directory, end]));
    },
  };
}

export default defineConfig({
  worker: {
    plugins: () => [thirdPartyLicenses({ emit: false })],
  },
  build: {
    // Conservative targets matching the messengers' embedded webviews. No
    // `es2020` next to them: it would lower every class field (ES2022) into
    // helper calls, 7 KB of Pele, where the browsers below run most of them as
    // they are (esbuild still lowers what one of them lacks).
    target: ['edge88', 'firefox78', 'chrome87', 'safari14'],
    // ~5 KB smaller gzipped than the default esbuild minifier, for a slower build.
    minify: 'terser',
    // KaTeX's smallest fonts would otherwise be inlined into the app's own
    // stylesheet as base64, and parsed on every start, math or not.
    assetsInlineLimit: (file) => (file.endsWith('.woff2') ? false : undefined),
  },
  resolve: {
    alias: {
      // See src/lang-javascript-lite.ts.
      '@codemirror/lang-javascript': fileURLToPath(new URL('./src/lang-javascript-lite.ts', import.meta.url)),
    },
  },
  plugins: [
    ...(process.env.ERUDA ? [eruda()] : []),
    katexFonts(),
    noCompletion(),
    pureCalls(),
    thirdPartyLicenses({ emit: true }),
    // Serve a single-peer mock webxdc.js during `vite` dev (serve:app), so the
    // app runs standalone in a browser without webxdc-dev. No-op for `build` —
    // the real webxdc.js comes from the messenger. See @webxdc/vite-plugins.
    mockWebxdc(),
    xdc('md-docs.xdc'),
  ],
});
