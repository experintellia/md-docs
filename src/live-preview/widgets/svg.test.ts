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
