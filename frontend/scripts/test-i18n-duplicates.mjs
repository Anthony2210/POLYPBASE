import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkDuplicates,
  findDuplicateGroups,
  normalizeDuplicateText,
  parseDuplicateExceptions,
  readDuplicateExceptions,
} from './i18n-duplicates.mjs';
import {
  parseSections,
  readSections,
  sectionsDirectory,
  sha256,
  statusDirectory,
} from './i18n-sections.mjs';

const pathOf = (name) => `${sectionsDirectory}/${name}`;
const statusPath = (slug) => `${statusDirectory}/${slug}.json`;

const statuses = (copy) => {
  const record = (source, reviewer) => ({
    status: 'validated',
    source_sha256: sha256(copy[source]),
    reviewer,
  });
  return {
    fr: record('fr', 'french-reviewer'),
    en: record('fr', 'english-reviewer'),
    ...(Object.hasOwn(copy, 'ja')
      ? { ja: record('en', 'japanese-reviewer') }
      : {}),
  };
};

const inventoryOf = (sectionsBySlug) => {
  const files = new Map();
  for (const [slug, entries] of Object.entries(sectionsBySlug)) {
    const reviews = Object.fromEntries(
      Object.entries(entries).map(([key, copy]) => [key, statuses(copy)]),
    );
    files.set(
      pathOf(`${slug}.ts`),
      `export const ${slug} = ${JSON.stringify(entries, null, 2)};\n`,
    );
    files.set(statusPath(slug), JSON.stringify(reviews));
  }
  return parseSections(files);
};

test('rejects a newly added fake duplicate key with identical FR and EN', () => {
  const inventory = inventoryOf({
    common: {
      close: { fr: 'Fermer', en: 'Close', ja: '閉じる' },
    },
    feature: {
      fakeDuplicateClose: { fr: 'Fermer', en: 'Close', ja: '閉じる' },
    },
  });
  const errors = checkDuplicates(inventory, { version: 1, groups: [] });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /duplicate FR\+EN/);
  assert.match(errors[0], /close, fakeDuplicateClose/);
  assert.match(errors[0], /npm run i18n:find/);
});

test('rejects a fake duplicate added to an already-excepted group', () => {
  const inventory = inventoryOf({
    common: {
      commonBox: { fr: 'Boîte', en: 'Box', ja: '容器' },
    },
    audit: {
      auditObjectBox: { fr: 'Boîte', en: 'Box', ja: '容器' },
    },
    feature: {
      fakeNewBox: { fr: 'Boîte', en: 'Box', ja: '容器' },
    },
  });
  const exceptions = {
    version: 1,
    groups: [
      {
        keys: ['auditObjectBox', 'commonBox'],
        reason: 'Audit object taxonomy stays separate.',
      },
    ],
  };
  const errors = checkDuplicates(inventory, exceptions);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /undeclared key\(s\) fakeNewBox/);
});

test('allows a duplicate declared in exceptions with a one-line reason', () => {
  const inventory = inventoryOf({
    common: {
      commonSpecies: { fr: 'Espèce', en: 'Species', ja: '種' },
    },
    taxonomy: {
      speciesCreateRankSpecies: { fr: 'Espèce', en: 'Species', ja: '種' },
    },
  });
  const exceptions = {
    version: 1,
    groups: [
      {
        keys: ['commonSpecies', 'speciesCreateRankSpecies'],
        reason: 'Species field label versus WoRMS taxonomic rank value.',
      },
    ],
  };
  assert.deepEqual(checkDuplicates(inventory, exceptions), []);
});

test('does not flag same-FR-only keys whose EN values differ', () => {
  const inventory = inventoryOf({
    common: {
      commonRetry: { fr: 'Réessayer', en: 'Retry', ja: '再試行' },
      commonTryAgain: { fr: 'Réessayer', en: 'Try again', ja: '再試行' },
    },
  });
  assert.deepEqual(findDuplicateGroups(inventory), []);
  assert.deepEqual(checkDuplicates(inventory, { version: 1, groups: [] }), []);
});

test('normalizes NFC/NFD accents and whitespace for detection while keeping case significant', () => {
  assert.equal(
    normalizeDuplicateText('  Cafe\u0301\u00a0\t\u202f1  '),
    'Café 1',
  );

  const nfcVsNfd = inventoryOf({
    common: {
      coffeeNfc: { fr: 'Café', en: 'Coffee', ja: 'コーヒー' },
    },
    feature: {
      coffeeNfd: { fr: 'Cafe\u0301', en: 'Coffee', ja: 'コーヒー' },
    },
  });
  assert.equal(checkDuplicates(nfcVsNfd, { version: 1, groups: [] }).length, 1);

  const trailingSpace = inventoryOf({
    common: {
      close: { fr: 'Fermer', en: 'Close', ja: '閉じる' },
    },
    feature: {
      closeWithSpace: { fr: 'Fermer ', en: 'Close\t', ja: '閉じる' },
    },
  });
  assert.equal(
    checkDuplicates(trailingSpace, { version: 1, groups: [] }).length,
    1,
  );

  const nonBreakingSpaces = inventoryOf({
    common: {
      boxOne: { fr: 'Boîte 1', en: 'Box 1', ja: '容器 1' },
    },
    feature: {
      boxOneNbsp: { fr: 'Boîte\u00a01', en: 'Box\u202f\u202f1', ja: '容器 1' },
    },
  });
  assert.equal(
    checkDuplicates(nonBreakingSpaces, { version: 1, groups: [] }).length,
    1,
  );

  const caseDifference = inventoryOf({
    common: {
      closeUpper: { fr: 'Fermer', en: 'Close', ja: '閉じる' },
    },
    feature: {
      closeLower: { fr: 'fermer', en: 'close', ja: '閉じる' },
    },
  });
  assert.deepEqual(findDuplicateGroups(caseDifference), []);
  assert.deepEqual(
    checkDuplicates(caseDifference, { version: 1, groups: [] }),
    [],
  );
});

test('rejects stale exceptions when a key is removed or values diverge', () => {
  const removed = inventoryOf({
    common: {
      close: { fr: 'Fermer', en: 'Close', ja: '閉じる' },
    },
  });
  const removedErrors = checkDuplicates(removed, {
    version: 1,
    groups: [
      {
        keys: ['close', 'oldClose'],
        reason: 'Previously separate.',
      },
    ],
  });
  assert.equal(removedErrors.length, 1);
  assert.match(removedErrors[0], /stale exception.*oldClose not in catalog/);

  const diverged = inventoryOf({
    common: {
      close: { fr: 'Fermer', en: 'Close', ja: '閉じる' },
      dismiss: { fr: 'Fermer', en: 'Dismiss', ja: '閉じる' },
    },
  });
  const divergedErrors = checkDuplicates(diverged, {
    version: 1,
    groups: [
      {
        keys: ['close', 'dismiss'],
        reason: 'Previously identical.',
      },
    ],
  });
  assert.equal(divergedErrors.length, 1);
  assert.match(divergedErrors[0], /FR\/EN values no longer match/);
});

test('validates duplicate-exceptions.json schema strictly', () => {
  const parse = (value) => parseDuplicateExceptions(JSON.stringify(value));
  assert.throws(
    () => parse({ version: 2, groups: [] }),
    /unsupported duplicate exceptions schema version/,
  );
  assert.throws(
    () => parse({ version: 1, groups: [{ keys: ['onlyOne'], reason: 'x' }] }),
    /at least two translation keys/,
  );
  assert.throws(
    () =>
      parse({
        version: 1,
        groups: [{ keys: ['zeta', 'alpha'], reason: 'Unsorted.' }],
      }),
    /sorted alphabetically/,
  );
  assert.throws(
    () =>
      parse({
        version: 1,
        groups: [{ keys: ['alpha', 'beta'], reason: '   ' }],
      }),
    /non-empty single-line string/,
  );
  assert.throws(
    () =>
      parse({
        version: 1,
        groups: [{ keys: ['alpha', 'beta'], reason: 'Line 1\nLine 2' }],
      }),
    /non-empty single-line string/,
  );
  assert.throws(
    () =>
      parse({
        version: 1,
        groups: [
          { keys: ['alpha', 'beta'], reason: 'First.' },
          { keys: ['alpha', 'gamma'], reason: 'Overlap.' },
        ],
      }),
    /already listed in an exception/,
  );
});

test('real catalog passes duplicate-key guard with versioned exceptions', () => {
  const inventory = readSections();
  const exceptions = readDuplicateExceptions();
  assert.deepEqual(checkDuplicates(inventory, exceptions), []);
});
