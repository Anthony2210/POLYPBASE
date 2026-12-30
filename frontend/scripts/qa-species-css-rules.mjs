import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import postcss from 'postcss';
import { allowlistKeys } from './css-ownership.mjs';
import { resolveStyleValues } from './resolve-style-values.mjs';

// One-off migration audit: node scripts/qa-species-css-rules.mjs [base ref]
const base = process.argv[2] ?? '123946d2';
const frontend = new URL('../', import.meta.url);
const read = (file) => readFileSync(new URL(file, frontend), 'utf8');
const original = (file) =>
  execFileSync('git', ['--no-pager', 'show', `${base}:frontend/${file}`], {
    cwd: frontend,
    encoding: 'utf8',
  });
const normalized = (text) =>
  text
    .replace(/\s+/g, ' ')
    .replace(/\( | \)/g, (pair) => pair.trim())
    .trim();
const selectorText = (selector) =>
  normalized(selector).replace(/\s*,\s*/g, ', ');

function entries(css) {
  const result = [];
  css.walkRules((rule) => {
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
      result.push({ context, declarations, selector: selectorText(selector) });
    }
  });
  return result;
}

const pages = (text) => entries(postcss.parse(`@layer pages {${text}}`));
const admin = 'src/styles/pages/administration.css';
const inventory = 'src/styles/components/inventory-table.css';
const species = 'src/styles/pages/species.css';
const sources = [species, inventory, admin];
const retainedAnimation =
  ':where(.account-management, .admin-audit-page, .box-inventory-section)';
const speciesAnimation = ':where(.species-admin-section, .species-detail-page)';
const originalAnimation =
  ':where(.account-management, .admin-audit-page, .box-inventory-section, .species-admin-section, .species-detail-page)';
const animationToken = '--animation-admin-panel-enter';
const dead = new Set(['.species-final-heading h3', '.strain-country-link']);
const widths = new Map([
  ['.species-form-dialog', ['--dialog-width-species', '620px']],
  ['.strain-create-dialog', ['--dialog-width-strain', '520px']],
]);

// The anchor sits on the legacy root for these selectors, even when the
// selector continues into descendants (e.g. the shared dialog focus rule).
const owners = [
  [
    'SpeciesStrainsAdminSection',
    /^(?:\.species-(?:admin-(?:section|actions|filters)|detail-page|list\b)|:where\(\.species-(?:admin-section|list-header))/,
    /^(?:\.species-(?:admin-section|detail-page)\b|:where\(\.species-admin-section)/,
  ],
  [
    'SpeciesFeedback',
    /^(?::where\()?\.species-(?:admin-notice|detail-message|code-issues)\b/,
    /./,
  ],
  ['SpeciesPageView', /^\.species-page$/, /./],
  [
    'SpeciesStrainsPanel',
    /^\.(?:species-(?:strains-panel|strain\b|detail-empty\b)|code-change-more\b)/,
    /^\.species-strains-panel$/,
  ],
  [
    'SpeciesDialog',
    /^(?:\.strain-|\.species-(?:form-body|detail-code|search-hint|worms-note)\b|\.species-form-dialog(?:$| :is\())/,
    /^\.(?:species-form-dialog|strain-create-dialog)\b/,
  ],
  [
    'SpeciesFormDialog',
    /^\.species-(?:admin-link|change-search|final-heading|form-actions|form-dialog|manual-action|name-|search-|selection-label|worms-)/,
    /^\.species-form-dialog\b/,
  ],
];

for (const [selector, [token, value]] of widths) {
  assert.equal(
    resolveStyleValues(`var(${token})`, (name) => name === token),
    value,
    `${selector} width token`,
  );
}

assert.equal(
  resolveStyleValues(
    `var(${animationToken})`,
    (name) => name === animationToken,
  ),
  'admin-panel-enter',
);

const expected = new Map(owners.map(([owner]) => [owner, []]));
const removed = [];
let splitAnimation = 0;
let retainedCount = 0;
for (const file of sources) {
  const retained = [];
  for (const entry of pages(original(file))) {
    let { selector, declarations } = entry;
    if (selector === originalAnimation) {
      splitAnimation += 1;
      retained.push({ ...entry, selector: retainedAnimation });
      selector = speciesAnimation;
      declarations = declarations.map(([prop, value, important]) => [
        prop,
        value.replace(/^admin-panel-enter\b/, `var(${animationToken})`),
        important,
      ]);
    }
    if (dead.has(selector)) {
      removed.push(selector);
      continue;
    }
    const owner = owners.find(([, selects]) => selects.test(selector));
    if (!owner) {
      assert.doesNotMatch(
        selector,
        /\.(?:species-|strain-|code-change-more\b)/,
        `Unassigned species selector: ${selector}`,
      );
      retained.push(entry);
      continue;
    }
    const width = widths.get(selector);
    if (width) {
      const [token, value] = width;
      assert.deepEqual(
        declarations,
        [['--box-dialog-width', value, false]],
        `${selector} baseline width`,
      );
      declarations = [['--box-dialog-width', `var(${token})`, false]];
    }
    const [name, , onRoot] = owner;
    expected.get(name).push({
      ...entry,
      declarations,
      selector: `:where(.root)${onRoot.test(selector) ? '' : ' '}:global(${selector})`,
    });
  }
  if (file === species) {
    assert.deepEqual(retained, [], 'Every live species page rule must move');
    assert.ok(
      !existsSync(new URL(species, frontend)),
      `${species} must be deleted`,
    );
  } else {
    assert.deepEqual(
      pages(read(file)),
      retained,
      `${file}: retained rules changed`,
    );
  }
  retainedCount += retained.length;
}
assert.deepEqual(
  removed.sort(),
  [...dead].sort(),
  'Only the two audited dead selectors may be removed',
);
assert.equal(
  splitAnimation,
  1,
  'Expected one shared Administration animation to split',
);
postcss
  .parse(read('src/styles/index.css'))
  .walkAtRules('import', ({ params }) => {
    assert.ok(
      !params.includes('pages/species.css'),
      'Remove the legacy species page import',
    );
  });

let moved = 0;
for (const [owner] of owners) {
  const path = `src/components/${owner}.module.css`;
  const source = postcss.parse(read(path));
  const migrated = postcss.root();
  const existing = [];
  for (const node of source.nodes) {
    if (
      node.type === 'atrule' &&
      node.name === 'layer' &&
      node.params === 'pages'
    ) {
      migrated.append(node.clone());
    } else if (node.type !== 'comment') {
      existing.push(node.toString().replace(/\r\n/g, '\n'));
    }
  }
  const previous = ['SpeciesPageView', 'SpeciesStrainsPanel'].includes(owner)
    ? postcss
        .parse(original(path))
        .nodes.filter((node) => node.type !== 'comment')
        .map((node) => node.toString())
    : [];
  assert.deepEqual(
    existing,
    previous,
    `${path}: existing non-pages blocks changed`,
  );
  const actual = entries(migrated);
  assert.deepEqual(
    actual,
    expected.get(owner),
    `${path}: ownership, scope, declarations, layer, query or order changed`,
  );
  moved += actual.length;
  console.log(`${path}: ${actual.length} selector/declaration pairs match.`);
}

const allowlist = 'scripts/css-ownership-allowlist.json';
const previous = allowlistKeys(JSON.parse(original(allowlist)));
const current = allowlistKeys(JSON.parse(read(allowlist)));
assert.ok(
  [...current].every((entry) => previous.has(entry)),
  'CSS allowlist must not gain or reassign entries',
);
assert.ok(current.size < previous.size, 'CSS allowlist must shrink');
console.log(
  `${moved} moved, ${removed.length} dead, ${retainedCount} unchanged against ${base}. Allowlist: ${previous.size} → ${current.size}.`,
);
