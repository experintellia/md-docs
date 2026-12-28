import { syntaxTree } from '@codemirror/language';
import { type EditorState, StateField, type Text } from '@codemirror/state';
import type { SyntaxNodeLike } from './decorations.ts';

/** The destination of each `[label]: url` line, by its normalized label. */
export type LinkDefs = ReadonlyMap<string, string>;

// A label matches whatever its case and its white space, as in CommonMark.
// Lowered and then raised: `ẞ` and `ss` only meet that way.
const normalize = (label: string): string => label.trim().replace(/\s+/g, ' ').toLowerCase().toUpperCase();

/** `<url>` without the angle brackets that delimit it. */
export const unwrapUrl = (url: string): string => (url.startsWith('<') && url.endsWith('>') ? url.slice(1, -1) : url);

// The blocks a definition can sit in. Nothing else is walked into, so this
// reads one node per paragraph, not the text's markup.
const CONTAINER = /^(?:Document|Blockquote|BulletList|OrderedList|ListItem)$/;

function findLinkDefs(state: EditorState): LinkDefs {
  const defs = new Map<string, string>();
  syntaxTree(state).iterate({
    enter: (n) => {
      if (n.name !== 'LinkReference') return CONTAINER.test(n.name);
      const label = n.node.getChild('LinkLabel');
      const url = n.node.getChild('URL');
      if (label && url) {
        const key = normalize(state.doc.sliceString(label.from + 1, label.to - 1));
        // The first one counts, if a label is defined twice.
        if (!defs.has(key)) defs.set(key, unwrapUrl(state.doc.sliceString(url.from, url.to)));
      }
      return false;
    },
  });
  return defs;
}

export function sameLinkDefs(a: LinkDefs, b: LinkDefs): boolean {
  return a === b || (a.size === b.size && [...a].every(([label, url]) => b.get(label) === url));
}

/** The current tree's definitions: the same map for as long as they stay the same. */
export const linkDefsField = StateField.define<LinkDefs>({
  create: findLinkDefs,
  update: (value, tr) => {
    if (syntaxTree(tr.state) === syntaxTree(tr.startState)) return value;
    const found = findLinkDefs(tr.state);
    return sameLinkDefs(value, found) ? value : found;
  },
});

/** From the field, or worked out on the spot where it is not installed (a bare
 *  state, as in the unit tests). */
export function linkDefs(state: EditorState): LinkDefs {
  return state.field(linkDefsField, false) ?? findLinkDefs(state);
}

/**
 * What a `Link` or `Image` node is. The parser makes one of anything in square
 * brackets, `matrix[i]` included, without asking for a definition: `plain` says
 * it is only text, to be shown as typed. `bare` says that it has a destination
 * and no text (`[](url)`), so the destination is all there is to show.
 */
export interface LinkInfo {
  plain: boolean;
  bare: boolean;
  url: string;
}

export function linkInfo(link: SyntaxNodeLike, doc: Text, defs: LinkDefs): LinkInfo {
  // `[`, `]`, and for `[text](url)` also `(` and `)`.
  const marks = link.getChildren('LinkMark');
  const open = marks[0]?.to ?? link.from;
  const close = marks[1]?.from ?? link.to;
  if (marks.length > 2) {
    // The destination is the URL after the `(`. Direct children only: in
    // `[![alt](img)](href)` the image's own is a grandchild. And GFM reads
    // text shaped like an address (`[www.a.com](https://b.com)`) as a URL too.
    const dest = link.getChildren('URL').find((url) => url.from >= marks[2]!.to);
    const bare = !doc.sliceString(open, close).trim();
    return { plain: bare && !dest, bare, url: dest ? unwrapUrl(doc.sliceString(dest.from, dest.to)) : '' };
  }
  // `[text][label]`, or `[label][]` and `[label]`, whose text is the label.
  // CommonMark's limit of 999 characters also bounds what is copied out here.
  const label = link.getChild('LinkLabel');
  const [from, to] = label && label.to - label.from > 2 ? [label.from + 1, label.to - 1] : [open, close];
  const url = to - from > 999 ? undefined : defs.get(normalize(doc.sliceString(from, to)));
  return { plain: url === undefined, bare: false, url: url ?? '' };
}
