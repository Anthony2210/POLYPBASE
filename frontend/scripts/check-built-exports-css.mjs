import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import postcss from 'postcss';

const assets = join(import.meta.dirname, '..', 'dist', 'assets');
const rules = [];
for (const filename of readdirSync(assets).filter((name) =>
  name.endsWith('.css'),
)) {
  const css = postcss.parse(readFileSync(join(assets, filename), 'utf8'));
  css.walkRules((rule) => {
    const ancestors = [];
    for (let parent = rule.parent; parent; parent = parent.parent) {
      ancestors.push(parent);
    }
    rules.push({ filename, rule, ancestors });
  });
}

const frame = rules.find(({ rule }) =>
  /^:where\(\._root_\w+_\d+\):where\(\.export-page\)$/.test(rule.selector),
);
assert.ok(frame, 'Expected a compiled ExportsView root');
assert.match(frame.filename, /^ExportsView-.*\.css$/);
const anchor = frame.rule.selector.slice(0, -':where(.export-page)'.length);

for (const { filename, rule } of rules) {
  for (const selector of rule.selectors) {
    assert.doesNotMatch(selector, /\.admin-label-search\b/);
    const exportClasses = selector.match(/\.export-[\w-]+/g) ?? [];
    if (
      !exportClasses.some(
        (name) =>
          name !== '.export-period' && name !== '.export-period-separator',
      )
    ) {
      continue;
    }
    assert.ok(
      filename === frame.filename && selector.startsWith(anchor),
      `Exports-only selector emitted outside the lazy module: ${selector}`,
    );
  }
}

function expectRule(selector, layer, declarations, media) {
  const matches = rules.filter(
    ({ rule, ancestors }) =>
      rule.selectors.some((candidate) =>
        typeof selector === 'string'
          ? selector === candidate
          : selector.test(candidate),
      ) &&
      ancestors.some(
        (parent) => parent.name === 'layer' && parent.params === layer,
      ) &&
      ancestors.find((parent) => parent.name === 'media')?.params === media &&
      Object.entries(declarations).every(([prop, value]) =>
        rule.nodes.some((node) => node.prop === prop && node.value === value),
      ),
  );
  assert.equal(matches.length, 1, `Expected one ${layer} rule for ${selector}`);
}

expectRule(`${anchor}:where(.export-page)`, 'pages', { display: 'grid' });
expectRule(`${anchor} :where(.export-preview)`, 'components', {
  'min-width': '0',
});
expectRule(`${anchor} :where(.export-step-heading)`, 'components', {
  display: 'flex',
});
expectRule(`${anchor} .export-period-step .export-step-heading`, 'pages', {
  display: 'grid',
});
expectRule(
  `${anchor} .export-filter-options`,
  'pages',
  {
    'grid-template-columns': '1fr',
  },
  '(width<=759px)',
);
expectRule(`${anchor} .export-preview-picker-panel`, 'pages', {
  'z-index': 'var(--z-export-picker)',
});
expectRule(`${anchor} .export-chart-state.is-error`, 'pages', {
  color: 'var(--color-danger-hover)',
});
expectRule(/^:where\(\._field_\w+_\d+\)$/, 'pages', {
  display: 'grid',
  gap: 'var(--space-2)',
  'font-size': 'var(--font-size-ui-076)',
});

console.log(
  'Built CSS contains the scoped Exports rules and shared search label.',
);
