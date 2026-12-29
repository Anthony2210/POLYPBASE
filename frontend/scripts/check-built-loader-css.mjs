import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import postcss from 'postcss';

// Page loaders and the crash card left the global states sheet for their
// CSS Modules. Check the emitted cascade: every anchored source rule ships in
// the entry stylesheet with its layer, conditions and order, and the ties
// with the shared loader block resolve as they did from the global sheet.
const assets = join(import.meta.dirname, '..', 'dist', 'assets');
const sourceAnchor = /^:where\(\.root\)(\s*):global\((.*)\)$/s;
const normalizeQuery = (text) =>
  text
    .replace(/max-width\s*:\s*/g, 'width<=')
    .replace(/min-width\s*:\s*/g, 'width>=')
    .replace(/\s*([,:])\s*/g, '$1')
    .replace(/\s+/g, ' ');
const normalizeSelector = (text) =>
  text
    .replace(/::(before|after)\b/g, ':$1')
    .replace(/\s*([>,+])\s*/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+/g, ' ')
    .trimEnd();

function entries(text, asset) {
  const result = [];
  postcss.parse(text).walkRules((rule) => {
    const context = [];
    for (let parent = rule.parent; parent.type === 'atrule'; ) {
      context.unshift(`${parent.name} ${normalizeQuery(parent.params)}`);
      parent = parent.parent;
    }
    if (context.some((item) => item.startsWith('keyframes'))) return;
    for (const selector of rule.selectors)
      result.push({ selector, context, asset, rule });
  });
  return result;
}

const files = readdirSync(assets).filter((name) => name.endsWith('.css'));
const entryCss = files.filter((name) => /^index-.*\.css$/.test(name));
assert.equal(entryCss.length, 1, 'Expected one entry stylesheet');
const built = entries(readFileSync(join(assets, entryCss[0]), 'utf8'));

function compiledRoot(marker) {
  const entry = built.find(({ selector }) =>
    new RegExp(
      `^:where\\(\\._root_\\w+_\\d+\\)${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`,
    ).test(selector),
  );
  assert.ok(entry, `Missing compiled marker ${marker}`);
  return entry.selector.slice(0, -marker.length);
}

for (const [owner, marker] of [
  ['PageLoader', ' .page-loader-content'],
  ['ErrorBoundary', '.error-boundary-card'],
]) {
  const root = compiledRoot(marker);
  const source = readFileSync(
    new URL(`../src/components/${owner}.module.css`, import.meta.url),
    'utf8',
  );
  const expected = entries(source)
    .filter(({ selector }) => sourceAnchor.test(selector))
    .map(({ selector, context }) => {
      const [, space, inner] = selector.match(sourceAnchor);
      return [normalizeSelector(`${space ? ' ' : ''}${inner.trim()}`), context];
    });
  const actual = built
    .filter(({ selector }) => selector.startsWith(root))
    .map(({ selector, context }) => [
      normalizeSelector(selector.slice(root.length)),
      context,
    ]);
  assert.deepEqual(
    actual,
    expected,
    `${owner}: emitted selectors, layer, media or order`,
  );
}

const loaderRoot = compiledRoot(' .page-loader-content');
const index = (predicate, label) => {
  const found = built.findIndex(predicate);
  assert.ok(found >= 0, `Missing ${label}`);
  return found;
};
const block = index(
  ({ selector, context }) =>
    selector === '.loader-block' && context.join() === 'layer components',
  'the shared loader block',
);
const scanner = index(
  ({ selector }) => selector === `${loaderRoot} .loader-scanner`,
  'the scanner placeholder',
);
const summary = index(
  ({ selector, context }) =>
    selector === `${loaderRoot} .loader-summary>.loader-block` &&
    context.join() === 'layer components',
  'the summary block height',
);
const overview = index(
  ({ selector }) =>
    /^\._overview_\w+_\d+ \._summaryShape_\w+_\d+$/.test(selector),
  'the overview summary shape',
);
assert.ok(
  block < scanner,
  'Loader placeholders must follow the shared block they override',
);
assert.ok(
  summary < overview,
  'Overview loader shapes must follow the generic loader rules they override',
);
assert.ok(
  built.some(
    ({ selector, context }) =>
      selector === '.loader-block:after' &&
      context.join() ===
        'layer components,media (prefers-reduced-motion:reduce)',
  ),
  'The shared shimmer keeps its reduced-motion rule',
);

console.log(
  'Built CSS contains the scoped page loader and crash card rules in their original order.',
);
