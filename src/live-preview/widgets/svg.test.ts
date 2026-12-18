import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

GlobalRegistrator.register();
const { sanitizeSvg } = await import('./svg.ts');
after(() => GlobalRegistrator.unregister());

// Each level holds ten <use> of the one below: `levels` deep draws 10^levels shapes.
function useBomb(levels: number): string {
  let defs = '<g id="a0"><rect width="1" height="1"/></g>';
  for (let i = 1; i <= levels; i++) {
    defs += `<g id="a${i}">${`<use href="#a${i - 1}"/>`.repeat(10)}</g>`;
  }
  return `<svg width="40" height="30"><defs>${defs}</defs><use href="#a${levels}"/></svg>`;
}

test('a drawing that reuses a shape through <use> is kept', () => {
  const svg = sanitizeSvg(useBomb(2));
  assert.ok(svg?.includes('<use'), `kept: ${svg}`);
});

test('nested <use> that would draw a million shapes is refused', () => {
  assert.equal(sanitizeSvg(useBomb(6)), null);
});

test('a <use> cycle is refused, not followed forever', () => {
  assert.equal(
    sanitizeSvg('<svg><g id="a"><use href="#b"/></g><g id="b"><use href="#a"/></g></svg>'),
    null,
  );
});

test('a <use> of a missing id is harmless and kept', () => {
  assert.ok(sanitizeSvg('<svg><use href="#nope"/></svg>')?.includes('<use'));
});

test('a marker drawn at thousands of vertices counts once per vertex', () => {
  // A marker's contents are drawn at every vertex of every path that uses it:
  // 3,000 vertices of a 100-shape marker is 300,000 shapes, in a few KB.
  const shapes = '<rect width="1" height="1"/>'.repeat(100);
  const d = `M0 0${' 1 1'.repeat(3000)}`;
  assert.equal(
    sanitizeSvg(`<svg><defs><marker id="m">${shapes}</marker></defs><path d="${d}" marker-mid="url(#m)"/></svg>`),
    null,
  );
});

test('arrowheads on a few lines are kept', () => {
  const svg = sanitizeSvg(
    '<svg><defs><marker id="arrow"><path d="M0 0 L10 5 L0 10 z"/></marker></defs>'
    + '<line x1="0" y1="0" x2="50" y2="50" marker-end="url(#arrow)"/>'
    + '<path d="M0 0 L10 10 L20 0" style="marker-end: url(#arrow)"/></svg>',
  );
  assert.ok(svg?.includes('marker'), `kept: ${svg}`);
});

test('a <use> inside a gradient, mask or pattern reference counts its copies too', () => {
  const big = '<rect width="1" height="1"/>'.repeat(100);
  const users = '<rect width="1" height="1" fill="url(#p)"/>'.repeat(200);
  assert.equal(sanitizeSvg(`<svg><defs><pattern id="p">${big}</pattern></defs>${users}</svg>`), null);
});

test('SMIL animation of how a shape looks is kept', () => {
  const svg = sanitizeSvg(
    '<svg><rect width="9" height="9">'
    + '<animate attributeName="opacity" values="0;1" dur="1s" fill="freeze"/>'
    + '<animateTransform attributeName="transform" type="rotate" from="0" to="360" dur="2s" repeatCount="indefinite"/>'
    + '<set attributeName="fill" to="#f00" begin="1s"/>'
    + '</rect><circle r="2"><animateMotion path="M0 0 L9 9" dur="1s"/></circle></svg>',
  );
  for (const kept of ['<animate ', 'attributeName="opacity"', '<animateTransform', 'attributeName="transform"', '<set ', 'attributeName="fill"', '<animateMotion', 'path="M0 0 L9 9"']) {
    assert.ok(svg?.includes(kept), `${kept} kept: ${svg}`);
  }
});

test('an animation of a link, a reference or a style is dropped, the drawing kept', () => {
  for (const name of ['href', 'xlink:href', 'style', 'class', 'onclick', 'HREF', 'd', 'points', 'stdDeviation']) {
    const svg = sanitizeSvg(`<svg><a><set attributeName="${name}" to="javascript:alert(1)"/><rect width="9" height="9"/></a></svg>`);
    assert.ok(svg !== null && svg.includes('<rect'), `${name}: ${svg}`);
    assert.ok(!svg.includes('<set') && !svg.includes('javascript'), `${name} dropped: ${svg}`);
  }
});

test('an animation of the drawing\'s own size or place is dropped: the text below would jump', () => {
  for (const name of ['width', 'height', 'x', 'y']) {
    const svg = sanitizeSvg(`<svg id="s" height="50"><animate attributeName="${name}" values="50;300" dur="1s"/><g><animate href="#s" attributeName="${name}" values="50;300" dur="1s"/></g><rect height="9"><animate attributeName="${name}" values="9;30" dur="1s"/></rect></svg>`);
    assert.equal(svg?.match(/<animate /g)?.length, 1, `${name}: only the rect's is kept: ${svg}`);
  }
});

test('past 100 animations the drawing is kept still: each one costs every frame', () => {
  const rects = (n: number) => '<rect width="1" height="1"><animate attributeName="x" values="0;9" dur="1s" repeatCount="indefinite"/></rect>'.repeat(n);
  assert.equal(sanitizeSvg(`<svg>${rects(100)}</svg>`)?.match(/<animate /g)?.length, 100);
  const still = sanitizeSvg(`<svg>${rects(101)}</svg>`);
  assert.equal(still?.match(/<rect /g)?.length, 101);
  assert.ok(still !== null && !still.includes('<animate'), 'no animation left');
});

test('animateMotion along a path of thousands of points is dropped', () => {
  const d = `M0 0${' L1 1'.repeat(3000)}`;
  const svg = sanitizeSvg(`<svg><circle r="2"><animateMotion path="${d}" dur="1s"/></circle></svg>`);
  assert.ok(svg?.includes('<circle') && !svg.includes('animateMotion'), `${svg?.slice(0, 200)}`);
});

test('an animated value that fetches is dropped', () => {
  const svg = sanitizeSvg('<svg><rect width="9" height="9"><animate attributeName="fill" values="url(http://evil.test/a#b);red" dur="1s"/></rect></svg>');
  assert.ok(svg !== null && !svg.includes('evil'), `${svg}`);
});

test('animateMotion follows only its own path, never a referenced one', () => {
  const svg = sanitizeSvg('<svg><path id="p" d="M0 0 L9 9"/><circle r="2"><animateMotion dur="1s"><mpath href="#p"/></animateMotion></circle></svg>');
  assert.ok(svg !== null && !svg.includes('mpath'), `${svg}`);
});
