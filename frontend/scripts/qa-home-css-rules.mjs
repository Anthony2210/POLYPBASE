import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import { globalSelectorText } from './css-module-text.mjs';
import { resolveStyleValues } from './resolve-style-values.mjs';

// One-off migration audit: node scripts/qa-home-css-rules.mjs [base ref]
const base = process.argv[2] ?? 'e938fbc9';
const original = execFileSync(
  'git',
  ['show', `${base}:frontend/src/styles/pages/pilotage.css`],
  { encoding: 'utf8' },
);
const owners = [
  'src/App',
  'src/components/PilotageView',
  'src/components/SearchField',
  'src/components/BoxSearchResults',
  'src/components/LookupList',
  'src/components/RecentAccessList',
  'src/components/TabletQrScanner',
  'src/components/CreateBoxPanel',
];
const token =
  /^(?:--scanner-|--color-(?:scanner-|lookup-tabs-|recent-strip-)|--shadow-scanner-|--z-(?:scanner-|create-box-phone-(?:lookup|workspace)$)|--palette-(?:neutral-0-alpha-(?:72|90)|slate-900-alpha-76|cyan-(?:500(?:-alpha-90)?|600-alpha-34))$)/;
const normalized = (text) =>
  text.replace(/\s+/g, ' ').replace(/\( | \)/g, (edge) => edge.trim());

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

const before = entries(`@layer pages {${original}}`);
const claimed = new Set();
const key = (entry) => JSON.stringify(entry);
for (const owner of owners) {
  const path = `${owner}.module.css`;
  const source = readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const migrated = postcss.parse(source).nodes.at(-1);
  assert.equal(migrated.name, 'layer');
  assert.equal(migrated.params, 'pages');
  const resolve = (text) =>
    resolveStyleValues(text, (name) => token.test(name));
  const current = entries(
    resolve(resolve(globalSelectorText(migrated.toString()))),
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
assert.deepEqual(
  before.filter((entry) => !claimed.has(entry)),
  [],
  'Unclaimed baseline rules',
);
console.log(
  `All ${before.length} Pilotage pairs match ${base}, including keyframes.`,
);
