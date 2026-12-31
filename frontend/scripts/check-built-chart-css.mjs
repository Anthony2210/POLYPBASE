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
          candidate
            .replace(/^:where\(\._root_[\w-]+\) ?/, '')
            .replace(/,\s*/g, ',') === selector,
      ) &&
      rule.declarations[property] === value,
  );
}

for (const [label, layer, selector, property, value] of [
  ['trend root grid', 'components', '.bio-trend', 'display', 'grid'],
  [
    'movement line',
    'components',
    '.bio-trend-event.is-historical_movement .bio-trend-event-line',
    'stroke',
    'var(--color-danger)',
  ],
  [
    'shared reading label stacking',
    'components',
    ':is(.bio-trend-tooltip,.probe-series-reading-label)',
    'z-index',
    'var(--z-popover)',
  ],
  [
    'zero-specificity series status',
    'components',
    ':where(.bio-trend-series-status)',
    'display',
    'inline-flex',
  ],
  [
    'trend phone canvas overflow',
    'responsive',
    '.bio-trend-canvas',
    'overflow-x',
    'hidden',
  ],
  [
    'probe canvas root',
    'components',
    '.probe-series-canvas',
    'position',
    'relative',
  ],
  [
    'probe swipe scrolling',
    'components',
    '.probe-series-svg',
    'touch-action',
    'pan-y',
  ],
  [
    'shared reading label placement',
    'components',
    ':is(.bio-trend-tooltip,.probe-series-reading-label)',
    'position',
    'fixed',
  ],
  [
    'zero-specificity probe state',
    'components',
    ':where(.probe-series-state)',
    'pointer-events',
    'none',
  ],
  [
    'zero-specificity probe status',
    'components',
    ':where(.probe-series-status)',
    'display',
    'flex',
  ],
  [
    'probe legend phone time',
    'responsive',
    '.probe-series-legend td time',
    'display',
    'block',
  ],
  [
    'probe palette first hue',
    'components',
    '.probe-series-1',
    '--series-color',
    '#2a78d6',
  ],
  [
    'probe palette repeated-hue marker',
    'components',
    '.probe-series-10',
    '--series-marker-fill',
    'var(--color-surface)',
  ],
  [
    'probe palette average hue',
    'components',
    '.probe-series-average',
    '--series-color',
    'var(--color-ink)',
  ],
  [
    'probe palette band',
    'components',
    '.probe-series-band',
    'fill',
    'var(--series-color)',
  ],
]) {
  assert.ok(
    hasBuiltRule(layer, selector, property, value),
    `Built CSS is missing the chart ${label} rule`,
  );
}

// The progress animation must name the keyframes the module emitted.
const progress = rules.find(
  (rule) =>
    rule.selectors.some((selector) =>
      selector.endsWith('.probe-series-progress.is-loading:after'),
    ) && rule.declarations.animation,
);
assert.ok(progress, 'Built CSS is missing the probe progress animation');
const animationName = progress.declarations.animation
  .split(/\s+/)
  .find((part) => part.includes('probe-series-progress'));
assert.ok(
  animationName &&
    cssFiles.some((filename) =>
      readFileSync(join(assets, filename), 'utf8').includes(
        `@keyframes ${animationName}`,
      ),
    ),
  'Built CSS progress animation does not match its keyframes',
);

console.log('Built CSS contains the scoped chart module rules.');
