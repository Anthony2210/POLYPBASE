import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import postcss from 'postcss';

const assets = new URL('../dist/assets/', import.meta.url);
const owners = new Map([
  ['CreateBoxPanel', '.create-box-panel'],
  ['StrainPicker', '.strain-picker'],
  ['CreatedBoxIdentifier', '.created-box-identifier'],
]);
const globalSelectors = new Set([
  '.create-box-modal',
  '.create-box-modal-content',
  '.lookup-panel:has(.create-box-form)',
  '.workspace-page:has(.create-box-form)',
]);
const hook = /\.(?:create-box-|strain-picker\b|created-box-identifier\b)/;
const root = /^:where\(\.[\w-]+\)/;
const sourceRoot = /^:where\(\.root\)(\s*):global\((.*)\)$/s;

function rules(source, asset) {
  const entries = [];
  postcss.parse(source).walkRules((rule) => {
    const context = {};
    for (
      let parent = rule.parent;
      parent.type === 'atrule';
      parent = parent.parent
    ) {
      context[parent.name] = parent.params;
    }
    for (const selector of rule.selectors)
      entries.push({ selector, context, asset, rule });
  });
  return entries;
}

// Lightning CSS compacts combinators, unquotes this attribute value, and
// rewrites the width syntax and spacing without changing the query.
function selectorKey(selector) {
  return selector
    .replace(/\s+/g, ' ')
    .replace(/\s*([>,])\s*/g, '$1')
    .replace(/\[aria-disabled="true"\]/g, '[aria-disabled=true]');
}

function queryKey(query = '') {
  return query
    .replace(/max-width\s*:\s*/g, 'width<=')
    .replace(/min-width\s*:\s*/g, 'width>=')
    .replace(/\s*([,:])\s*/g, '$1')
    .replace(/\s+/g, ' ');
}

function ruleKey(selector, context) {
  return [selectorKey(selector), context.layer, queryKey(context.media)];
}

const built = readdirSync(assets)
  .filter((name) => name.endsWith('.css'))
  .flatMap((name) => rules(readFileSync(new URL(name, assets), 'utf8'), name))
  .filter(({ selector }) => hook.test(selector));
const anchors = new Map();
const emitted = new Set();

for (const [owner, marker] of owners) {
  const markerRule = built.find(
    ({ selector }) =>
      root.test(selector) && selector.replace(root, '') === marker,
  );
  assert.ok(markerRule, `Missing compiled root for ${owner}`);
  assert.match(markerRule.asset, /^App-.*\.css$/);
  const [anchor] = markerRule.selector.match(root);
  anchors.set(owner, anchor);

  const css = readFileSync(
    new URL(`../src/components/${owner}.module.css`, import.meta.url),
    'utf8',
  );
  const expected = rules(css).map(({ selector, context }) => {
    const match = selector.match(sourceRoot);
    assert.ok(match, `${owner} selector has no module anchor: ${selector}`);
    return ruleKey(`${match[1] ? ' ' : ''}${match[2].trim()}`, context);
  });
  const actual = built.filter(({ selector }) => selector.startsWith(anchor));
  assert.deepEqual(
    actual.map(({ selector, context }) =>
      ruleKey(selector.slice(anchor.length), context),
    ),
    expected,
    `${owner}: scoped rules must retain their layer, media and order`,
  );
  for (const entry of actual) {
    assert.equal(entry.asset, markerRule.asset);
    emitted.add(entry);
  }
}

assert.equal(
  new Set(anchors.values()).size,
  owners.size,
  'Distinct module roots',
);
assert.deepEqual(
  built
    .filter((entry) => !emitted.has(entry))
    .map(({ selector, asset }) => {
      assert.match(asset, /^index-.*\.css$/);
      return selector;
    }),
  [...globalSelectors],
  'Only the modal shell and Pilotage composition remain global',
);

function expectDeclaration(owner, selector, prop, value) {
  assert.ok(
    built.some(
      (entry) =>
        entry.selector === `${anchors.get(owner)}${selector}` &&
        entry.rule.nodes.some(
          (node) => node.prop === prop && node.value === value,
        ),
    ),
    `Missing compiled ${prop}: ${value} on ${selector}`,
  );
}

expectDeclaration(
  'CreateBoxPanel',
  '.create-box-panel:not(.is-modal):has(.create-box-form)',
  'position',
  'fixed',
);
expectDeclaration(
  'CreateBoxPanel',
  ' .create-box-dna-field',
  'grid-area',
  'dna',
);
expectDeclaration(
  'StrainPicker',
  ' .strain-picker-option.is-selected',
  'background',
  'var(--color-primary-faint)',
);
expectDeclaration(
  'CreatedBoxIdentifier',
  ' .created-box-identifier-code.is-confirmed',
  'color',
  'var(--color-primary-hover)',
);

console.log(
  'Built CSS contains every scoped box creation selector in its original layer, media and owner order.',
);
