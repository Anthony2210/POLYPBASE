import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import { globalSelectorText } from './css-module-text.mjs';
import { resolveStyleValues } from './resolve-style-values.mjs';

// One-off migration audit: node scripts/qa-admin-css-rules.mjs [base ref]
const base = process.argv[2] ?? '1e92d397';
const legacy = 'src/styles/pages/administration.css';
const original = execFileSync('git', ['show', `${base}:frontend/${legacy}`], {
  encoding: 'utf8',
});
const read = (file) =>
  readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const owners = [
  'AdminView',
  'MemberTable',
  'AccountInvitationsPanel',
  'AdminActionPanel',
  'AdminAuditSection',
  'AuditJournalView',
  'JournalRow',
];
const dead =
  /\.(?:admin-audit-(?:load-more|filter-bar|date-filter|target|pagination(?:-error)?)|zone-occupancy|lab-location-action)(?![\w-])/;
const normalized = (text) => text.replace(/\s+/g, ' ').trim();
const migratedToken =
  /^(?:--font-size-ui-115|--font-weight-(?:dense-heading|member-last-login)|--z-admin-action-panel|--color-admin-action-backdrop|--palette-slate-950-alpha-32|--shadow-invitation-(?:pending|expired))$/;
const expand = (value) =>
  resolveStyleValues(value, (name) => migratedToken.test(name));

function entries(css) {
  const result = [];
  postcss.parse(css).walkRules((rule) => {
    const context = [];
    for (
      let parent = rule.parent;
      parent.type === 'atrule';
      parent = parent.parent
    ) {
      context.unshift([parent.name, normalized(parent.params)]);
    }
    const declarations = rule.nodes
      .filter((node) => node.type === 'decl')
      .map(({ prop, value, important }) => [
        prop,
        normalized(value),
        Boolean(important),
      ]);
    for (const selector of rule.selectors.map(normalized)) {
      // This group was split between two owners; :where keeps both at zero specificity.
      const selectors =
        selector === ':where(.account-management, .admin-audit-page)'
          ? [':where(.account-management)', ':where(.admin-audit-page)']
          : [selector];
      for (const name of selectors)
        result.push({ context, declarations, selector: name });
    }
  });
  return result;
}

const before = entries(`@layer pages {${original}}`);
const claimed = new Set();
const key = (entry) => JSON.stringify(entry);
for (const owner of owners) {
  const source = read(`src/components/${owner}.module.css`);
  const migrated = postcss.parse(source).nodes.at(-1);
  assert.equal(migrated.name, 'layer');
  assert.equal(migrated.params, 'pages');
  const current = entries(
    expand(expand(globalSelectorText(migrated.toString()))),
  );
  const keys = new Set(current.map(key));
  const expected = before.filter((entry) => keys.has(key(entry)));
  assert.deepEqual(
    current,
    expected,
    `${owner}: declarations, context or relative order changed`,
  );
  for (const entry of expected) {
    assert.ok(!claimed.has(entry), `Duplicate owner for ${key(entry)}`);
    claimed.add(entry);
  }
  console.log(`${owner}: ${current.length} selector/declaration pairs match.`);
}

const removed = before.filter(({ selector }) => dead.test(selector));
assert.equal(
  removed.length,
  13,
  'Only the audited dead selector/declaration pairs may be removed',
);
const retained = before.filter(
  (entry) => !claimed.has(entry) && !dead.test(entry.selector),
);
assert.deepEqual(
  entries(`@layer pages {${read(legacy)}}`),
  retained,
  'Unexpected changes to retained Administration rules',
);
console.log(
  `${claimed.size} moved, ${removed.length} dead, ${retained.length} unchanged against ${base}.`,
);
