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
    let layer = null;
    for (let node = rule.parent; node; node = node.parent) {
      if (node.type === 'atrule' && node.name === 'layer') {
        layer = node.params;
        break;
      }
    }
    rules.push({
      layer,
      selectors: rule.selectors,
      declarations: Object.fromEntries(
        rule.nodes
          ?.filter((node) => node.type === 'decl')
          .map((node) => [node.prop, node.value]) ?? [],
      ),
    });
  });
}

// Each module rule must keep its chart root anchor at zero specificity and
// stay in its layer; a dropped :global block would leave no emitted rule.
function hasBuiltRule(layer, selector, property, value) {
  return rules.some(
    (rule) =>
      rule.layer === layer &&
      rule.selectors.some(
        (candidate) =>
          /^:where\(\._root_[\w-]+\)/.test(candidate) &&
          candidate.replace(/^:where\(\._root_[\w-]+\) ?/, '') === selector,
      ) &&
      rule.declarations[property] === value,
  );
}

for (const [label, layer, selector, property, value] of [
  ['root grid', 'components', '.bio-trend', 'display', 'grid'],
  [
    'movement line',
    'components',
    '.bio-trend-event.is-historical_movement .bio-trend-event-line',
    'stroke',
    'var(--color-danger)',
  ],
  ['tooltip stacking', 'components', '.bio-trend-tooltip', 'z-index', '3'],
  [
    'zero-specificity series status',
    'components',
    ':where(.bio-trend-series-status)',
    'display',
    'inline-flex',
  ],
  [
    'phone canvas overflow',
    'responsive',
    '.bio-trend-canvas',
    'overflow-x',
    'hidden',
  ],
]) {
  assert.ok(
    hasBuiltRule(layer, selector, property, value),
    `Built CSS is missing the biological trend chart ${label} rule`,
  );
}

console.log('Built CSS contains the scoped chart module rules.');
