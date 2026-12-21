import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  buildCatalogTabs,
  TRANSLATIONS_HEADER,
} from './i18n-sheet-catalog.mjs';
import { planImport } from './i18n-sheet-import-plan.mjs';
import {
  baseline,
  DONE,
  PENDING,
  reviewKey,
  RETIRED_SECTION,
  writeReviewNote,
} from './i18n-sheet-review.mjs';
import {
  buildReviewerWorkbook,
  REMOVE,
  reviewerTabs,
} from './i18n-sheet-reviewer-tabs.mjs';
import { updateRequests } from './i18n-sheet-transport.mjs';

function entry(key, section) {
  return {
    key,
    path: `src/i18n/sections/${section}.ts`,
    values: { fr: 'Français', en: 'English', ja: '日本語' },
    statuses: {
      fr: { status: 'ai' },
      en: { status: 'ai' },
      ja: { status: 'ai' },
    },
  };
}

function fixture() {
  const members = [
    entry('rareKey', 'dna'),
    entry('adminKey', 'admin-inventory'),
    entry('boxKey', 'box-sheet'),
    entry('boxHelp', 'box-sheet'),
  ];
  const entries = new Map(members.map((item) => [item.key, item]));
  const sections = new Map();
  for (const item of members) {
    const slug = item.path.split('/').at(-1).slice(0, -3);
    if (!sections.has(slug)) sections.set(slug, { entries: new Map() });
    sections.get(slug).entries.set(item.key, item);
  }
  const metadata = {
    dna: ['Analyses ADN', 'Description', 'rare', 'DNA'],
    'admin-inventory': [
      'Inventaire',
      'Description',
      'administration',
      'Inventory',
    ],
    'box-sheet': ['Fiche boîte', 'Description', 'daily', 'Box sheet'],
  };
  return {
    inventory: { entries, sections },
    metadata,
    references: new Map([['boxHelp', ['src/components/BoxPage.tsx:2:4']]]),
  };
}

const archiveTitle = 'Traductions i18n (archive 2026-11, avant bot)';

function build({ inventory, metadata, references }, state = {}) {
  return buildReviewerWorkbook(
    inventory,
    metadata,
    { archiveTitle, ...state },
    references,
  );
}

function next(workbook) {
  return {
    previousTranslations: workbook.translations,
    reviewNotes: workbook.reviewNotes,
    previousReviewers: workbook.reviewerLayouts,
  };
}

function tab(workbook, language) {
  return workbook.reviewerLayouts[reviewerTabs[language].title];
}

function reviewerRow(workbook, language, key) {
  const layout = tab(workbook, language);
  return layout.values[
    layout.reviewNotes.findIndex((notes) => reviewKey(notes[1]) === key)
  ];
}

function referenceRow(workbook, key) {
  return workbook.translations.find((row) => row[1] === key);
}

test('builds localized queues in priority, section and key order with copy lint limits', () => {
  const workbook = build(fixture(), {
    locale: 'fr_FR',
    order: ['dna', 'admin-inventory', 'box-sheet'],
  });
  for (const language of ['fr', 'en', 'ja']) {
    const layout = tab(workbook, language);
    assert.deepEqual(
      layout.data.map(({ index }) => reviewKey(layout.reviewNotes[index][1])),
      ['boxHelp', 'boxKey', 'adminKey', 'rareKey'],
    );
    assert.deepEqual(
      layout.data.map(({ max }) => max),
      [140, 60, 60, 60],
    );
    assert.match(layout.values[1][1], /COUNTIF\(A4:A\d+;/);
    assert.equal(layout.values[2].length, language === 'fr' ? 5 : 6);
    assert.equal(layout.groups.length, language === 'fr' ? 3 : 4);
  }
  const fr = reviewerRow(workbook, 'fr', 'boxHelp');
  assert.deepEqual(fr, [
    '',
    'Fiche boîte',
    'Français',
    '=LEN(C5)&" / 140"',
    '',
  ]);
  assert.deepEqual(reviewerRow(workbook, 'en', 'boxHelp').slice(0, 4), [
    false,
    'Box details',
    'Français',
    'English',
  ]);
  assert.deepEqual(reviewerRow(workbook, 'ja', 'boxHelp').slice(0, 4), [
    false,
    'Box details',
    'English',
    '日本語',
  ]);
  assert.equal(reviewerRow(workbook, 'ja', 'rareKey')[1], 'DNA');
  const requests = updateRequests(
    { tabs: new Map(), ids: [] },
    workbook,
    'bot@example.invalid',
  );
  const main = requests.find(
    ({ addSheet }) => addSheet?.properties.title === 'Traductions i18n',
  ).addSheet;
  const ja = requests.find(
    ({ addSheet }) => addSheet?.properties.title === reviewerTabs.ja.title,
  ).addSheet;
  const protections = requests.flatMap(
    ({ addProtectedRange }) => addProtectedRange?.protectedRange ?? [],
  );
  assert.deepEqual(
    protections.find(({ range }) => range.sheetId === main.properties.sheetId)
      .unprotectedRanges,
    [],
  );
  const jaProtection = protections.find(
    ({ range }) => range.sheetId === ja.properties.sheetId,
  );
  assert.deepEqual(
    [
      ...new Set(
        jaProtection.unprotectedRanges.map(
          ({ startColumnIndex }) => startColumnIndex,
        ),
      ),
    ],
    [0, 3, 5],
  );
  const validations = requests.flatMap(
    ({ setDataValidation }) => setDataValidation?.rule?.condition ?? [],
  );
  assert.ok(validations.some(({ type }) => type === 'BOOLEAN'));
  assert.ok(
    validations.some(({ values }) =>
      values?.some(({ userEnteredValue }) => userEnteredValue === REMOVE),
    ),
  );
  const conditions = requests.flatMap(
    ({ addConditionalFormatRule }) =>
      addConditionalFormatRule?.rule.booleanRule ?? [],
  );
  const overLimit = conditions.find(
    ({ condition }) =>
      condition.values[0].userEnteredValue === '=LEN(INDIRECT("D"&ROW()))>140',
  );
  assert.equal(overLimit.format.backgroundColorStyle.rgbColor.red, 1);
});

test('migrates pending edits, valid approvals and remarks with a clean reference', () => {
  const data = fixture();
  const old = buildCatalogTabs(data.inventory, data.metadata);
  const french = referenceRow(old, 'boxKey');
  french[2] = 'Nouvelle version';
  french[3] = PENDING;
  french[6] = 'Old shared note';
  const japanese = referenceRow(old, 'rareKey');
  japanese[7] = '新しい訳';
  japanese[8] = DONE;
  const workbook = build(data, {
    previousTranslations: old.translations,
    reviewNotes: old.reviewNotes,
  });
  assert.equal(referenceRow(workbook, 'boxKey')[2], 'Français');
  assert.equal(reviewerRow(workbook, 'fr', 'boxKey')[2], 'Nouvelle version');
  assert.equal(reviewerRow(workbook, 'en', 'boxKey').at(-1), 'Old shared note');
  assert.equal(reviewerRow(workbook, 'ja', 'rareKey')[0], true);
  assert.equal(
    planImport({ reviewers: workbook.reviewerLayouts }, data.inventory).plans[0]
      .newValue,
    '新しい訳',
  );
});

test('migration refuses competing or unmatched work and carries unproven approvals for recheck', () => {
  const data = fixture();
  const old = buildCatalogTabs(data.inventory, data.metadata);
  const row = referenceRow(old, 'rareKey');
  row[4] = 'A changed translation';
  row[5] = DONE;
  const state = {
    previousTranslations: old.translations,
    reviewNotes: old.reviewNotes,
  };
  const header = [
    'section',
    'key',
    'language',
    'reason',
    'FR source',
    'current text',
    'reviewer role',
    'Validation',
    'Correction',
    'Remarks',
  ];
  assert.throws(
    () =>
      build(data, {
        ...state,
        legacyRows: [
          header,
          [
            'DNA',
            'rareKey',
            'en',
            '',
            'Français',
            'English',
            '',
            DONE,
            'Conflicting translation',
            '',
          ],
        ],
      }),
    /reviews disagree/,
  );
  assert.throws(
    () =>
      build(data, { ...state, previousReviewers: build(data).reviewerLayouts }),
    /migration marker disagree/,
  );
  assert.throws(
    () =>
      build(data, {
        ...state,
        legacyRows: [
          header,
          [
            'DNA',
            'missingKey',
            'en',
            '',
            'Français',
            'English',
            '',
            DONE,
            '',
            '',
          ],
        ],
      }),
    /no matching repository translation/,
  );
  const i = old.translations.indexOf(row);
  old.reviewNotes[i][4] = '';
  const review = reviewerRow(build(data, state), 'en', 'rareKey');
  assert.equal(review[0], false);
  assert.equal(review[3], 'A changed translation');
  assert.match(review[5], /Previous decision needs review/);
});

test('imports explicit decisions only, skips stale sources and routes removals separately', () => {
  const data = fixture();
  const workbook = build(data);
  reviewerRow(workbook, 'fr', 'adminKey')[0] = REMOVE;
  reviewerRow(workbook, 'en', 'adminKey')[3] = 'Pending edit';
  const en = reviewerRow(workbook, 'en', 'boxKey');
  en[0] = true;
  en[3] = 'Approved edit';
  const ja = reviewerRow(workbook, 'ja', 'boxKey');
  ja[0] = true;
  ja[3] = '編集済み';
  ja[5] = 'Private note';
  reviewerRow(workbook, 'en', 'rareKey')[0] = true;
  data.inventory.entries.get('rareKey').values.fr = 'Nouveau texte';
  const result = planImport(
    { reviewers: workbook.reviewerLayouts },
    data.inventory,
  );
  assert.deepEqual(
    result.plans.map(({ key, language, newValue }) => [
      key,
      language,
      newValue,
    ]),
    [
      ['boxKey', 'en', 'Approved edit'],
      ['adminKey', 'en', 'Approved edit'],
      ['boxHelp', 'en', 'Approved edit'],
    ],
  );
  assert.deepEqual(result.removals, [{ key: 'adminKey', language: 'fr' }]);
  assert.equal(result.skipped.length, 2);
  assert.ok(!JSON.stringify(result).includes('Private note'));
  const rebuilt = build(data, next(workbook));
  assert.equal(reviewerRow(rebuilt, 'en', 'adminKey')[3], 'Pending edit');
  assert.equal(reviewerRow(rebuilt, 'en', 'rareKey')[0], false);
  assert.equal(reviewerRow(rebuilt, 'ja', 'boxKey')[5], 'Private note');
});

test('propagates corrections only to same-language twins with the same French source', () => {
  const data = fixture();
  const original = data.inventory.entries.get('boxKey');
  const twin = entry('boxTwin', 'box-sheet');
  twin.values = { ...original.values };
  twin.statuses.ja = { status: 'validated' };
  const differentSource = entry('differentSourceTwin', 'box-sheet');
  differentSource.values = { ...original.values, fr: 'Autre source' };
  data.inventory.entries.set(twin.key, twin);
  data.inventory.entries.set(differentSource.key, differentSource);
  data.inventory.sections.get('box-sheet').entries.set(twin.key, twin);
  data.inventory.sections
    .get('box-sheet')
    .entries.set(differentSource.key, differentSource);
  const workbook = build(data);
  const row = reviewerRow(workbook, 'ja', 'boxKey');
  row[0] = true;
  row[3] = '修正された訳';
  const result = planImport(
    { reviewers: workbook.reviewerLayouts },
    data.inventory,
  );
  const propagated = result.plans.find((plan) => plan.key === 'boxTwin');
  assert.equal(propagated.newValue, '修正された訳');
  assert.equal(propagated.propagatedFrom, 'boxKey');
  assert.equal(propagated.newStatus.status, 'validated');
  assert.ok(!result.plans.some((plan) => plan.key === 'differentSourceTwin'));
  assert.equal(
    result.plans.find((plan) => plan.key === 'boxKey').language,
    'ja',
  );
});

test('reports conflicting explicit twin corrections without propagating either value', () => {
  const data = fixture();
  const original = data.inventory.entries.get('boxKey');
  const twin = entry('boxTwin', 'box-sheet');
  twin.values = { ...original.values };
  data.inventory.entries.set(twin.key, twin);
  data.inventory.sections.get('box-sheet').entries.set(twin.key, twin);
  const workbook = build(data);
  for (const [key, value] of [
    ['boxKey', 'First correction'],
    ['boxTwin', 'Other correction'],
  ]) {
    const row = reviewerRow(workbook, 'en', key);
    row[0] = true;
    row[3] = value;
  }
  const result = planImport(
    { reviewers: workbook.reviewerLayouts },
    data.inventory,
  );
  assert.ok(
    result.skipped.some(({ reason }) =>
      reason.includes('conflicting twin corrections'),
    ),
  );
  assert.equal(
    result.plans.filter((plan) => ['boxKey', 'boxTwin'].includes(plan.key))
      .length,
    2,
  );
  assert.ok(
    !result.plans.some((plan) => plan.key === 'boxTwin' && plan.propagatedFrom),
  );
});

test('merged approvals leave the queue, notes reappear on re-review, and retired work stays private', () => {
  const data = fixture();
  const workbook = build(data);
  const entry = data.inventory.entries.get('rareKey');
  const row = reviewerRow(workbook, 'en', 'rareKey');
  row[0] = true;
  row[3] = 'Merged correction';
  row[5] = 'Keep this note';
  const [approved] = planImport(
    { reviewers: workbook.reviewerLayouts },
    data.inventory,
  ).plans;
  entry.values.en = approved.newValue;
  entry.statuses.en = approved.newStatus;
  const merged = build(data, next(workbook));
  assert.equal(reviewerRow(merged, 'en', 'rareKey'), undefined);
  entry.values.fr = 'New source';
  const reopened = build(data, next(merged));
  assert.equal(reviewerRow(reopened, 'en', 'rareKey')[5], 'Keep this note');
  data.inventory.entries.delete('rareKey');
  data.inventory.sections.get('dna').entries.delete('rareKey');
  const retired = build(data, next(reopened));
  assert.equal(reviewerRow(retired, 'en', 'rareKey'), undefined);
  assert.equal(referenceRow(retired, 'rareKey')[0], RETIRED_SECTION);
  assert.equal(
    retired.reviewNotes[
      retired.translations.indexOf(referenceRow(retired, 'rareKey'))
    ][5],
    'Keep this note',
  );
});

test('a Japanese approval requires both original source hashes', () => {
  const data = fixture();
  const workbook = build(data);
  const layout = tab(workbook, 'ja');
  const index = layout.reviewNotes.findIndex(
    (notes) => reviewKey(notes[1]) === 'boxKey',
  );
  layout.values[index][0] = true;
  layout.reviewNotes[index][1] = writeReviewNote(
    'boxKey',
    'ja',
    baseline(data.inventory.entries.get('boxKey'), 'ja'),
  );
  const result = planImport(
    { reviewers: workbook.reviewerLayouts },
    data.inventory,
  );
  assert.deepEqual(result.plans, []);
  assert.equal(result.skipped.length, 1);
});

test('nightly sync schedule and Monday import stay separated', () => {
  const workflow = (name) =>
    readFileSync(
      new URL(`../../.github/workflows/${name}.yml`, import.meta.url),
      'utf8',
    );
  const triggers = (name) =>
    workflow(name).split('\non:\n')[1].split('\npermissions:')[0];
  const sync = triggers('i18n-sheet-sync');
  assert.match(sync, /schedule:\s+- cron: "23 2 \* \* \*"/);
  assert.match(sync, /workflow_dispatch:/);
  assert.doesNotMatch(sync, /^ {2}push:/m);
  assert.match(triggers('i18n-sheet-import'), /23 7 \* \* 1/);
});

test('migration cannot rebase an old approval onto a changed repository target', () => {
  const data = fixture();
  const old = buildCatalogTabs(data.inventory, data.metadata);
  const row = referenceRow(old, 'boxKey');
  row[4] = 'New target';
  row[5] = DONE;
  data.inventory.entries.get('boxKey').values.en = 'New target';
  const workbook = build(data, {
    previousTranslations: old.translations,
    reviewNotes: old.reviewNotes,
  });
  const migrated = reviewerRow(workbook, 'en', 'boxKey');
  assert.equal(migrated[0], false);
  assert.equal(migrated[3], 'New target');
  assert.match(migrated[5], /Previous decision needs review/);
});

// The real legacy reference is the main tab before the reviewer split: it has
// no French validation column and keeps one shared "Correction" cell.
const legacyHeader = TRANSLATIONS_HEADER.filter((_, column) => column !== 3);
const legacy = (...rows) => [legacyHeader, ...rows];

test('first sync migrates the legacy reference without dropping reviewer work', () => {
  const data = fixture();
  const retirements = {
    renamedKey: 'boxKey',
    renamedKeyAlso: 'boxKey',
    retiredGone: 'removed',
  };
  const workbook = build(data, {
    retirements,
    previousTranslations: legacy(
      [
        'Fiche boîte',
        'renamedKey',
        'Français',
        'English',
        'Fait',
        'Renamed correction',
        '日本語',
        'Fait',
      ],
      [
        'Fiche boîte',
        'renamedKeyAlso',
        'Français',
        'English',
        'Fait',
        'Second correction',
        '日本語',
        'Fait',
      ],
      [
        'EXCLU — Django historique non routé',
        'django:gettext:Texte',
        'Texte',
        'Text',
        'Fait',
        '',
        '',
        '',
      ],
      ['Fiche boîte', 'unknownGone', 'Disparu', 'Gone', 'Fait', '', '', ''],
      ['Fiche boîte', 'retiredGone', 'Retiré', 'Retired', 'Fait', '', '', ''],
      [
        'Fiche boîte',
        'local:Old.tsx#title',
        'Ancien',
        'Old',
        'Fait',
        '',
        '',
        '',
      ],
      [
        'Fiche boîte',
        'inline:Old.tsx:12#label',
        'Ancien',
        'Old',
        'Fait',
        '',
        '',
        '',
      ],
    ),
    reviewNotes: [[], ['', '', '', '', '', 'Carried remark', '', '']],
  });
  // Renamed corrections and remarks become target-cell notes, not editable
  // text, and old approvals never carry as checked.
  const targetIndex = workbook.translations.findIndex(
    (row) => row[1] === 'boxKey',
  );
  const review = reviewerRow(workbook, 'en', 'boxKey');
  assert.equal(review[0], false);
  assert.equal(review[3], 'English');

  assert.match(workbook.reviewNotes[targetIndex][6], /Carried remark/);
  assert.match(
    workbook.reviewNotes[targetIndex][6],
    /renamedKey: Renamed correction/,
  );
  assert.match(
    workbook.reviewNotes[targetIndex][6],
    /renamedKeyAlso: Second correction/,
  );
  // Django rows and work-free rows leave the new tabs, and the archive keeps
  // the full old reference. The work-free rows are listed in the report.
  assert.equal(referenceRow(workbook, 'django:gettext:Texte'), undefined);
  assert.equal(referenceRow(workbook, 'unknownGone'), undefined);
  assert.equal(referenceRow(workbook, 'retiredGone'), undefined);
  assert.equal(referenceRow(workbook, 'local:Old.tsx#title'), undefined);
  assert.equal(referenceRow(workbook, 'inline:Old.tsx:12#label'), undefined);
  assert.deepEqual(workbook.retiredSkipped, [
    { key: 'unknownGone', section: 'Fiche boîte' },
    { key: 'retiredGone', section: 'Fiche boîte' },
    { key: 'local:Old.tsx#title', section: 'Fiche boîte' },
    { key: 'inline:Old.tsx:12#label', section: 'Fiche boîte' },
  ]);
});

test('first sync aborts before any write when a work-free key carries reviewer work', () => {
  const data = fixture();
  const retirements = { retiredBlocked: 'removed' };
  const previousTranslations = legacy(
    [
      'Fiche boîte',
      'blockedKey',
      'Bloqué',
      'Blocked',
      'Fait',
      'Needs triage',
      '',
      '',
    ],
    [
      'Fiche boîte',
      'retiredBlocked',
      'Retiré',
      'Retired',
      'En attente',
      'Also needs triage',
      '',
      '',
    ],
    [
      'Fiche boîte',
      'local:Old.tsx#title',
      'Ancien',
      'Old',
      'Fait',
      'Correction locale',
      '',
      '',
    ],
    [
      'Fiche boîte',
      'inline:Old.tsx:12#label',
      'Ancien',
      'Old',
      'Fait',
      '',
      '',
      '',
    ],
  );
  const before = JSON.stringify(previousTranslations);
  assert.throws(
    () => build(data, { retirements, previousTranslations }),
    (error) =>
      /blockedKey \(Fiche boîte\)/.test(error.message) &&
      /retiredBlocked \(Fiche boîte\)/.test(error.message) &&
      /local:Old\.tsx#title \(Fiche boîte\)/.test(error.message) &&
      !/inline:Old\.tsx:12#label/.test(error.message),
  );
  // The abort returns no workbook and leaves the caller's reference untouched.
  assert.equal(JSON.stringify(previousTranslations), before);
});

test('first sync refuses to migrate without the archive tab', () => {
  const data = fixture();
  const previousTranslations = legacy([
    'Fiche boîte',
    'unknownGone',
    'Disparu',
    'Gone',
    'Fait',
    '',
    '',
    '',
  ]);
  assert.throws(
    () => build(data, { previousTranslations, archiveTitle: undefined }),
    /archive tab is missing/,
  );
  for (const title of [archiveTitle, 'Traductions i18n (archive 2026-11)'])
    assert.doesNotThrow(() =>
      build(data, { previousTranslations, archiveTitle: title }),
    );
});
