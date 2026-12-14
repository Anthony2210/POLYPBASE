import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  readHistoricalRevision,
  readMergeBase,
  validatedChanges,
} from './check-i18n-sections.mjs';
import {
  isApprovedJapaneseMergeAlignment,
  languages,
  readRetirements,
} from './i18n-key-retirements.mjs';
import { loadI18n } from './i18n-runtime-test-helper.mjs';
import { frontendDirectory, readSections } from './i18n-sections.mjs';
import { checkRepository } from './i18n-usage.mjs';
import { moduleLoader } from './sharing-test-harness.mjs';

const baseline = process.argv[2];
const { base, inventory: previous } = baseline
  ? { base: baseline, inventory: readHistoricalRevision(baseline) }
  : readMergeBase();
const batch = readRetirements();
const current = readSections();
assert.ok(
  previous.entries.size,
  'The baseline must contain the section catalogs',
);
assert.deepEqual(validatedChanges(previous, current, batch), []);
assert.deepEqual(checkRepository().errors, []);

function git(...args) {
  return execFileSync('git', ['--no-pager', ...args], {
    cwd: frontendDirectory,
    encoding: 'utf8',
  });
}
const files = new Set(
  git('ls-tree', '-r', '-z', '--name-only', base, '--', 'src/i18n').split('\0'),
);
const sourceCache = new Map();
const before = moduleLoader({}, {}, (path) => {
  if (!files.has(path)) {
    throw Object.assign(new Error(`Missing baseline module ${path}`), {
      code: 'ENOENT',
    });
  }
  if (!sourceCache.has(path))
    sourceCache.set(path, git('show', `${base}:./${path}`));
  return sourceCache.get(path);
})('src/i18n/index.ts');
const after = loadI18n();
let compared = 0;
let alignedJa = 0;
let dead = 0;
for (const language of languages) {
  const oldTranslate = before.createTranslator(language);
  const translate = after.createTranslator(language);
  const expected = new Set();
  for (const key of previous.entries.keys()) {
    assert.ok(
      Object.hasOwn(before.translations[language], key),
      `Missing baseline ${key}.${language}`,
    );
    const destination = Object.hasOwn(batch.keys, key) ? batch.keys[key] : key;
    if (destination === 'removed') {
      dead++;
      continue;
    }
    expected.add(destination);
    assert.ok(
      Object.hasOwn(after.translations[language], destination),
      `Missing ${destination}.${language}`,
    );
    const beforeText = oldTranslate(key);
    const afterText = translate(destination);
    if (
      language === 'ja' &&
      beforeText !== afterText &&
      isApprovedJapaneseMergeAlignment(
        key,
        destination,
        after.translations.en[destination],
        beforeText,
        afterText,
      )
    ) {
      alignedJa++;
      continue;
    }
    assert.equal(afterText, beforeText, `${key} -> ${destination}.${language}`);
    compared++;
  }
  assert.deepEqual(
    new Set(Object.keys(after.translations[language])),
    expected,
    `${language}: unexpected runtime keys`,
  );
}
const alignmentSummary = alignedJa
  ? `; ${alignedJa} product-owner-approved JA alignments`
  : '';
console.log(
  `Render parity against ${base}: ${compared} exact FR/EN/JA outputs${alignmentSummary}; ${dead / languages.length} documented dead keys excluded.`,
);
