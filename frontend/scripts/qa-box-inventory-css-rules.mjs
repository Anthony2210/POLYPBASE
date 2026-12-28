import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import { allowlistKeys } from './css-ownership.mjs';
import { globalSelectorText } from './css-module-text.mjs';
import { resolveStyleValues } from './resolve-style-values.mjs';

// One-off migration audit: node scripts/qa-box-inventory-css-rules.mjs [base ref]
const base = process.argv[2] ?? '000e4475';
const read = (file) =>
  readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const original = (file) =>
  execFileSync('git', ['--no-pager', 'show', `${base}:frontend/${file}`], {
    encoding: 'utf8',
  });
const normalized = (text) =>
  text
    .replace(/\s+/g, ' ')
    .replace(/\( | \)/g, (pair) => pair.trim())
    .trim();
const acceptToken = (name) =>
  /^(?:--font-size-ui-0(?:56|60|96)|--(?:radius|shadow)-inventory-[\w-]+|--inventory-grid-[\w-]+)$/.test(
    name,
  );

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
    for (const selector of rule.selectors) {
      result.push({ context, declarations, selector: normalized(selector) });
    }
  });
  return result;
}

const located = (css, layer) => `@layer ${layer} {${css}}`;
const admin = 'src/styles/pages/administration.css';
const modals = 'src/styles/components/modals.css';
const popovers = 'src/styles/components/popovers.css';
const sources = [
  [modals, 'components'],
  [popovers, 'components'],
  [admin, 'pages'],
];
const before = sources.flatMap(([file, layer]) =>
  entries(located(original(file), layer)),
);
const claimed = new Set();
const key = (entry) => JSON.stringify(entry);
const shared = 'src/styles/components/inventory-table.css';
const owners = [
  [shared, located(read(shared), 'pages')],
  ...[
    'BoxInventoryAdminSection',
    'BoxInventoryBatchModal',
    'BoxInventorySuggestion',
  ].map((owner) => {
    const file = `src/components/${owner}.module.css`;
    return [
      file,
      globalSelectorText(
        read(file).replaceAll(
          ':where(.popover):global(',
          ':where(.root):global(',
        ),
      ),
    ];
  }),
];

for (const [file, css] of owners) {
  // The selection tracks reference the unselected tracks, so resolve twice.
  const current = entries(
    resolveStyleValues(resolveStyleValues(css, acceptToken), acceptToken),
  );
  const keys = new Set(current.map(key));
  const expected = before.filter((entry) => keys.has(key(entry)));
  assert.deepEqual(
    current,
    expected,
    `${file}: selectors, declarations, layer, query or order changed`,
  );
  for (const entry of expected) {
    assert.ok(!claimed.has(entry), `More than one owner for ${key(entry)}`);
    claimed.add(entry);
  }
  console.log(`${file}: ${expected.length} selector/declaration pairs match.`);
}

const retained = before.filter((entry) => !claimed.has(entry));
assert.deepEqual(
  sources.flatMap(([file, layer]) => entries(located(read(file), layer))),
  retained,
  'Unexpected change to retained rules or missing migration',
);
const allowlist = 'scripts/css-ownership-allowlist.json';
const previous = allowlistKeys(JSON.parse(original(allowlist)));
const current = allowlistKeys(JSON.parse(read(allowlist)));
assert.ok(
  [...current].every((entry) => previous.has(entry)),
  'CSS allowlist must not gain or reassign entries',
);
assert.ok(current.size < previous.size, 'CSS allowlist must shrink');
console.log(
  `${claimed.size} moved, 0 removed, ${retained.length} unchanged against ${base}. Allowlist: ${previous.size} → ${current.size}.`,
);
