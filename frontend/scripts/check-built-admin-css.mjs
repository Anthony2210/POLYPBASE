import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import postcss from 'postcss';

const assets = new URL('../dist/assets/', import.meta.url);
const files = readdirSync(assets);
const speciesOwners = [
  ['SpeciesStrainsAdminSection', '.species-admin-section'],
  ['SpeciesFeedback', '.species-admin-notice'],
  ['SpeciesPageView', '.species-page'],
  ['SpeciesStrainsPanel', '.species-strains-panel'],
  ['SpeciesDialog', '.species-form-dialog'],
  ['SpeciesFormDialog', ' .species-name-row'],
  ['AdminSection', '.admin-section'],
];
const locationAndExchangeOwners = [
  ['LabConfigurationAdminSection', '.lab-configuration', 'AdminView'],
  [
    'LabConfigurationAdminSection',
    ' .lab-location-delete-error',
    'AdminView',
    'pages',
    'deleteDialog',
  ],
  ['AdminForm', '.lab-location-modal', 'AdminView'],
  ['sharing/InstitutionalExchangesPage', ' .exchange-list', 'AdminView'],
  [
    'sharing/InstitutionalExchangesPage',
    ' .exchange-facts',
    'AdminView',
    'pages',
    'detail',
  ],
  ['sharing/ExchangeFormPreview', '.sharing-actions', 'AdminView'],
];
const owners = [
  ['AdminView', '.admin-panel', 'AdminView'],
  ['MemberTable', '.member-table-shell', 'AdminView'],
  ['AccountInvitationsPanel', '.account-invitations', 'AdminView'],
  ['AdminActionPanel', '.admin-action-backdrop', 'AdminView'],
  ['AdminAuditSection', '.admin-audit-page', 'AdminView'],
  ['AuditJournalView', ' .admin-audit-page-body', 'App'],
  ['JournalRow', '.admin-audit-entry', 'App'],
  ['BoxInventoryAdminSection', ' .inventory-filters-with-count', 'AdminView'],
  [
    'BoxInventoryBatchModal',
    '.box-inventory-batch-modal',
    'AdminView',
    'components',
  ],
  ['BoxInventorySuggestion', '.box-inventory-suggestion', 'AdminView'],
  [
    'BoxInventorySuggestion',
    '.box-inventory-suggestion-popover',
    'AdminView',
    'components',
    'popover',
  ],
  ['App', '.admin-page-heading', 'App'],
  ...speciesOwners,
  ...locationAndExchangeOwners,
];
const builtRoot = /^:where\(\.[\w-]+\)/;
const dead =
  /\.(?:admin-audit-(?:load-more|filter-bar|date-filter|target|pagination(?:-error)?)|box-inventory-summary|zone-occupancy|lab-location-action|species-final-heading\s+h3|strain-country-link)(?![\w-])/;

function entries(source, asset) {
  const result = [];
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
      result.push({ selector, context, asset, rule });
  });
  return result;
}

const normalizeQuery = (query) =>
  query
    .replace(/max-width\s*:\s*/g, 'width<=')
    .replace(/min-width\s*:\s*/g, 'width>=')
    .replace(/\s+/g, '');

// Compare selectors and query contexts after Lightning CSS's syntax-only rewrites.
const normalizeSelector = (selector) =>
  selector
    .replace(/\s+/g, ' ')
    .replace(/\s*([>,+])\s*/g, '$1')
    .replace(/\( | \)/g, (pair) => pair.trim())
    .replace(/\[([\w-]+)="([\w-]+)"\]/g, '[$1=$2]')
    .replace(/::(before|after)\b/g, ':$1');

function key(selector, { layer, media = '', container = '', supports = '' }) {
  return [
    normalizeSelector(selector),
    layer,
    normalizeQuery(media),
    normalizeQuery(container),
    normalizeQuery(supports),
  ];
}

const built = files
  .filter((file) => file.endsWith('.css'))
  .flatMap((file) =>
    entries(readFileSync(new URL(file, assets), 'utf8'), file),
  );
const anchors = new Map();
const emitted = new Map();
const selectorsRequiringAnchors = new Set();
for (const [module, marker, chunk, layer = 'pages', local = 'root'] of owners) {
  const owner = local === 'root' ? module : `${module}:${local}`;
  const sourceRoot = new RegExp(
    `^:where\\(\\.${local}\\)(\\s*):global\\((.*)\\)$`,
    's',
  );
  const anchorRule = built.find(
    ({ selector, context }) =>
      context.layer === layer &&
      builtRoot.test(selector) &&
      selector.replace(builtRoot, '') === marker,
  );
  assert.ok(anchorRule, `Missing emitted anchor for ${owner}`);
  if (chunk) assert.match(anchorRule.asset, new RegExp(`^${chunk}-.*\\.css$`));
  const [anchor] = anchorRule.selector.match(builtRoot);
  anchors.set(owner, anchor);
  const sourcePath = module === 'App' ? 'App' : `components/${module}`;
  const source = readFileSync(
    new URL(`../src/${sourcePath}.module.css`, import.meta.url),
    'utf8',
  );
  const otherAnchors = owners
    .filter(
      ([name, , , , sibling = 'root']) => name === module && sibling !== local,
    )
    .map(([, , , , sibling = 'root']) => `:where(.${sibling})`);
  const expected = entries(source)
    .filter(
      ({ selector, context }) =>
        context.layer === layer &&
        !context.keyframes &&
        !otherAnchors.some((prefix) => selector.startsWith(prefix)),
    )
    .map(({ selector, context }) => {
      const match = selector.match(sourceRoot);
      assert.ok(match, `${owner} selector has no module anchor: ${selector}`);
      return key(`${match[1] ? ' ' : ''}${match[2].trim()}`, context);
    })
    // Lightning CSS merges adjacent blocks with the same selector and context.
    .filter(
      (entry, index, list) =>
        JSON.stringify(entry) !== JSON.stringify(list[index - 1]),
    );
  if (!chunk || locationAndExchangeOwners.some(([name]) => name === module)) {
    for (const [selector] of expected)
      selectorsRequiringAnchors.add(selector.trim());
  }
  const actual = built.filter(({ selector }) => selector.startsWith(anchor));
  assert.deepEqual(
    actual.map(({ selector, context }) =>
      key(selector.slice(anchor.length), context),
    ),
    expected,
    `${owner}: scoped rules must retain their layer, media and order`,
  );
  assert.ok(
    actual.every(({ asset }) => asset === anchorRule.asset),
    `${owner} must have one CSS asset`,
  );
  emitted.set(owner, actual);
}
assert.equal(
  new Set(anchors.values()).size,
  owners.length,
  'Distinct owner anchors',
);
assert.ok(
  !built.some(({ selector }) => dead.test(selector)),
  'Dead rules must not be emitted',
);
assert.deepEqual(
  built
    .filter(({ selector }) =>
      selectorsRequiringAnchors.has(normalizeSelector(selector)),
    )
    .map(({ selector, asset }) => `${asset}: ${selector}`),
  [],
  'Migrated selectors must not be emitted without an owner anchor',
);

function expectDeclaration(owner, selector, prop, value) {
  const match = emitted
    .get(owner)
    .find(
      (entry) =>
        key(
          entry.selector.slice(anchors.get(owner).length),
          entry.context,
        )[0] === key(selector, entry.context)[0] &&
        entry.rule.nodes.some(
          (node) => node.prop === prop && node.value === value,
        ),
    );
  assert.ok(match, `Missing compiled ${prop}: ${value} on ${selector}`);
  return built.indexOf(match);
}

expectDeclaration(
  'AdminActionPanel',
  '.admin-action-backdrop',
  'z-index',
  'var(--z-admin-action-panel)',
);
expectDeclaration(
  'JournalRow',
  ' .admin-audit-row.is-personal',
  'grid-template-columns',
  '56px minmax(0,1fr) auto',
);
expectDeclaration(
  'AuditJournalView',
  ' .admin-audit-page-body',
  'background',
  'var(--color-surface)',
);
const inactiveHover = expectDeclaration(
  'MemberTable',
  ' .member-table tbody tr:hover',
  'background',
  'var(--color-primary-faint)',
);
const feedback = expectDeclaration(
  'MemberTable',
  ' .member-table tbody tr.is-updated-positive',
  'background',
  'var(--color-success-soft)',
);
assert.ok(
  inactiveHover < feedback,
  'Member feedback must win over the hover background',
);

const sharedSource = readFileSync(
  new URL('../src/styles/components/inventory-table.css', import.meta.url),
  'utf8',
);
const sharedExpected = entries(sharedSource).map(({ selector }) =>
  key(selector, { layer: 'pages' }),
);
const sharedKeys = new Set(
  sharedExpected.map((entry) => JSON.stringify(entry)),
);
const shared = built.filter(({ selector, context }) =>
  sharedKeys.has(JSON.stringify(key(selector, context))),
);
assert.deepEqual(
  shared.map(({ selector, context }) => key(selector, context)),
  sharedExpected,
  'Shared inventory selectors must retain their layer and order',
);
assert.ok(
  shared.every(({ asset }) => /^index-.*\.css$/.test(asset)),
  'Shared inventory CSS must be available without the lazy Administration route',
);
// Shared inventory defaults are loaded by the entry before Administration's
// equal-specificity variants are loaded by its lazy route.
const exchanges = 'sharing/InstitutionalExchangesPage';
expectDeclaration(exchanges, ' .exchange-row', 'box-shadow', 'none');
for (const [property, value] of [
  ['--inventory-columns', 'var(--exchange-grid-columns)'],
  ['--inventory-min-width', 'var(--exchange-grid-min-width)'],
]) {
  expectDeclaration(exchanges, ' .exchange-list', property, value);
}
assert.match(
  readFileSync(new URL('../dist/index.html', import.meta.url), 'utf8'),
  new RegExp(`href="[^"]*assets/${shared[0].asset}"`),
  'Inventory defaults must be loaded by the entry document',
);
expectDeclaration(
  'BoxInventoryBatchModal',
  '.box-inventory-batch-modal',
  'width',
  'min(720px,100%)',
);
expectDeclaration(
  'BoxInventorySuggestion:popover',
  '.box-inventory-suggestion-popover',
  'width',
  '290px',
);

expectDeclaration(
  'SpeciesStrainsAdminSection',
  ' .species-list-row:hover',
  'background',
  'var(--color-surface-subtle)',
);
const sectionRules = emitted.get('AdminSection');
const animation = sectionRules
  .flatMap(({ rule }) => rule.nodes)
  .find((node) => node.prop === 'animation');
assert.ok(animation, 'Missing shared Administration entrance animation');
const [animationName, ...timing] = animation.value.split(' ');
assert.deepEqual(timing, ['var(--transition-page)', 'both']);
const keyframes = built.filter(
  ({ context }) => context.keyframes === animationName,
);
assert.deepEqual(
  keyframes.map(({ selector }) => selector),
  ['0%', 'to'],
);
assert.ok(
  keyframes.every(
    ({ asset, context }) =>
      asset === sectionRules[0].asset && context.layer === 'pages',
  ),
  'The shared animation and keyframes must ship together in the pages layer',
);
for (const [selector, token] of [
  ['.species-form-dialog', '--dialog-width-species'],
  ['.strain-create-dialog', '--dialog-width-strain'],
]) {
  expectDeclaration(
    'SpeciesDialog',
    selector,
    '--box-dialog-width',
    `var(${token})`,
  );
}

const app = files.find((name) => /^App-.*\.js$/.test(name));
assert.ok(app, 'Missing the App chunk');
const appCss = emitted.get('JournalRow')[0].asset;
const adminCss = emitted.get('AdminView')[0].asset;
const js = readFileSync(new URL(app, assets), 'utf8');
const preloadTable = js.match(/m\.f\|\|\(m\.f=(\[[^\]]*\])/);
assert.ok(preloadTable, 'Missing Vite preload table in App');
const table = JSON.parse(preloadTable[1]);
const preloads = [...js.matchAll(/__vite__mapDeps\(\[([\d,]+)\]\)/g)].map(
  ([, list]) => list.split(',').map((index) => table[Number(index)]),
);
const preloadFor = (chunk) =>
  preloads.find((deps) => deps.some((name) => chunk.test(name)));
const adminPreload = preloadFor(/\/AdminView-.*\.js$/);
assert.ok(
  adminPreload?.includes(`assets/${adminCss}`),
  'The lazy administration route must preload its CSS',
);
assert.ok(
  !adminPreload.includes(`assets/${appCss}`),
  'Shared journal styles already ship with App',
);

for (const [module, , , , local = 'root'] of locationAndExchangeOwners) {
  const owner = local === 'root' ? module : `${module}:${local}`;
  assert.equal(
    emitted.get(owner)[0].asset,
    adminCss,
    `${owner} stays on Administration`,
  );
}
const speciesPreload = preloadFor(/\/SpeciesPage-.*\.js$/);
assert.ok(speciesPreload, 'Missing the member species route preload');
assert.ok(
  !speciesPreload.includes(`assets/${adminCss}`),
  'The member species route must not load Administration CSS',
);
// Vite can rename shared chunks as the graph changes; use the assets that
// actually emit the species anchors rather than relying on a chunk basename.
const speciesAssets = new Set(
  speciesOwners.map(([owner]) => emitted.get(owner)[0].asset),
);
for (const asset of speciesAssets) {
  assert.notEqual(asset, appCss, 'Species styles must stay out of App CSS');
  assert.doesNotMatch(
    asset,
    /^index-.*\.css$/,
    'Species styles must stay lazy',
  );
  assert.ok(
    adminPreload.includes(`assets/${asset}`),
    `Administration must preload ${asset}`,
  );
  assert.ok(
    speciesPreload.includes(`assets/${asset}`),
    `The member species route must preload ${asset}`,
  );
}

console.log(
  'Built CSS contains the Administration, journal, inventory, species, location and exchange rules in their owner assets.',
);
