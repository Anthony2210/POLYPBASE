import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import postcss from 'postcss';

const assets = join(import.meta.dirname, '..', 'dist', 'assets');
const rules = [];
for (const filename of readdirSync(assets).filter((name) =>
  name.endsWith('.css'),
)) {
  postcss
    .parse(readFileSync(join(assets, filename), 'utf8'), { from: filename })
    .walkRules((rule) => rules.push(rule));
}

// A bare :global block can vanish during bundling. Check emitted selectors,
// including the zero-specificity anchors and the print layer's override.
for (const [layer, selector, property, value, container] of [
  ['pages', /^:where\(\._root_\w+_\d+\)\.overview-page$/, 'display', 'grid'],
  [
    'pages',
    /^:where\(\._root_\w+_\d+\) :where\(\.overview-summary-actions button,\s*\.overview-box-summary\)\.is-missed$/,
    '--status-color',
    'var(--color-danger)',
  ],
  [
    'pages',
    /^:where\(\._root_\w+_\d+\) :where\(\.overview-summary-actions button,\s*\.overview-box-summary\)\.is-to-record$/,
    '--status-color',
    'var(--color-warning)',
  ],
  [
    'pages',
    /^:where\(\._root_\w+_\d+\)\.overview-filters$/,
    'container',
    'overview-filters/inline-size',
  ],
  [
    'pages',
    /^:where\(\._root_\w+_\d+\) \.overview-filter-fields$/,
    'grid-template-columns',
    'minmax(0,1fr)',
    'overview-filters',
  ],
  ['pages', /^\._heading_\w+_\d+$/, 'grid-column', '1/-1'],
  ['pages', /^\._count_\w+_\d+$/, 'font-variant-numeric', 'tabular-nums'],
  ['pages', /^\._chartError_\w+_\d+$/, 'position', 'absolute'],
  [
    'pages',
    /^\._fitContent_\w+_\d+\.bio-trend\.is-compact$/,
    'min-height',
    '0',
  ],
  [
    'pages',
    /^\._compactLink_\w+_\d+\.inventory-box-link$/,
    'line-height',
    'var(--line-height-single)',
  ],
  ['pages', /^\._sheet_\w+_\d+$/, 'display', 'none'],
  ['print', /^\.overview-print-plan$/, 'display', 'block'],
]) {
  const matches = rules.filter((rule) => {
    if (!rule.selectors.some((candidate) => selector.test(candidate)))
      return false;
    if (
      !rule.nodes.some(
        (node) =>
          node.prop === property && node.value.replace(/\s/g, '') === value,
      )
    )
      return false;
    if (
      container &&
      (rule.parent.name !== 'container' ||
        !rule.parent.params.startsWith(`${container} (`))
    )
      return false;
    let ancestor = rule.parent;
    while (ancestor && ancestor.name !== 'layer') ancestor = ancestor.parent;
    return ancestor?.params === layer;
  });
  assert.equal(
    matches.length,
    1,
    `Expected one ${layer} rule matching ${selector} with ${property}: ${value}`,
  );
}

console.log('Built CSS contains the scoped Overview rules and print override.');
