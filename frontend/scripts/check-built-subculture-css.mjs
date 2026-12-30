import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import postcss from 'postcss';

const assets = join(import.meta.dirname, '..', 'dist', 'assets');
const cssFiles = readdirSync(assets).filter((name) => name.endsWith('.css'));
assert.ok(cssFiles.length, 'Vite build did not emit any CSS assets');

const rules = [];
for (const filename of cssFiles) {
  const root = postcss.parse(readFileSync(join(assets, filename), 'utf8'), {
    from: filename,
  });
  root.walkRules((rule) => {
    rules.push({
      filename,
      selectors: rule.selectors,
      layer:
        rule.parent.name === 'media'
          ? rule.parent.parent.params
          : rule.parent.params,
      declarations: Object.fromEntries(
        rule.nodes
          ?.filter((node) => node.type === 'decl')
          .map((node) => [node.prop, node.value]) ?? [],
      ),
    });
  });
}

function hasBuiltDeclaration(localClass, globalClass, property, value) {
  return rules.some(
    ({ selectors, declarations }) =>
      selectors.some(
        (selector) =>
          selector.includes(localClass) && selector.includes(globalClass),
      ) && declarations[property] === value,
  );
}

for (const [label, localClass, globalClass, property, value] of [
  ['dialog width', '._dialog_', '.box-dialog', '--box-dialog-width', '620px'],
  [
    'backdrop overflow',
    '._backdrop_',
    '.quantitative-subculture-backdrop',
    'overflow',
    'hidden',
  ],
  [
    'dialog body scrolling',
    '._dialog_',
    '.quantitative-subculture-body',
    'overflow',
    'auto',
  ],
]) {
  assert.ok(
    hasBuiltDeclaration(localClass, globalClass, property, value),
    `Built CSS is missing the Subculture ${label} rule`,
  );
}

for (const [label, globalClass, property, value] of [
  ['QR hidden print sheet', '.utility-qr-physical', 'display', 'none'],
  ['QR selection wrapping', '.qr-label-selection-panel', 'flex-wrap', 'wrap'],
  [
    'QR modal action color',
    '.qr-label-modal-actions',
    'color',
    'var(--color-ink-soft)',
  ],
]) {
  assert.ok(
    hasBuiltDeclaration('._dialog_', globalClass, property, value),
    `Built CSS is missing the scoped QR ${label} rule`,
  );
}

function scopedDialogRule(selector, property, value) {
  const match = rules.findIndex(
    ({ filename, selectors, layer, declarations }) =>
      filename.startsWith('App-') &&
      layer === 'components' &&
      declarations[property] === value &&
      selectors.some((item) =>
        item
          .match(/^:where\(\._root_\w+_\d+\) ?(.*)$/)?.[1]
          .startsWith(selector),
      ),
  );
  assert.ok(match >= 0, `Missing ${selector} in the app components layer`);
  return match;
}

scopedDialogRule('.confirm-action-backdrop', 'background', '#ecf3f7d1');
scopedDialogRule('.tablet-scanner-modal-heading', 'min-height', '0');
scopedDialogRule('.box-lifecycle-form', 'display', 'grid');
scopedDialogRule('.qr-search-modal .scanner-preview', 'min-width', '0');
scopedDialogRule(':where(.move-form)', 'display', 'grid');

const shell = ':where(.history-modal,.subculture-modal,.move-modal';
const baseWidth = scopedDialogRule(shell, 'width', 'min(100%,960px)');
const compactWidth = scopedDialogRule(shell, 'width', 'min(760px,100%)');
const phoneWidth = scopedDialogRule(shell, 'width', '100%');
assert.ok(
  baseWidth < compactWidth && compactWidth < phoneWidth,
  'The shared dialog surface must precede its narrower widths',
);
const sharedButtonOrder = [
  '.subculture-actions button',
  '.box-dialog-actions button',
].map((selector) =>
  rules.findIndex(
    ({ filename, selectors, layer, declarations }) =>
      filename.startsWith('index-') &&
      layer === 'components' &&
      selectors.includes(selector) &&
      declarations['min-height'],
  ),
);
assert.ok(
  sharedButtonOrder[0] >= 0 && sharedButtonOrder[0] < sharedButtonOrder[1],
  'Box dialog buttons must win the source-order tie with subculture buttons',
);

console.log(
  'Built CSS contains the scoped dialog rules and retains their cascade order.',
);
