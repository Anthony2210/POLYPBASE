import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import postcss from 'postcss';
import { globalSelectorText } from './css-module-text.mjs';
import { resolveStyleValues } from './resolve-style-values.mjs';

// One-off migration audit: node scripts/qa-create-box-css-rules.mjs [base ref]
const base = process.argv[2] ?? 'origin/main';
const pilotage = 'src/styles/pages/pilotage.css';
const read = (file) =>
  readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const original = execFileSync('git', ['show', `${base}:frontend/${pilotage}`], {
  encoding: 'utf8',
});
const modules = {
  CreateBoxPanel: /^\.create-box-/,
  StrainPicker: /^\.strain-picker\b/,
  CreatedBoxIdentifier: /^\.created-box-identifier\b/,
};
const modalShell = /^\.create-box-modal(?:-content)?$/;
const migrations = new Set([
  '--color-create-box-toggle-border',
  '--palette-cyan-600-alpha-18',
  '--z-create-box-phone-panel',
  '--z-local-raised',
]);

function entries(css, inheritedLayer) {
  const result = [];
  postcss.parse(css).walkRules((rule) => {
    const context = [];
    for (
      let parent = rule.parent;
      parent.type === 'atrule';
      parent = parent.parent
    ) {
      context.unshift([parent.name, parent.params.replace(/\s+/g, ' ')]);
    }
    if (inheritedLayer) context.unshift(['layer', inheritedLayer]);
    const declarations = rule.nodes.map(({ prop, value, important }) => [
      prop,
      value?.replace(/\s+/g, ' '),
      Boolean(important),
    ]);
    for (const selector of rule.selectors) {
      result.push({
        context,
        declarations,
        selector: selector.replace(/\s+/g, ' '),
      });
    }
  });
  return result;
}

const before = entries(original, 'pages');
let moved = 0;
for (const [owner, prefix] of Object.entries(modules)) {
  const expected = before.filter(
    ({ selector }) => prefix.test(selector) && !modalShell.test(selector),
  );
  const source = globalSelectorText(read(`src/components/${owner}.module.css`));
  const unwrapTokens = (css) =>
    resolveStyleValues(css, (name) => migrations.has(name));
  const actual = entries(unwrapTokens(unwrapTokens(source)));
  assert.deepEqual(
    actual,
    expected,
    `${owner} changed selectors, declarations, context or relative order`,
  );
  moved += expected.length;
  console.log(`${owner}: ${expected.length} selector/declaration pairs match.`);
}

const expectedRemaining = before.filter(
  ({ selector }) =>
    modalShell.test(selector) ||
    !Object.values(modules).some((prefix) => prefix.test(selector)),
);
assert.deepEqual(
  entries(read(pilotage), 'pages'),
  expectedRemaining,
  'Remaining Pilotage rules changed',
);
console.log(
  `${moved} moved pairs match ${base}; ${expectedRemaining.length} Pilotage pairs remain unchanged.`,
);
