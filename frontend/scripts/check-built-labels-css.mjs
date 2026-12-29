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

// Check the emitted cascade, not just the selectors in the module source.
for (const [layer, selector, expected, condition] of [
  [
    'pages',
    /^:where\(\._root_\w+_\d+\):where\(\.labels-page\)$/,
    { display: 'grid' },
  ],
  [
    'pages',
    /^\.app-shell\.is-sidebar-collapsed :where\(\._root_\w+_\d+\)\.labels-page \.label-selection-dock$/,
    { left: 'var(--sidebar-collapsed-width)' },
  ],
  [
    'pages',
    /^\.app-shell\.is-tablet-rail :where\(\._root_\w+_\d+\)\.labels-page \.label-selection-dock$/,
    { left: 'var(--tablet-rail-width)' },
  ],
  [
    'pages',
    /^:where\(\._root_\w+_\d+\)\.labels-page \.label-filter-fields$/,
    { 'grid-template-columns': 'minmax(0,1fr)' },
    /^container filter-bar /,
  ],
  [
    'pages',
    /^:where\(\._dialog_\w+_\d+\) \.qr-label-modal-preview>\.qr-label-print-frame$/,
    { transform: 'translate(-50%,-50%)rotate(90deg)' },
    /^media screen$/,
  ],
  [
    'components',
    /^:where\(\._root_\w+_\d+\)\.qr-label$/,
    { display: 'grid', '--qr-label-image-size': '112px' },
  ],
  [
    'components',
    /^:where\(\._root_\w+_\d+\)\.qr-label--label \.qr-label__metadata small$/,
    { '-webkit-line-clamp': '3' },
  ],
  [
    'components',
    /^:where\(\._strain_\w+_\d+\)\.qr-label__strain$/,
    { 'font-style': 'normal' },
  ],
  [
    'components',
    /^:where\(\._root_\w+_\d+\)\.qr-label--trigger$/,
    { '--qr-label-image-size': '48px', width: '66px' },
    /^media .*760px.*1180px/,
  ],
  [
    'print',
    /^\.qr-label-print-sheet$/,
    { width: '41mm', height: '28mm' },
    /^media print$/,
  ],
  [
    'print',
    /^\.qr-label-print-sheet\.qr-label-print-svg$/,
    { padding: '0', 'object-fit': 'contain' },
    /^media print$/,
  ],
]) {
  const matches = rules.filter((rule) => {
    if (!rule.selectors.some((candidate) => selector.test(candidate)))
      return false;
    if (
      !Object.entries(expected).every(([prop, value]) =>
        rule.nodes.some(
          (node) =>
            node.prop === prop && node.value.replace(/\s/g, '') === value,
        ),
      )
    )
      return false;
    let scoped = !condition;
    for (let parent = rule.parent; parent; parent = parent.parent) {
      if (parent.name === 'layer') return scoped && parent.params === layer;
      if (condition?.test(`${parent.name} ${parent.params}`)) scoped = true;
    }
    return false;
  });
  assert.equal(
    matches.length,
    1,
    `Expected one ${layer} rule matching ${selector} with ${JSON.stringify(expected)}`,
  );
}

console.log(
  'Built CSS contains the scoped Labels, QR label and QR dialog rules and native print geometry.',
);
