import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  checkImportDelta,
  ciImportBase,
  importStatusContext,
  readMergeBase,
  readRevision,
  validatedChanges,
} from './check-i18n-sections.mjs';
import { findTranslations, formatTranslation } from './i18n-find.mjs';
import { retirementFingerprint } from './i18n-key-retirements.mjs';
import {
  parseHistoricalSections,
  parseSections,
  readSections,
  sectionsDirectory,
  sha256,
  statusDirectory,
} from './i18n-sections.mjs';

const pathOf = (name) => `${sectionsDirectory}/${name}`;
const statusPath = (slug) => `${statusDirectory}/${slug}.json`;
const values = { fr: 'Café {x}', en: 'Coffee {x}', ja: 'コーヒー {x}' };
const statuses = (
  copy,
  en = 'validated',
  ja = 'validated',
  fr = 'validated',
) => {
  const record = (source, status, reviewer) => ({
    status,
    source_sha256: sha256(copy[source]),
    ...(status === 'validated' ? { reviewer } : {}),
  });
  return {
    fr: record('fr', fr, 'french-reviewer'),
    en: record('fr', en, 'english-reviewer'),
    ...(Object.hasOwn(copy, 'ja')
      ? { ja: record('en', ja, 'japanese-reviewer') }
      : {}),
  };
};
const section = (
  slug,
  entries,
  reviews = Object.fromEntries(
    Object.entries(entries).map(([key, copy]) => [key, statuses(copy)]),
  ),
  exportName = slug,
) =>
  new Map([
    [
      pathOf(`${slug}.ts`),
      `export const ${exportName} = ${JSON.stringify(entries, null, 2)};\n`,
    ],
    [statusPath(slug), JSON.stringify(reviews)],
  ]);
const inventory = (copy = values, reviews = statuses(copy), slug = 'labels') =>
  parseSections(section(slug, { coffee: copy }, { coffee: reviews }));

function withTemporaryDirectory(callback) {
  const directory = mkdtempSync(join(tmpdir(), 'polypbase-i18n-sections-'));
  try {
    return callback(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function writeSectionFiles(directory, files) {
  mkdirSync(join(directory, sectionsDirectory), { recursive: true });
  mkdirSync(join(directory, statusDirectory), { recursive: true });
  for (const [file, source] of files)
    writeFileSync(join(directory, file), source);
}

test('discovers all sections, even if index.ts omits one, and reports the real declaration line', () =>
  withTemporaryDirectory((directory) => {
    const files = new Map([
      ...section('labels', { coffee: values }),
      ...section('common', {}),
      ...section(
        'table-headers',
        { name: { fr: 'Nom', en: 'Name' } },
        undefined,
        'tableHeaders',
      ),
      [
        pathOf('index.ts'),
        "export { labels } from './labels'; throw new Error('Do not execute');",
      ],
    ]);
    files.set(
      pathOf('labels.ts'),
      "// Layout can change\n\nexport const labels = {\n  coffee:\n    { en: 'Coffee {x}', ja: 'コーヒー {x}', fr: 'Caf\\u00e9 {x}' },\n};\n",
    );
    writeSectionFiles(directory, files);
    const result = readSections(directory);
    assert.deepEqual(
      [...result.sections.keys()],
      ['common', 'labels', 'table-headers'],
    );
    assert.equal(result.sections.get('common').entries.size, 0);
    assert.deepEqual(result.entries.get('coffee'), {
      key: 'coffee',
      path: pathOf('labels.ts'),
      line: 4,
      values,
      statuses: statuses(values),
    });
    assert.deepEqual(result.warnings, []);
  }));

test('finds an exact key or a literal localized fragment and prints missing Japanese as fallback', () => {
  const result = parseSections(
    section('labels', { coffee: values, title: { fr: 'Titre', en: 'Title' } }),
  );
  assert.deepEqual(
    findTranslations(result, 'coffee').map(({ key }) => key),
    ['coffee'],
  );
  assert.deepEqual(
    findTranslations(result, 'CAFÉ').map(({ key }) => key),
    ['coffee'],
  );
  assert.deepEqual(
    findTranslations(result, 'コーヒー').map(({ key }) => key),
    ['coffee'],
  );
  assert.deepEqual(findTranslations(result, '.*'), []);
  const related = parseSections(
    section('labels', { coffee: values, coffeeLabel: values }),
  );
  assert.deepEqual(
    findTranslations(related, 'coffee').map(({ key }) => key),
    ['coffee', 'coffeeLabel'],
  );
  assert.deepEqual(
    formatTranslation(result.entries.get('coffee')).split('\n'),
    [
      'coffee src/i18n/sections/labels.ts:2',
      '  fr: "Café {x}" [validated: french-reviewer]',
      '  en: "Coffee {x}" [validated: english-reviewer]',
      '  ja: "コーヒー {x}" [validated: japanese-reviewer]',
    ],
  );
  assert.match(
    formatTranslation(result.entries.get('title')),
    /ja: \(missing; falls back to en\)/,
  );
});

for (const [name, source, message] of [
  ['missing export', 'const labels = {};', /expected only export const/],
  [
    'incorrect export name',
    'export const other = {};',
    /expected only export const labels/,
  ],
  ['mutable export', 'export let labels = {};', /expected only export const/],
  [
    'extra statement',
    'throw new Error(); export const labels = {};',
    /expected only export const/,
  ],
  [
    'wrapped object',
    'export const labels = {} as const;',
    /expected an object literal/,
  ],

  [
    'missing fr',
    "export const labels = { coffee: { en: 'Coffee' } };",
    /fr and en are required/,
  ],
  [
    'duplicate language',
    "export const labels = { coffee: { fr: 'Café', en: 'Coffee', 'en': 'Tea' } };",
    /duplicate property en/,
  ],
  [
    'spread',
    'export const labels = { ...other };',
    /static property assignment/,
  ],
  [
    'computed key',
    "export const labels = { ['coffee']: { fr: 'Café', en: 'Coffee' } };",
    /static property assignment/,
  ],
  [
    'call',
    "export const labels = { coffee: { fr: 'Café', en: translate() } };",
    /expected a string literal/,
  ],
  [
    'syntax error',
    'export const labels = { coffee: ; };',
    /invalid TypeScript/,
  ],
  [
    'empty string',
    "export const labels = { coffee: { fr: '', en: 'Coffee' } };",
    /nonempty string/,
  ],
  [
    'extra language',
    "export const labels = { coffee: { fr: 'Café', en: 'Coffee', es: 'Café' } };",
    /unknown language es/,
  ],
  [
    'duplicate key',
    'export const labels = { coffee: {}, coffee: {} };',
    /duplicate property coffee/,
  ],
]) {
  test(`rejects section shape: ${name}`, () => {
    const files = section('labels', { coffee: values });
    files.set(pathOf('labels.ts'), source);
    assert.throws(() => parseSections(files), message);
  });
}

test('placeholders compare names and multiplicity without depending on order', () => {
  const copy = { fr: '{x} {y} {x}', en: '{y} {x} {x}', ja: '{x} {x} {y}' };
  assert.deepEqual(inventory(copy).warnings, []);
  assert.throws(
    () => inventory({ ...copy, en: '{x} {y}' }),
    /coffee.en: placeholder names or multiplicity/,
  );
  assert.throws(
    () => inventory({ ...copy, ja: '{x} {x} {z}' }),
    /coffee.ja: placeholder names or multiplicity/,
  );
  assert.throws(
    () => inventory({ ...copy, fr: '{{x}} {y} {x}' }),
    /malformed placeholder braces/,
  );
});

test('rejects U+00B7 in all languages, including when escaped in TypeScript', () => {
  for (const language of ['fr', 'en', 'ja']) {
    assert.throws(
      () => inventory({ ...values, [language]: `${values[language]}\u00b7` }),
      /U\+00B7/,
    );
  }
  const files = section('labels', { coffee: values });
  files.set(
    pathOf('labels.ts'),
    "export const labels = { coffee: { fr: 'Café {x}', en: 'Coffee\\u00b7 {x}' } };",
  );
  assert.throws(() => parseSections(files), /U\+00B7/);
});

test('enforces the section/sidecar, key, and present-language bijections', () => {
  const files = section('labels', { coffee: values });
  assert.throws(
    () =>
      parseSections(
        new Map([[pathOf('labels.ts'), files.get(pathOf('labels.ts'))]]),
      ),
    /missing sidecar/,
  );
  assert.throws(
    () => parseSections(new Map([...files, [statusPath('orphan'), '{}']])),
    /sidecar without a section/,
  );
  assert.throws(
    () =>
      parseSections(
        new Map([...files, ...section('more', { coffee: values })]),
      ),
    /duplicate key coffee/,
  );
  assert.throws(
    () => parseSections(section('labels', { coffee: values }, {})),
    /missing coffee/,
  );
  assert.throws(
    () =>
      parseSections(
        section(
          'labels',
          { coffee: values },
          { coffee: statuses(values), tea: {} },
        ),
      ),
    /unexpected tea/,
  );
  const noJapanese = { fr: values.fr, en: values.en };
  const legacy = { en: statuses(noJapanese).en };
  assert.throws(() => inventory(noJapanese, legacy), /missing fr/);
  assert.throws(() => inventory(noJapanese, statuses(values)), /unexpected ja/);
  assert.throws(() => inventory(values, statuses(noJapanese)), /missing ja/);
  const record = JSON.stringify(statuses(values));
  files.set(
    statusPath('labels'),
    `{"coffee":${record},"\\u0063offee":${record}}`,
  );
  assert.throws(() => parseSections(files), /duplicate property coffee/);
});

test('requires valid status, the correct role, and properly shaped fingerprints', () => {
  const review = statuses(values);
  assert.throws(
    () =>
      inventory(values, {
        ...review,
        fr: { ...review.fr, reviewer: 'english-reviewer' },
      }),
    /expected reviewer french-reviewer/,
  );
  assert.throws(
    () =>
      inventory(values, { ...review, en: { ...review.en, status: 'draft' } }),
    /status must be ai or validated/,
  );
  assert.throws(
    () =>
      inventory(values, {
        ...review,
        en: { ...review.en, reviewer: 'japanese-reviewer' },
      }),
    /expected reviewer english-reviewer/,
  );
  assert.throws(
    () =>
      inventory(values, {
        ...review,
        ja: { ...review.ja, reviewer: 'english-reviewer' },
      }),
    /expected reviewer japanese-reviewer/,
  );
  assert.throws(
    () => inventory(values, { ...review, en: { ...review.en, status: 'ai' } }),
    /unexpected reviewer/,
  );
  assert.throws(
    () =>
      inventory(values, {
        ...review,
        ja: { ...review.ja, source_sha256: 'abc' },
      }),
    /lowercase SHA-256/,
  );
  assert.throws(
    () =>
      inventory(values, {
        ...review,
        ja: { ...review.ja, value_sha256: sha256(values.ja) },
      }),
    /unexpected value_sha256/,
  );
});

test('fingerprints use exact decoded UTF-8, and only a stale source is advisory', () => {
  const copy = { ...values, fr: 'Cafe\u0301 {x}', en: 'COFFEE {x}' };
  const review = statuses(values);
  assert.equal(
    review.en.source_sha256,
    createHash('sha256')
      .update(Buffer.from([67, 97, 102, 195, 169, 32, 123, 120, 125]))
      .digest('hex'),
  );
  const { warnings, entries } = inventory(copy, review);
  assert.deepEqual(warnings, [
    `${statusPath('labels')}: coffee.fr: stale source_sha256`,
    `${statusPath('labels')}: coffee.en: stale source_sha256`,
    `${statusPath('labels')}: coffee.ja: stale source_sha256`,
  ]);
  assert.deepEqual(entries.get('coffee').values, copy);
  assert.deepEqual(entries.get('coffee').statuses, review);
  assert.match(
    formatTranslation(entries.get('coffee')),
    /\[validated: english-reviewer\] \(stale source\)/,
  );
  assert.deepEqual(
    inventory({ ...values, ja: '別の表記 {x}' }, review).warnings,
    [],
  );
  assert.deepEqual(
    validatedChanges(
      inventory(),
      inventory(
        { ...values, fr: copy.fr },
        {
          ...review,
          fr: { status: 'ai', source_sha256: sha256(copy.fr) },
        },
      ),
    ),
    [],
  );
});

test('preserves surrounding whitespace in values and hashes it as-is', () => {
  const copy = {
    fr: ` ${values.fr}\n`,
    en: `\t${values.en} `,
    ja: `${values.ja} `,
  };
  const result = inventory(copy);
  assert.deepEqual(result.entries.get('coffee').values, copy);
  assert.deepEqual(result.warnings, []);
  assert.equal(inventory(copy, statuses(values)).warnings.length, 3);
});

test('changed validated targets must move to ai even if their source hash is fresh', () => {
  const base = inventory();
  const edited = { fr: 'Thé {x}', en: 'Tea {x}', ja: 'お茶 {x}' };
  assert.equal(validatedChanges(base, inventory(edited)).length, 3);
  assert.deepEqual(
    validatedChanges(base, inventory(values, statuses(values), 'moved')),
    [],
  );
  assert.deepEqual(
    validatedChanges(
      inventory(values, statuses(values, 'ai', 'ai', 'ai')),
      inventory(edited, statuses(edited, 'ai', 'ai', 'ai')),
    ),
    [],
  );
  assert.deepEqual(
    validatedChanges(
      base,
      inventory(edited, statuses(edited, 'ai', 'ai', 'ai')),
    ),
    [],
  );
  assert.match(
    validatedChanges(
      base,
      inventory(edited, statuses(values, 'ai', 'ai', 'ai')),
    ).join('\n'),
    /coffee.fr: .*current source_sha256/,
  );
  assert.match(
    validatedChanges(
      base,
      inventory(edited, statuses(edited, 'ai', 'validated', 'ai')),
    ).join('\n'),
    /coffee.ja: changed validated value must be set to ai/,
  );
});

test('French drafts must be ai until the exact existing key and wording are sheet reviewed', () => {
  const draft = inventory(values, statuses(values, 'ai', 'ai', 'ai'));
  const empty = { entries: new Map() };
  const allowFrench = (key, language) => key === 'coffee' && language === 'fr';
  assert.deepEqual(validatedChanges(empty, draft), []);
  assert.match(
    validatedChanges(empty, inventory(), undefined, allowFrench)[0],
    /coffee.fr: .*set to ai/,
  );
  assert.match(
    validatedChanges(draft, inventory())[0],
    /coffee.fr: .*set to ai/,
  );
  assert.deepEqual(
    validatedChanges(draft, inventory(), undefined, allowFrench),
    [],
  );

  const edit = { ...values, fr: ' Café frais {x}' };
  const reviews = statuses(edit, 'ai', 'ai');
  const delta = (allow) =>
    validatedChanges(draft, inventory(edit, reviews), undefined, allow);
  assert.match(delta(allowFrench)[0], /coffee.fr:/);
  reviews.fr.sheet_text_sha256 = sha256(edit.fr.trim());
  assert.match(delta(allowFrench)[0], /coffee.fr:/);
  reviews.fr.sheet_text_sha256 = sha256(edit.fr);
  assert.match(delta()[0], /coffee.fr:/);
  assert.deepEqual(delta(allowFrench), []);
  reviews.fr.source_sha256 = sha256(values.fr);
  assert.match(delta(allowFrench)[0], /coffee.fr:/);
});

test('historical baselines reject partial backfills and preserve exact legacy retirement fingerprints', () => {
  const legacy = { en: statuses(values).en, ja: statuses(values).ja };
  const files = section('labels', { coffee: values }, { coffee: legacy });
  const before = parseHistoricalSections(files);
  assert.throws(() => parseSections(files), /missing fr/);
  assert.throws(
    () =>
      parseHistoricalSections(
        new Map([...files, ...section('more', { tea: values })]),
      ),
    /mixes records with and without fr status/,
  );
  assert.deepEqual(validatedChanges(before, inventory()), []);
  assert.deepEqual(
    validatedChanges(before, parseSections(section('labels', {})), {
      keys: { coffee: 'removed' },
      removalFingerprints: {
        coffee: sha256(JSON.stringify(['coffee', values, legacy])),
      },
    }),
    [],
  );
});

test('sheet fingerprints are optional lowercase SHA-256 digests on validated records only', () => {
  const review = statuses(values);
  assert.doesNotThrow(() => inventory(values, review));
  review.en.sheet_text_sha256 = sha256(values.en);
  assert.equal(
    inventory(values, review).entries.get('coffee').statuses.en
      .sheet_text_sha256,
    sha256(values.en),
  );
  for (const invalid of [null, 0, 'a'.repeat(63), 'F'.repeat(64)]) {
    review.en.sheet_text_sha256 = invalid;
    assert.throws(() => inventory(values, review), /sheet_text_sha256 must be/);
  }
  review.en = {
    ...statuses(values, 'ai').en,
    sheet_text_sha256: sha256(values.en),
  };
  assert.throws(
    () => inventory(values, review),
    /unexpected sheet_text_sha256/,
  );
});

test('keeping validation requires exact target text and a current review in the authorized pair', () => {
  const previous = inventory();
  const edited = {
    ...values,
    en: ' Coffee, please {x}\n',
    ja: 'コーヒーをお願いします {x}',
  };
  const reviews = statuses(edited);
  const delta = (allow) =>
    validatedChanges(previous, inventory(edited, reviews), undefined, allow);
  assert.equal(delta(() => true).length, 2);
  reviews.en.sheet_text_sha256 = sha256(edited.en.trim());
  reviews.ja.sheet_text_sha256 = sha256(edited.ja);
  assert.match(delta(() => true).join('\n'), /coffee.en:/);
  reviews.en.sheet_text_sha256 = sha256(edited.en);
  assert.equal(delta().length, 2);
  assert.match(
    delta((key, language) => key === 'coffee' && language === 'en').join('\n'),
    /coffee.ja:/,
  );
  assert.deepEqual(
    delta(() => true),
    [],
  );
  reviews.ja.source_sha256 = sha256(values.en);
  assert.match(delta(() => true).join('\n'), /coffee.ja:/);
  reviews.ja.reviewer = 'english-reviewer';
  assert.throws(() => delta(() => true), /expected reviewer japanese-reviewer/);
});

test('the manual batch validates only the approved wording and source transition', () => {
  const key = 'adminTransferText';
  const before = {
    fr: 'Préparer le transfert d’une boîte vers un autre aquarium sans perdre l’historique.',
    en: 'Prepare a box transfer to another aquarium without losing history.',
  };
  const after = {
    fr: 'Préparer le transfert d’une boîte vers une autre structure sans perdre l’historique.',
    en: 'Prepare a box transfer to another institution without losing history.',
  };
  const make = (values, frenchStatus) => {
    const review = statuses(values);
    if (frenchStatus === 'ai') {
      review.fr = { status: 'ai', source_sha256: sha256(values.fr) };
    }
    return parseSections(
      section('labels', { [key]: values }, { [key]: review }),
    );
  };
  assert.deepEqual(validatedChanges(make(before), make(after, 'ai')), []);
  for (const values of [
    { ...after, fr: `${after.fr} ` },
    { ...after, en: `${after.en} ` },
  ]) {
    assert.match(
      validatedChanges(make(before), make(values, 'ai')).join('\n'),
      /adminTransferText.en: changed validated value must be set to ai/,
    );
  }
});

test('a reviewer revision is accepted only for the exact approved transition', () => {
  const key = 'weeklyDueNow';
  const before = { fr: 'à relever', en: 'to record', ja: '記録待ち' };
  const after = { ...before, ja: '未記録' };
  const make = (copy, review = statuses(copy), name = key) =>
    parseSections(section('labels', { [name]: copy }, { [name]: review }));
  assert.deepEqual(validatedChanges(make(before), make(after)), []);
  const stale = {
    ...statuses(after),
    ja: { ...statuses(after).ja, source_sha256: sha256('other') },
  };
  for (const candidate of [
    make({ ...after, ja: '別の訳' }),
    make(after, stale),
  ]) {
    assert.equal(validatedChanges(make(before), candidate).length, 1);
  }
  assert.equal(
    validatedChanges(
      make(before, statuses(before), 'other'),
      make(after, statuses(after), 'other'),
    ).length,
    1,
  );
});

test('changing a validated value without a status record reports a clear error', () => {
  const base = inventory();
  const current = inventory({ ...values, en: 'Tea {x}' });
  const entry = current.entries.get('coffee');
  delete entry.statuses.en;

  assert.deepEqual(validatedChanges(base, current), [
    `${entry.path}:${entry.line}: coffee.en: changed validated value has no status record; set it to ai`,
  ]);
});

test('removals are detected by key and language, permitting removal of unvalidated values', () => {
  const base = inventory();
  const noJapanese = { fr: values.fr, en: values.en };
  assert.match(
    validatedChanges(base, inventory(noJapanese)).join('\n'),
    /coffee.ja: previously validated value was removed/,
  );
  const keyRemoved = parseSections(
    section(
      'labels',
      { tea: noJapanese },
      {
        tea: statuses(noJapanese, 'ai', 'ai', 'ai'),
      },
    ),
  );
  assert.equal(validatedChanges(base, keyRemoved).length, 3);
  const ai = inventory(values, statuses(values, 'ai', 'ai', 'ai'));
  assert.deepEqual(
    validatedChanges(
      ai,
      inventory(noJapanese, statuses(noJapanese, 'ai', 'ai', 'ai')),
    ),
    [],
  );
  assert.deepEqual(validatedChanges(ai, keyRemoved), []);
});

test('a common merge preserves each rendered value and inherits actual reviews', () => {
  const base = inventory();
  const batch = { keys: { coffee: 'commonCoffee' }, removalFingerprints: {} };
  const target = (copy, review, slug = 'common') =>
    parseSections(
      section(slug, { commonCoffee: copy }, { commonCoffee: review }),
    );
  assert.deepEqual(
    validatedChanges(base, target(values, statuses(values)), batch),
    [],
  );
  assert.match(
    validatedChanges(base, target(values, statuses(values, 'ai')), batch)[0],
    /review evidence/,
  );
  assert.match(
    validatedChanges(
      base,
      target(values, statuses(values), 'labels'),
      batch,
    )[0],
    /rendered copy/,
  );
  const noJapanese = { fr: values.fr, en: values.en };
  assert.match(
    validatedChanges(
      inventory(noJapanese),
      target(values, statuses(values)),
      batch,
    )[0],
    /rendered copy/,
  );
  assert.deepEqual(
    validatedChanges(
      inventory(noJapanese),
      target(noJapanese, statuses(noJapanese)),
      batch,
    ),
    [],
  );
  assert.match(
    validatedChanges(
      inventory(values, statuses(values, 'ai')),
      target(values, statuses(values)),
      batch,
    )[0],
    /review evidence/,
  );
});

test('dead-key permission is exact and does not permit deleting just one language', () => {
  const base = inventory();
  const target = parseSections(section('labels', {}));
  const batch = {
    keys: { coffee: 'removed' },
    removalFingerprints: {
      coffee: retirementFingerprint(base.entries.get('coffee')),
    },
  };
  assert.deepEqual(validatedChanges(base, target, batch), []);
  assert.match(
    validatedChanges(
      inventory({ ...values, en: 'Another {x}' }),
      target,
      batch,
    )[0],
    /fingerprint/,
  );
  assert.match(
    validatedChanges(
      base,
      inventory({ fr: values.fr, en: values.en }),
      batch,
    )[0],
    /still in the catalog/,
  );
  assert.match(
    validatedChanges(base, target)[0],
    /validated value was removed/,
  );
});

test('delta uses origin/main merge base, not origin/main tip or HEAD, and reads working tree values', () =>
  withTemporaryDirectory((root) => {
    const git = (...args) =>
      execFileSync('git', ['--no-pager', ...args], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    const directory = join(root, 'frontend');
    const write = (copy, reviews) =>
      writeSectionFiles(
        directory,
        section(
          'drink-labels',
          { coffee: copy },
          { coffee: reviews },
          'drinkLabels',
        ),
      );
    const commit = (message) => {
      git('add', '--', 'frontend');
      git('-c', 'commit.gpgSign=false', 'commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q');
    git('config', 'user.name', 'Synthetic Reviewer');
    git('config', 'user.email', 'reviewer@example.test');
    mkdirSync(join(root, 'no-hooks'));
    git('config', 'core.hooksPath', 'no-hooks');
    const { en, ja } = statuses(values);
    write(values, { en, ja });
    const fork = commit('baseline');
    assert.throws(() => readRevision(fork, directory), /missing fr/);
    assert.throws(
      () => readMergeBase(directory),
      /Could not resolve the merge base/,
    );
    const mainCopy = { ...values, en: 'Main {x}' };
    write(mainCopy, statuses(mainCopy));
    git('update-ref', 'refs/remotes/origin/main', commit('advance main'));
    git('checkout', '--detach', '-q', fork);
    const featureCopy = { ...values, en: 'Feature {x}' };
    write(featureCopy, statuses(featureCopy));
    commit('advance feature');
    write(values, statuses(values));
    const { base, inventory: previous } = readMergeBase(directory);
    assert.equal(base, fork);
    const gitListing = execFileSync(
      'git',
      [
        '--no-pager',
        'ls-tree',
        '-r',
        '--name-only',
        base,
        '--',
        sectionsDirectory,
        statusDirectory,
      ],
      {
        cwd: directory,
        encoding: 'utf8',
      },
    )
      .trim()
      .split(/\r?\n/);
    assert.deepEqual(gitListing, [
      pathOf('drink-labels.ts'),
      statusPath('drink-labels'),
    ]);
    assert.equal(previous.entries.get('coffee').values.en, values.en);
    const frenchEdit = { ...values, fr: 'Café révisé {x}' };
    write(frenchEdit, statuses(frenchEdit));
    assert.match(
      validatedChanges(previous, readSections(directory))[0],
      /coffee.fr: .*set to ai/,
    );
    write(values, statuses(values));
    assert.equal(
      previous.entries.get('coffee').statuses.en.status,
      'validated',
    );
    assert.deepEqual(validatedChanges(previous, readSections(directory)), []);
    write(featureCopy, statuses(values));
    assert.match(
      validatedChanges(previous, readSections(directory)).join('\n'),
      /coffee.en: changed validated value/,
    );
    write(featureCopy, statuses(featureCopy, 'ai'));
    assert.deepEqual(validatedChanges(previous, readSections(directory)), []);
  }));

test('preflight and CI distinguish a published import from an untrusted or modified head', () =>
  withTemporaryDirectory((root) => {
    const git = (...args) =>
      execFileSync('git', ['--no-pager', ...args], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    const commit = () => {
      git('add', '--all');
      git('commit', '-qm', 'fixture revision');
      return git('rev-parse', 'HEAD');
    };
    git('init', '-qb', 'main');
    git('config', 'user.name', 'Synthetic Reviewer');
    git('config', 'user.email', 'reviewer@example.test');
    git('config', 'commit.gpgSign', 'false');
    git('config', 'core.hooksPath', 'no-hooks');
    const directory = join(root, 'frontend');
    const write = (copy, reviews) =>
      writeSectionFiles(
        directory,
        section('labels', { coffee: copy }, { coffee: reviews }),
      );
    write(values, statuses(values));
    const base = commit();
    git('update-ref', 'refs/remotes/origin/main', base);
    const branch = 'i18n/import-20261202';
    git('switch', '-qc', branch);
    const edit = { ...values, fr: 'Nouveau café {x}' };
    const reviews = statuses(edit, 'ai', 'ai');
    write(edit, reviews);
    const pairs = new Set(['coffee (fr)']);
    assert.throws(() => checkImportDelta(directory, pairs), /coffee.fr:/);
    reviews.fr.sheet_text_sha256 = sha256(edit.fr);
    write(edit, reviews);
    assert.throws(
      () => checkImportDelta(directory, new Set(['coffee (en)'])),
      /coffee.fr:/,
    );
    checkImportDelta(directory, pairs);
    assert.match(
      validatedChanges(
        readMergeBase(directory).inventory,
        readSections(directory),
      ).join('\n'),
      /coffee.fr:/,
    );
    const head = commit();
    git('switch', '-q', 'main');
    git('merge', '--no-ff', '-qm', 'synthetic merge', head);
    const sha = git('rev-parse', 'HEAD');
    const repo = 'example/polypbase';
    const bot = 'github-actions[bot]';
    const repository = { full_name: repo };
    const env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_EVENT_PATH: 'fixture',
      GITHUB_REPOSITORY: repo,
      GITHUB_REF: 'refs/pull/42/merge',
      GITHUB_SHA: sha,
    };
    const pr = {
      number: 42,
      user: { login: bot },
      base: { ref: 'main', repo: repository, sha: base },
      head: { ref: branch, repo: repository, sha: head },
    };
    const event = {
      action: 'ready_for_review',
      sender: { login: 'maintainer' },
      repository,
      pull_request: pr,
    };
    const status = {
      creator: { login: bot },
      context: importStatusContext(branch),
      state: 'success',
    };
    const check = ({
      payload = event,
      environment = env,
      proof = [status],
    } = {}) =>
      ciImportBase({
        directory,
        env: environment,
        readEvent: () => payload,
        readStatuses: (owner, commitSha) => {
          assert.equal(owner, repo);
          assert.equal(commitSha, head);
          return proof;
        },
      });
    assert.equal(check(), base);
    assert.deepEqual(
      validatedChanges(
        readRevision(check(), directory),
        readRevision('HEAD', directory),
        undefined,
        () => true,
      ),
      [],
    );
    assert.equal(
      check({
        payload: { ...event, action: 'opened', sender: { login: bot } },
      }),
      base,
    );
    for (const proof of [
      [],
      [{ ...status, creator: { login: 'maintainer' } }],
      [{ ...status, context: importStatusContext('i18n/import-20261201') }],
      [{ ...status, state: 'failure' }],
    ]) {
      assert.equal(check({ proof }), null);
    }
    for (const badPr of [
      { ...pr, user: { login: 'maintainer' } },
      { ...pr, base: { ...pr.base, ref: 'release' } },
      { ...pr, head: { ...pr.head, repo: { full_name: 'fork/polypbase' } } },
      { ...pr, head: { ...pr.head, ref: 'feature/import-20261202' } },
      { ...pr, head: { ...pr.head, sha: base } },
    ])
      assert.equal(check({ payload: { ...event, pull_request: badPr } }), null);
    for (const overrides of [
      { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' },
      { GITHUB_EVENT_NAME: 'workflow_dispatch' },
      { GITHUB_ACTIONS: 'false' },
      { GITHUB_SHA: head },
    ])
      assert.equal(check({ environment: { ...env, ...overrides } }), null);

    git('switch', '-q', branch);
    writeFileSync(join(root, 'extra.txt'), 'not an import');
    const mixed = commit();
    git('switch', '-qc', 'mixed-ci', base);
    git('merge', '--no-ff', '-qm', 'synthetic merge with extra file', mixed);
    assert.equal(
      check({
        environment: { ...env, GITHUB_SHA: git('rev-parse', 'HEAD') },
        payload: {
          ...event,
          pull_request: { ...pr, head: { ...pr.head, sha: mixed } },
        },
      }),
      null,
    );
  }));
