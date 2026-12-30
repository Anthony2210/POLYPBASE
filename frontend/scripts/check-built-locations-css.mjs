import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import postcss from 'postcss';

const assets = join(import.meta.dirname, '..', 'dist', 'assets');
const PHONE = '(width<=759px),(width<=900px) and (orientation:portrait)';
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

/** Returns the compiled `:where(.root)` anchor of a module's marker rule. */
function anchorOf(file, marker) {
  const match = rules.find(
    ({ filename, rule }) =>
      file.test(filename) &&
      rule.selectors.some((selector) =>
        new RegExp(`^:where\\(\\._root_\\w+_\\d+\\)${marker}$`).test(selector),
      ),
  );
  assert.ok(match, `Expected a compiled root for ${marker}`);
  return match.rule.selectors
    .find((selector) => selector.endsWith(marker))
    .slice(0, -marker.length);
}

const shared = anchorOf(/^LocationPage-.*\.css$/, '.zone-page');
const zones = anchorOf(/^ZonesView-.*\.css$/, ' .zone-species-directory');
const history = anchorOf(
  /^ZoneMovementHistory-.*\.css$/,
  '.zone-recent-movements',
);
const charts = anchorOf(/^ZonesView-.*\.css$/, '.zone-probe-range-popover');
const anchors = [shared, zones, history, charts];
assert.equal(new Set(anchors).size, anchors.length, 'Distinct module roots');

// Global location classes that stay outside the modules on purpose: the
// shared surface primitive and the responsive hero tracks.
const globalOwners = new Set(['.zone-page-section', '.zone-sheet-hero']);
for (const { filename, rule } of rules) {
  for (const selector of rule.selectors) {
    const classes = selector.match(/(?<![\w-])\.zone-[\w-]+/g) ?? [];
    if (classes.length === 0) continue;
    if (/^index-.*\.css$/.test(filename)) {
      assert.ok(
        classes.every((name) => globalOwners.has(name)),
        `Location selector left in the global stylesheet: ${selector}`,
      );
      continue;
    }
    assert.ok(
      /^(LocationPage|ZonesView|ZoneMovementHistory)-.*\.css$/.test(filename) &&
        anchors.some((anchor) => selector.startsWith(anchor)),
      `Location selector emitted outside its scoped module: ${selector}`,
    );
  }
}

function expectRule(selector, declarations, media, layer = 'pages') {
  const matches = rules.filter(
    ({ rule, ancestors }) =>
      rule.selectors.includes(selector) &&
      ancestors.some(
        (parent) => parent.name === 'layer' && parent.params === layer,
      ) &&
      ancestors.find((parent) => parent.name === 'media')?.params === media &&
      Object.entries(declarations).every(([prop, value]) =>
        rule.nodes.some((node) => node.prop === prop && node.value === value),
      ),
  );
  assert.equal(matches.length, 1, `Expected one ${layer} rule for ${selector}`);
  return matches[0].rule;
}

expectRule(`${shared}.zone-overview`, { display: 'grid' });
expectRule(`${shared} .zone-page-section`, {
  padding: 'var(--space-4)',
  background: 'var(--color-surface-translucent)',
});
expectRule(
  `${shared} .zone-page-section`,
  { padding: 'var(--space-3)' },
  PHONE,
);
expectRule(
  `${shared} .zone-sheet-hero .box-page-label`,
  { display: 'block' },
  PHONE,
);
// The entity header keeps the shared components layer under the frame root.
expectRule(
  `${shared} .entity-header`,
  { display: 'grid', padding: 'var(--space-5)' },
  undefined,
  'components',
);
expectRule(
  `${shared} .entity-header h2`,
  { 'font-size': '2.5rem' },
  undefined,
  'components',
);
expectRule(
  `${shared} .entity-header .box-page-label`,
  { 'margin-bottom': 'var(--space-1)' },
  undefined,
  'components',
);
assert.deepEqual(
  rules
    .filter(({ filename }) => /^index-.*\.css$/.test(filename))
    .flatMap(({ rule, ancestors }) =>
      rule.selectors.filter(
        (selector) =>
          /\.entity-header/.test(selector) &&
          !ancestors.some(
            (parent) =>
              parent.name === 'layer' && parent.params === 'responsive',
          ),
      ),
    ),
  [],
  'Only the phone and tablet entity header variants stay global',
);
expectRule(
  `${zones} .zone-directory-box-row`,
  {
    'grid-template-columns': 'minmax(0,1fr)',
  },
  '(width<=420px)',
);
expectRule(`${zones} .zone-probe-last-reading`, {
  'font-size': 'var(--font-size-relative-smaller)',
});
expectRule(`${history}.zone-recent-movements`, { gap: 'var(--space-2)' });
expectRule(`${history}.zone-recent-movements .zone-movement-row`, {
  'min-height': '50px',
});
expectRule(`${history} .zone-movement-flow-week`, {
  'font-size': 'var(--font-size-chart-axis)',
});
const identity = expectRule(`${history} .zone-movement-identity`, {
  'min-height': '42px',
});
assert.ok(
  !identity.nodes.some((node) => node.prop === 'gap'),
  'Shared box identity rows keep their global gap',
);
expectRule(`${charts}.zone-probe-range-popover`, { width: '288px' });
expectRule(`${charts} .zone-probe-range-form .inline-error`, { margin: '0' });
expectRule(`${charts} .zone-probe-period-option`, {
  'border-radius': 'var(--radius-xs)',
});
expectRule(
  `${charts} .probe-series-svg`,
  {
    'scroll-margin-bottom': 'var(--phone-nav-clearance,0px)',
  },
  PHONE,
);

// The overrides of the shared section rule rely on LocationPage loading first.
let preloads = 0;
for (const filename of readdirSync(assets).filter((name) =>
  name.endsWith('.js'),
)) {
  const source = readFileSync(join(assets, filename), 'utf8');
  const table = source.match(/m\.f\|\|\(m\.f=(\[[^\]]*\])/);
  if (!table) continue;
  const files = JSON.parse(table[1]);
  for (const [, list] of source.matchAll(/__vite__mapDeps\(\[([\d,]*)\]\)/g)) {
    const css = list
      .split(',')
      .map((index) => files[Number(index)])
      .filter((file) => file.endsWith('.css'));
    const sharedIndex = css.findIndex((file) =>
      /\/LocationPage-[^/]*\.css$/.test(file),
    );
    for (const [index, file] of css.entries()) {
      if (!/\/(ZonesView|ZoneMovementHistory|LocationsDirectory)-/.test(file))
        continue;
      preloads += 1;
      assert.ok(
        sharedIndex >= 0 && sharedIndex < index,
        `${file} must load after the shared location styles`,
      );
    }
  }
}

assert.ok(preloads >= 3, 'Expected location page preloads');

console.log('Built CSS contains the scoped location page rules.');
