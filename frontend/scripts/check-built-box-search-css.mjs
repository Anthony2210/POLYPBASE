import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import postcss from 'postcss';

const assets = new URL('../dist/assets/', import.meta.url);
const files = (await readdir(assets)).filter((name) => name.endsWith('.css'));
const sheets = await Promise.all(
  files.map(async (name) => ({
    name,
    css: await readFile(new URL(name, assets), 'utf8'),
  })),
);
const css = sheets.map((sheet) => sheet.css).join('\n');

assert(
  /\.box-search-controls\s*\{[^}]*display:\s*flex\b/.test(css),
  'Built CSS is missing the box search controls layout',
);
assert(
  /\[data-box-status\][^{}]*\{[^}]*border-inline-start:[^}]*var\(--search-box-state\b/.test(
    css,
  ),
  'Built CSS is missing the box search result status band',
);
for (const status of ['active', 'pending_review', 'inactive']) {
  assert(
    new RegExp(
      `\\[data-box-status=["']?${status}["']?\\]\\s*\\{[^}]*--search-box-state:`,
    ).test(css),
    `Built CSS is missing the status band color for ${status}`,
  );
}
const owners = [
  ['App', '.pilotage-page-heading', 'src'],
  ['PilotageView', '.pilotage-flow'],
  ['SearchField', '.search-field'],
  ['BoxSearchResults', '.suggestion-panel'],
  ['LookupList', ' .recent-strip'],
  ['RecentAccessList', '.recent-panel'],
  ['TabletQrScanner', '.tablet-scanner-panel'],
  // Former global sheet: it keeps its components and responsive layers.
  [
    'QrSearchModal',
    ' .qr-search-modal',
    'src/components',
    ['components', 'responsive'],
  ],
];
const anchor = /^:where\(\.[\w-]+\)/;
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
    .replace(/\[data-box-status="([\w]+)"\]/g, '[data-box-status=$1]')
    .replace(/\s*([>,])\s*/g, '$1')
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s+/g, ' ')
    .trimEnd();

function entries(text, asset, layers = ['pages']) {
  const result = [];
  postcss.parse(text).walkRules((rule) => {
    const context = [];
    for (
      let parent = rule.parent;
      parent.type === 'atrule';
      parent = parent.parent
    ) {
      context.unshift([parent.name, normalizeQuery(parent.params)]);
    }
    if (
      !context.some(
        ([name, value]) => name === 'layer' && layers.includes(value),
      )
    )
      return;
    for (const selector of rule.selectors)
      result.push({ selector, context, asset, rule });
  });
  return result;
}

const built = sheets.flatMap(({ name, css: text }) => entries(text, name));
const compiledRoots = new Map();
const order = (selector, declaration) =>
  built.findIndex(
    (entry) =>
      entry.selector === selector &&
      (!declaration || entry.rule.nodes.some(declaration)),
  );

for (const [
  owner,
  marker,
  directory = 'src/components',
  layers = ['pages'],
] of owners) {
  const rules = sheets.flatMap(({ name, css: text }) =>
    entries(text, name, layers),
  );
  const entry = rules.find(
    ({ selector }) =>
      anchor.test(selector) && selector.replace(anchor, '') === marker,
  );
  assert.ok(entry, `Missing compiled marker for ${owner}`);
  const [root] = entry.selector.match(anchor);
  compiledRoots.set(owner, root);
  const source = await readFile(
    new URL(`../${directory}/${owner}.module.css`, import.meta.url),
    'utf8',
  );
  const expected = entries(source, undefined, layers)
    .filter(({ context }) => !context.some(([name]) => name === 'keyframes'))
    .map(({ selector, context }) => {
      const scope = selector.match(sourceAnchor);
      if (owner === 'SearchField' && selector.startsWith(':global(')) {
        const globalSelector = normalizeSelector(selector.slice(8, -1).trim());
        assert.ok(
          rules.some(
            (entry) =>
              normalizeSelector(entry.selector) === globalSelector &&
              JSON.stringify(entry.context) === JSON.stringify(context) &&
              /^App-.*\.css$/.test(entry.asset),
          ),
          `${owner}: missing built shared control selector ${globalSelector}`,
        );
        return null;
      }
      assert.ok(scope, `${owner}: missing module anchor: ${selector}`);
      return [
        normalizeSelector(`${scope[1] ? ' ' : ''}${scope[2].trim()}`),
        context,
      ];
    })
    .filter(Boolean);
  const actual = rules.filter(({ selector }) => selector.startsWith(root));
  assert.ok(
    actual.every(({ asset }) => /^App-.*\.css$/.test(asset)),
    `${owner} must ship with the App`,
  );
  assert.deepEqual(
    actual.map(({ selector, context }) => [
      normalizeSelector(selector.slice(root.length)),
      context,
    ]),
    expected,
    `${owner}: emitted selectors, layer, media or order`,
  );
}
assert.equal(new Set(compiledRoots.values()).size, owners.length);

const sharedRow = `${compiledRoots.get('LookupList')} .recent-strip button`;
const recentRow = `${compiledRoots.get('RecentAccessList')} .recent-strip button`;
const recentOrder = order(recentRow);
assert.ok(
  order(sharedRow) >= 0 && order(sharedRow) < recentOrder,
  'Recent button background overrides its shared default',
);
const resultsRoot = compiledRoots.get('BoxSearchResults');
const resultsRow = `${resultsRoot} .suggestion-row`;
const phoneRow = `${resultsRoot}.suggestion-panel.is-phone .suggestion-row`;
const statusRow = `${resultsRoot} .suggestion-row[data-box-status]`;
assert.ok(
  order(resultsRow) >= 0 && order(resultsRow) < order(phoneRow),
  'Phone result rows must follow their base layout',
);
const deckRow = `${resultsRoot}.pilotage-search-surface .suggestion-row`;
assert.ok(
  order(deckRow) >= 0 && order(deckRow) < order(statusRow),
  'Status bands must follow the equal-specificity deck border defaults',
);

const scanLine = `${compiledRoots.get('TabletQrScanner')}.tablet-scanner-panel.is-scanning .scanner-preview:after`;
const animation = built
  .find(({ selector }) => normalizeSelector(selector) === scanLine)
  ?.rule.nodes.find(({ prop }) => prop === 'animation');
assert.ok(animation, 'Missing scanner animation');
const animationName = animation.value.match(/\b_?scanner-sweep[\w-]*\b/)?.[0];
assert.ok(
  animationName && css.includes(`@keyframes ${animationName}`),
  'Scanner animation must reference emitted keyframes',
);
assert.ok(
  order(
    scanLine,
    ({ prop, value }) => prop === 'animation' && value === 'none',
  ) > order(scanLine),
  'Reduced motion must take precedence',
);

console.log(
  'Built CSS includes scoped home and lookup rules, controls and status bands.',
);
