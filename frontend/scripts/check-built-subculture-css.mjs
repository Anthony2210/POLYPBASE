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
      selectors: rule.selectors,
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
  [
    'QR selection wrapping',
    '.qr-label-selection-panel',
    'flex-wrap',
    'wrap',
  ],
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

console.log('Built CSS contains the scoped Subculture and QR dialog rules.');
