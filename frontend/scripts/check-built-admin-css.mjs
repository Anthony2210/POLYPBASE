import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import postcss from 'postcss';

const assets = new URL('../dist/assets/', import.meta.url);
const files = readdirSync(assets);
const owners = [
  ['AdminView', '.admin-panel', 'AdminView'],
  ['MemberTable', '.member-table-shell', 'AdminView'],
  ['AccountInvitationsPanel', '.account-invitations', 'AdminView'],
  ['AdminActionPanel', '.admin-action-backdrop', 'AdminView'],
  ['AdminAuditSection', '.admin-audit-page', 'AdminView'],
  ['AuditJournalView', ' .admin-audit-page-body', 'App'],
  ['JournalRow', '.admin-audit-entry', 'App'],
  ['BoxInventoryAdminSection', ' .box-inventory-summary', 'AdminView'],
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
];
const builtRoot = /^:where\(\.[\w-]+\)/;
const dead =
  /\.(?:admin-audit-(?:load-more|filter-bar|date-filter|target|pagination(?:-error)?)|zone-occupancy|lab-location-action)(?![\w-])/;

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
  query.replace(/max-width\s*:\s*/g, 'width<=').replace(/\s+/g, '');

// Compare selectors and query contexts after Lightning CSS's syntax-only rewrites.
function key(selector, { layer, media = '', container = '' }) {
  return [
    selector
      .replace(/\s+/g, ' ')
      .replace(/\s*([>,+])\s*/g, '$1')
      .replace(/\[([\w-]+)="([\w-]+)"\]/g, '[$1=$2]')
      .replace(/::(before|after)\b/g, ':$1'),
    layer,
    normalizeQuery(media),
    normalizeQuery(container),
  ];
}

const built = files
  .filter((file) => file.endsWith('.css'))
  .flatMap((file) =>
    entries(readFileSync(new URL(file, assets), 'utf8'), file),
  );
const anchors = new Map();
const emitted = new Map();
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
  assert.match(anchorRule.asset, new RegExp(`^${chunk}-.*\\.css$`));
  const [anchor] = anchorRule.selector.match(builtRoot);
  anchors.set(owner, anchor);
  const source = readFileSync(
    new URL(`../src/components/${module}.module.css`, import.meta.url),
    'utf8',
  );
  const expected = entries(source)
    .filter(({ context }) => context.layer === layer)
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
for (const [base, override] of [
  ['.box-inventory-list', '.exchange-list'],
  ['.box-inventory-row', '.exchange-row'],
]) {
  const sameAsset = built.filter(({ asset }) => asset === shared[0].asset);
  const defaults = sameAsset.findIndex(
    ({ selector, rule }) =>
      selector === base &&
      rule.nodes.some(
        (node) =>
          node.prop ===
          (base.endsWith('-list') ? '--inventory-columns' : 'box-shadow'),
      ),
  );
  const variant = sameAsset.findIndex(({ selector }) => selector === override);
  assert.ok(
    defaults >= 0 && defaults < variant,
    `${override} must override the shared defaults`,
  );
}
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

const app = files.find((name) => /^App-.*\.js$/.test(name));
const appCss = emitted.get('JournalRow')[0].asset;
const adminCss = emitted.get('AdminView')[0].asset;
const js = readFileSync(new URL(app, assets), 'utf8');
const table = JSON.parse(js.match(/m\.f\|\|\(m\.f=(\[[^\]]*\])/)[1]);
const adminPreload = [...js.matchAll(/__vite__mapDeps\(\[([\d,]*)\]\)/g)]
  .map(([, list]) => list.split(',').map((index) => table[Number(index)]))
  .find((deps) => deps.some((name) => /\/AdminView-.*\.js$/.test(name)));
assert.ok(
  adminPreload?.includes(`assets/${adminCss}`),
  'The lazy administration route must preload its CSS',
);
assert.ok(
  !adminPreload.includes(`assets/${appCss}`),
  'Shared journal styles already ship with App',
);

console.log(
  'Built CSS contains the Administration, journal and inventory rules in their owner assets.',
);
