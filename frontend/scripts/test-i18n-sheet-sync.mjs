import { buildReviewerWorkbook } from './i18n-sheet-reviewer-tabs.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { validatedChanges } from './check-i18n-sections.mjs';
import { readSections, sha256 } from './i18n-sections.mjs';
import {
  buildCatalogTabs,
  readSheetSectionMetadata,
  SECTIONS_HEADER,
  TRANSLATIONS_HEADER,
} from './i18n-sheet-catalog.mjs';
import {
  applyImport,
  planImport,
  readSheetSnapshot,
  replaceSectionValue,
  serializeStringLiteral,
} from './i18n-sheet-sync.mjs';

const scriptsDirectory = fileURLToPath(new URL('./', import.meta.url));
const fixtureDirectory = join(scriptsDirectory, 'fixtures', 'i18n-sheet-sync');
const cliPath = join(scriptsDirectory, 'i18n-sheet-sync-cli.mjs');
const order = ['demo-widgets', 'demo-alpha'];
const inventory = () => readSections(fixtureDirectory);
const metadata = readSheetSectionMetadata(fixtureDirectory);
const columns = { fr: 2, en: 4, ja: 7 };
const remarkColumn = 6;
const archiveTitle = 'Traductions i18n (archive 2026-11, avant bot)';
const hintKey = 'demoWidgetHint';
const editedJapanese = '  ヘルプ: {name} (v2)\n';
const sectionPath = 'src/i18n/sections/demo-widgets.ts';
const statusPath = 'src/i18n/status/demo-widgets.json';

function catalog(data = inventory(), options = {}) {
  return buildCatalogTabs(data, metadata, { order, ...options });
}

function rowFor(values, key) {
  const row = values.find((row) => row[1] === key);
  assert.ok(row, `expected a catalog row for ${key}`);
  return row;
}

function approve(values, key, language, text) {
  const row = rowFor(values, key);
  const column = columns[language];
  if (text !== undefined) row[column] = text;
  row[column + 1] = 'Fait';
}

function reviewSnapshot(layout, keys) {
  const values = [];
  const reviewNotes = [];
  let section = '';
  let emittedSection = '';
  layout.translations.forEach((row, i) => {
    if (i === 0) {
      values.push([...row]);
    } else {
      if (row[0]) section = row[0];
      if (!keys.includes(row[1])) return;
      values.push([emittedSection === section ? '' : section, ...row.slice(1)]);
      emittedSection = section;
    }
    reviewNotes.push([...(layout.reviewNotes[i] ?? [])]);
  });
  return { values, reviewNotes };
}

function cleanSnapshot(data = inventory()) {
  const snapshot = reviewSnapshot(catalog(data), [hintKey, 'demoWidgetNotice']);
  approve(snapshot.values, hintKey, 'en');
  approve(snapshot.values, hintKey, 'ja', editedJapanese);
  approve(snapshot.values, 'demoWidgetNotice', 'en');
  return { ...snapshot, archiveTitle };
}

const planPairs = (plans) =>
  plans.map(({ key, language }) => `${key}.${language}`).sort();

function withTemporaryCopy(callback) {
  const directory = mkdtempSync(join(tmpdir(), 'polypbase-sheet-sync-'));
  try {
    const copy = join(directory, 'frontend');
    cpSync(fixtureDirectory, copy, { recursive: true });
    return callback(copy);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Pass only the environment needed by the local CLI, never credentials.
const bareEnv = { PATH: process.env.PATH };

function runCli(args, env = bareEnv) {
  return execFileSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    env,
  });
}

function saveSnapshot(directory, snapshot) {
  const path = join(directory, 'main-snapshot.json');
  writeFileSync(path, JSON.stringify(snapshot));
  return path;
}

test('catalog follows journey order, sorts keys, merges groups and retains remarks by section name', () => {
  const data = inventory();
  for (const section of data.sections.values())
    section.entries = new Map([...section.entries].reverse());
  const { translations, sections, merges, unknownSections } = catalog(data, {
    locale: 'en_US',
    previousSections: [
      SECTIONS_HEADER,
      ['Alpha de démonstration', '', '', '', 0],
      ['Django — exemple', '', '', '', 'not part of the frontend'],
      [
        'Widgets de démonstration',
        'old description',
        '',
        '',
        'Keep this verbatim.',
      ],
    ],
  });
  assert.deepEqual(translations[0], [
    'Section',
    'Keys',
    '🇫🇷',
    'Validation 🇫🇷',
    '🇬🇧',
    'Validation 🇬🇧',
    'Correction',
    '🇯🇵',
    'Validation 🇯🇵',
  ]);
  assert.ok(translations.every((row) => row.length === 9));
  assert.deepEqual(
    translations.slice(1).map((row) => row.slice(0, 2)),
    [
      ['Widgets de démonstration', 'demoWidgetCount'],
      ['', 'demoWidgetDone'],
      ['', 'demoWidgetEnOnly'],
      ['', 'demoWidgetFormula'],
      ['', hintKey],
      ['', 'demoWidgetNotice'],
      ['Alpha de démonstration', 'demoAlphaA'],
      ['', 'demoAlphaZ'],
    ],
  );
  assert.deepEqual(
    translations.slice(1).map((row) => [row[3], row[5], row[6], row[8]]),
    [
      ['Fait', 'À vérifier', '', 'À vérifier'],
      ['Fait', 'Fait', '', 'Fait'],
      ['Fait', 'À vérifier', '', ''],
      ['Fait', 'À vérifier', '', 'À vérifier'],
      ['Fait', 'À vérifier', '', 'À vérifier'],
      ['Fait', 'À vérifier', '', 'Fait'],
      ['Fait', 'Fait', '', ''],
      ['Fait', 'Fait', '', ''],
    ],
  );
  assert.deepEqual(sections[0], SECTIONS_HEADER);
  assert.deepEqual(
    sections.slice(1).map((row) => [row[0], row[1], ...row.slice(4)]),
    [
      [
        'Widgets de démonstration',
        'Suivi des widgets de test.',
        'Keep this verbatim.',
        true,
        2,
        7,
      ],
      ['Alpha de démonstration', 'Section de test.', 0, true, 8, 9],
    ],
  );
  assert.deepEqual(merges, [
    [2, 7],
    [8, 9],
  ]);
  assert.deepEqual(unknownSections, []);
  for (const [status, text, formula] of [
    ['F', 'E', sections[1][2]],
    ['I', 'H', sections[1][3]],
  ]) {
    const tab = "'Traductions i18n'!";
    assert.ok(formula.startsWith('='));
    assert.ok(
      formula.includes(
        `COUNTIFS(${tab}${status}2:${status}7,"Fait",${tab}${text}2:${text}7,"<>")`,
      ),
    );
    assert.match(formula, /\/6\)/);
  }
});

test('archive orders old keys ahead of new keys even when its section cells are blank', () => {
  const { translations, sections } = catalog(inventory(), {
    locale: 'fr_FR',
    archiveRows: [
      TRANSLATIONS_HEADER,
      ['', hintKey],
      ['', 'demoWidgetCount'],
      ['', 'retiredKey'],
    ],
  });
  assert.deepEqual(
    translations.slice(1, 5).map((row) => row[1]),
    [hintKey, 'demoWidgetCount', 'demoWidgetDone', 'demoWidgetEnOnly'],
  );
  assert.match(sections[1][2], /COUNTIFS\([^)]*;"Fait";[^)]*;"<>"\)/);
});

test('a note-free legacy main tab keeps removed rows across syncs without importing them', () => {
  const data = inventory();
  const oldRows = [
    ['Ancienne section', 'removedOne', 'Ancien', 'Old', '', '', '以前', ''],
    ['', 'removedTwo', 'Abandonné', 'Obsolete', '', '', '', ''],
  ];
  const first = catalog(data, {
    previousTranslations: [
      TRANSLATIONS_HEADER.filter((_, column) => column !== columns.fr + 1),
      ...oldRows,
    ],
  });
  const expected = [
    [
      "Retirées de l'app",
      'removedOne',
      'Ancien',
      '',
      'Old',
      '',
      '',
      '以前',
      '',
    ],
    ['', 'removedTwo', 'Abandonné', '', 'Obsolete', '', '', '', ''],
  ];
  assert.deepEqual(first.translations.slice(-2), expected);

  const second = catalog(data, {
    previousTranslations: first.translations,
    reviewNotes: first.reviewNotes,
  });
  assert.deepEqual(second.translations.slice(-2), expected);

  approve(second.translations, 'removedOne', 'en');
  approve(second.translations, 'removedTwo', 'en');
  approve(second.translations, hintKey, 'en');
  const { plans, refused, skipped } = planImport(
    { values: second.translations, reviewNotes: second.reviewNotes },
    data,
  );
  assert.deepEqual(planPairs(plans), [`${hintKey}.en`]);
  assert.deepEqual(refused, []);
  assert.deepEqual(skipped, []);
});

test('legacy decisions and private remarks migrate before deleting either old review tab', () => {
  const data = inventory();
  const legacy = readSheetSnapshot(
    join(fixtureDirectory, 'sheet-tab.json'),
  ).values;
  const [header, approval, remark, stale, retired] = legacy;
  const previous = catalog(data);
  rowFor(previous.translations, hintKey)[remarkColumn] = 'Existing remark';
  const rebuilt = catalog(data, {
    previousTranslations: previous.translations,
    reviewNotes: previous.reviewNotes,
    legacyRows: [header, approval, stale],
    legacyBackupRows: [header, remark],
  });
  assert.equal(rowFor(rebuilt.translations, hintKey)[columns.en + 1], 'Fait');
  assert.equal(
    rowFor(rebuilt.translations, hintKey)[remarkColumn],
    'Existing remark\n[EN] looks good\n[JA] à relire',
  );
  assert.equal(
    rowFor(rebuilt.translations, 'demoWidgetNotice')[columns.en + 1],
    'À vérifier',
  );
  assert.throws(
    () => catalog(data, { legacyRows: [header, retired] }),
    /no matching repository translation/,
  );
});

test('catalog reports unconfigured sections and does not merge an empty or single-row group', () => {
  const data = inventory();
  data.sections.set('demo-empty', { entries: new Map() });
  data.sections.get('demo-alpha').entries.delete('demoAlphaZ');
  const { translations, sections, merges, unknownSections } = buildCatalogTabs(
    data,
    {
      ...metadata,
      'demo-empty': ['Section vide', 'Sans clés.'],
    },
    { order: ['demo-empty', 'demo-widgets'] },
  );
  assert.deepEqual(unknownSections, ['demo-alpha']);
  assert.deepEqual(sections[1].slice(-2), ['', '']);
  assert.match(sections[1][2], /TEXT\(0[,;]"0%"\)/);
  assert.match(sections[1][3], /TEXT\(0[,;]"0%"\)/);
  assert.deepEqual(sections.at(-1).slice(-2), [8, 8]);
  assert.equal(translations.at(-1)[1], 'demoAlphaA');
  assert.deepEqual(merges, [[2, 7]]);
});

test('export preserves pending reviewer text and decisions by key, not row number', () => {
  const previous = catalog(inventory(), { order: [...order].reverse() });
  const hint = rowFor(previous.translations, hintKey);
  approve(
    previous.translations,
    hintKey,
    'en',
    '  Help for {name} (reviewed).  ',
  );
  hint[columns.ja] = editedJapanese;
  hint[columns.ja + 1] = 'Refusé';
  const rebuilt = catalog(inventory(), {
    previousTranslations: previous.translations,
    reviewNotes: previous.reviewNotes,
  });
  assert.deepEqual(rowFor(rebuilt.translations, hintKey).slice(columns.en), [
    hint[columns.en],
    'Fait',
    '',
    editedJapanese,
    'Refusé',
  ]);
  assert.deepEqual(rebuilt.sourceChanges, []);
  const { plans, refused } = planImport(
    {
      values: rebuilt.translations,
      reviewNotes: rebuilt.reviewNotes,
    },
    inventory(),
  );
  assert.deepEqual(refused, []);
  assert.deepEqual(planPairs(plans), [`${hintKey}.en`]);
  assert.equal(plans[0].newValue, hint[columns.en]);
});

for (const [source, language] of [
  ['fr', 'en'],
  ['en', 'ja'],
]) {
  test(`a changed repository ${source.toUpperCase()} source resets pending ${language.toUpperCase()} approval without dropping text`, () => {
    const data = inventory();
    const previous = catalog(data);
    const text =
      language === 'en' ? '  Revised help for {name}.  ' : editedJapanese;
    approve(previous.translations, hintKey, language, text);
    data.entries.get(hintKey).values[source] += ' (new source)';
    // JA must be compared with the repo EN, not the editable EN cell.
    if (language === 'ja')
      rowFor(previous.translations, hintKey)[columns.en] =
        data.entries.get(hintKey).values.en;
    const rebuilt = catalog(data, {
      previousTranslations: previous.translations,
      reviewNotes: previous.reviewNotes,
    });
    const row = rowFor(rebuilt.translations, hintKey);
    assert.equal(row[columns[language]], text);
    assert.equal(row[columns[language] + 1], 'À vérifier');
    assert.ok(rebuilt.sourceChanges.length > 0);
  });
}

test('import applies Fait to main text, ignoring Correction and Refusé', () => {
  const data = inventory();
  const snapshot = cleanSnapshot(data);
  const row = rowFor(snapshot.values, hintKey);
  row[remarkColumn] = '=privateHistoricalCorrection()';
  row[columns.en] = 0;
  row[columns.en + 1] = 'Refusé';
  const { plans, refused } = planImport(snapshot, data);
  assert.deepEqual(refused, []);
  assert.deepEqual(planPairs(plans), [`${hintKey}.ja`, 'demoWidgetNotice.en']);
  const edit = plans.find(({ language }) => language === 'ja');
  assert.equal(edit.newValue, editedJapanese);
  assert.equal(edit.newStatus.sheet_text_sha256, sha256(editedJapanese));
});

test('import rejects the old queue schema', () => {
  const queue = readSheetSnapshot(join(fixtureDirectory, 'sheet-tab.json'));
  assert.throws(() => planImport(queue, inventory()), /header|schema/i);
});

test('an approval without its baseline note cannot be imported', () => {
  const snapshot = reviewSnapshot(catalog(), [hintKey]);
  approve(snapshot.values, hintKey, 'en', 'Revised help for {name}.');
  snapshot.reviewNotes[1][columns.en] = '';
  assert.deepEqual(planImport(snapshot, inventory()).plans, []);
});

for (const [label, invalid] of [
  ['a formula', '=TEXT(1,"{name}")'],
  ['a number', 0],
  ['a boolean', false],
  ['a missing placeholder', 'Help with no name.'],
  ['an extra placeholder', 'Help for {name} and {extra}.'],
  ['malformed braces', 'Help for {name} and {oops.'],
  ['a middle dot', 'Help · {name}'],
]) {
  test(`import refuses ${label} in a Fait target`, () => {
    const snapshot = reviewSnapshot(catalog(), [hintKey]);
    approve(snapshot.values, hintKey, 'en', invalid);
    const { plans, refused } = planImport(snapshot, inventory());
    assert.deepEqual(plans, []);
    assert.equal(refused.length, 1);
  });
}

for (const [changedLanguage, approvedLanguage] of [
  ['fr', 'en'],
  ['en', 'ja'],
  ['ja', 'ja'],
  ['en', 'en'],
]) {
  test(`import skips a ${approvedLanguage.toUpperCase()} approval after repository ${changedLanguage.toUpperCase()} drift`, () => {
    const data = inventory();
    const snapshot = reviewSnapshot(catalog(data), [hintKey]);
    approve(snapshot.values, hintKey, approvedLanguage);
    const row = rowFor(snapshot.values, hintKey);
    data.entries.get(hintKey).values[changedLanguage] += ' (changed in repo)';
    if (
      changedLanguage === 'fr' ||
      (changedLanguage === 'en' && approvedLanguage === 'ja')
    )
      row[columns[changedLanguage]] =
        data.entries.get(hintKey).values[changedLanguage];
    if (changedLanguage === approvedLanguage)
      row[columns[approvedLanguage]] = 'Stale reviewer text for {name}.';
    const { plans, refused, skipped } = planImport(snapshot, data);
    assert.deepEqual(plans, []);
    assert.deepEqual(refused, []);
    assert.ok(skipped.length > 0);
  });
}

test('import reports moved and removed keys without applying them to replacements', () => {
  const snapshot = reviewSnapshot(catalog(), [hintKey]);
  const row = snapshot.values[1];
  row[columns.en + 1] = 'Fait';
  row[1] = 'demoWidgetRetired';
  snapshot.values.push([...row]);
  snapshot.values[2][1] = 'demoWidgetRemoved';
  snapshot.reviewNotes.push([...snapshot.reviewNotes[1]]);
  const { plans, refused, skipped } = planImport(snapshot, inventory(), {
    demoWidgetRetired: hintKey,
    demoWidgetRemoved: 'removed',
  });
  assert.deepEqual(plans, []);
  assert.deepEqual(refused, []);
  assert.ok(
    skipped.some(
      ({ retiredKey, reason }) =>
        retiredKey === 'demoWidgetRetired' && reason.includes(hintKey),
    ),
  );
  assert.ok(
    skipped.some(({ retiredKey }) => retiredKey === 'demoWidgetRemoved'),
  );
});

test('import apply updates only the edited literal and review records; dry-run writes nothing', () => {
  withTemporaryCopy((copy) => {
    const data = readSections(copy);
    const { plans, refused } = planImport(cleanSnapshot(data), data);
    assert.deepEqual(refused, []);
    assert.deepEqual(planPairs(plans), [
      `${hintKey}.en`,
      `${hintKey}.ja`,
      'demoWidgetNotice.en',
    ]);
    const sectionBefore = readFileSync(join(copy, sectionPath), 'utf8');
    const statusBefore = readFileSync(join(copy, statusPath), 'utf8');
    const dry = applyImport(plans, copy, { write: false });
    assert.equal(readFileSync(join(copy, sectionPath), 'utf8'), sectionBefore);
    assert.equal(readFileSync(join(copy, statusPath), 'utf8'), statusBefore);
    assert.deepEqual(dry.counts, { validated: 2, corrections: 1 });

    applyImport(plans, copy, { write: true });
    const after = readSections(copy);
    assert.deepEqual(after.warnings, []);
    const hint = after.entries.get(hintKey);
    assert.equal(hint.values.ja, editedJapanese);
    assert.deepEqual(hint.statuses.en, {
      status: 'validated',
      source_sha256: sha256(hint.values.fr),
      reviewer: 'english-reviewer',
    });
    assert.deepEqual(hint.statuses.ja, {
      status: 'validated',
      source_sha256: sha256(hint.values.en),
      reviewer: 'japanese-reviewer',
      sheet_text_sha256: sha256(editedJapanese),
    });
    const notice = after.entries.get('demoWidgetNotice');
    assert.equal(notice.statuses.en.status, 'validated');
    assert.equal(notice.statuses.en.source_sha256, sha256(notice.values.fr));
    const statusAfter = readFileSync(join(copy, statusPath), 'utf8');
    assert.equal(statusAfter.includes('\r\n'), statusBefore.includes('\r\n'));
    assert.equal(statusAfter.endsWith('\n'), statusBefore.endsWith('\n'));
    assert.equal(
      readFileSync(join(copy, sectionPath), 'utf8'),
      sectionBefore.replace(
        "'ヘルプ: {name}'",
        serializeStringLiteral(editedJapanese),
      ),
    );
    assert.deepEqual(planImport(cleanSnapshot(after), after).plans, []);
  });
});

test('a French Fait edit resets both dependent review records with current source hashes', () => {
  withTemporaryCopy((copy) => {
    const before = readSections(copy);
    const key = 'demoWidgetDone';
    const original = before.entries.get(key);
    assert.equal(original.statuses.en.status, 'validated');
    assert.equal(original.statuses.ja.status, 'validated');
    const snapshot = reviewSnapshot(catalog(before), [key]);
    const revised = 'Le widget est prêt.';
    approve(snapshot.values, key, 'fr', revised);
    approve(snapshot.values, key, 'en', 'The widget is ready.');
    approve(snapshot.values, key, 'ja', 'ウィジェットの準備ができました。');

    const { plans, refused } = planImport(snapshot, before);
    assert.deepEqual(refused, []);
    assert.deepEqual(planPairs(plans), [`${key}.fr`]);
    applyImport(plans, copy, { write: true });

    const after = readSections(copy);
    assert.deepEqual(after.warnings, before.warnings);
    const updated = after.entries.get(key);
    assert.deepEqual(updated.values, { ...original.values, fr: revised });
    assert.deepEqual(updated.statuses, {
      fr: {
        status: 'validated',
        source_sha256: sha256(revised),
        reviewer: 'french-reviewer',
        sheet_text_sha256: sha256(revised),
      },
      en: { status: 'ai', source_sha256: sha256(revised) },
      ja: { status: 'ai', source_sha256: sha256(original.values.en) },
    });
  });
});

test('a sheet edit of validated EN passes delta only for the authorized import pair', () => {
  withTemporaryCopy((copy) => {
    const before = readSections(copy);
    const key = 'demoAlphaA';
    const snapshot = reviewSnapshot(catalog(before), [key]);
    const revised = '  Reviewed alpha  ';
    approve(snapshot.values, key, 'en', revised);
    const { plans, refused } = planImport(snapshot, before);
    assert.deepEqual(refused, []);
    assert.deepEqual(planPairs(plans), [`${key}.en`]);
    applyImport(plans, copy, { write: true });
    const after = readSections(copy);
    assert.equal(
      after.entries.get(key).statuses.en.sheet_text_sha256,
      sha256(revised),
    );
    assert.equal(validatedChanges(before, after).length, 1);
    assert.deepEqual(
      validatedChanges(
        before,
        after,
        undefined,
        (candidate, language) => candidate === key && language === 'en',
      ),
      [],
    );
  });
});

test('section value replacement splices only the string literal', () => {
  const source =
    "export const demo = {\n  key: { fr: 'a', en: \"b'c\\d\" },\n};\n";
  const replaced = replaceSectionValue(
    source,
    'demo.ts',
    'key',
    'en',
    "x'y\nz",
  );
  assert.equal(
    replaced.source,
    "export const demo = {\n  key: { fr: 'a', en: 'x\\'y\\nz' },\n};\n",
  );
});

test('CLI export dry-run shows layout, not cell values or the spreadsheet ID', () => {
  const id = 'private-test-spreadsheet-id';
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [cliPath, 'export', '--frontend', fixtureDirectory],
    { encoding: 'utf8', env: { ...bareEnv, I18N_SHEET_SPREADSHEET_ID: id } },
  );
  assert.equal(status, 0, stderr);
  const output = stdout + stderr;
  assert.match(output, /dry-run/i);
  assert.match(output, /Traductions i18n/);
  assert.match(output, /Sections/);
  assert.match(output, /\b8\b/);
  assert.match(output, /Alpha de démonstration/);
  assert.match(output, /Widgets de démonstration/);
  assert.match(output, /\b(?:2\D{1,8}7|4\D{1,8}9)\b/);
  assert.match(output, /merg/i);
  assert.match(output, /backup|sauvegarde/i);
  for (const privateValue of [
    id,
    hintKey,
    'Aide pour {name}.',
    'Help for {name}.',
    'ヘルプ: {name}',
    'COUNTIFS(',
  ])
    assert.ok(!output.includes(privateValue), `dry-run leaked ${privateValue}`);
});

test('CLI export accepts a local main snapshot without printing reviewer content', () => {
  withTemporaryCopy((copy) => {
    const snapshot = cleanSnapshot();
    const historicalCorrection = 'Private historical correction';
    rowFor(snapshot.values, hintKey)[remarkColumn] = historicalCorrection;
    const path = saveSnapshot(copy, snapshot);
    assert.deepEqual(readSheetSnapshot(path), snapshot);
    const output = runCli([
      'export',
      '--dry-run',
      '--frontend',
      copy,
      '--previous',
      path,
    ]);
    assert.match(output, /Traductions i18n/);
    assert.ok(!output.includes(historicalCorrection));
    assert.ok(!output.includes(editedJapanese.trim()));
  });
});

function reviewerSnapshot(copy, snapshot) {
  const inventory = readSections(copy);
  const metadata = readSheetSectionMetadata(copy);
  const { reviewerLayouts } = buildReviewerWorkbook(inventory, metadata, {
    previousTranslations: snapshot.values,
    reviewNotes: snapshot.reviewNotes,
    archiveTitle,
  });
  return { reviewers: reviewerLayouts };
}
test('CLI import dry-run rejects invalid Fait text without changing either file', () => {
  withTemporaryCopy((copy) => {
    const snapshot = cleanSnapshot();
    approve(snapshot.values, hintKey, 'en', 'Help without its placeholder.');
    const path = saveSnapshot(copy, reviewerSnapshot(copy, snapshot));
    const paths = [sectionPath, statusPath].map((path) => join(copy, path));
    const before = paths.map((path) => readFileSync(path, 'utf8'));
    assert.throws(
      () => runCli(['import', '--from', path, '--frontend', copy]),
      (error) => error.status === 1 && /refused/i.test(error.stdout),
    );
    assert.deepEqual(
      paths.map((path) => readFileSync(path, 'utf8')),
      before,
    );
  });
});

test('CLI import applies a local snapshot and publishes only key and language in the automation summary', () => {
  withTemporaryCopy((copy) => {
    const summary = join(copy, 'summary.json');
    const snapshot = cleanSnapshot();
    const privateCorrection = 'Private reviewer input from the old workflow';
    rowFor(snapshot.values, hintKey)[remarkColumn] = privateCorrection;
    const snapshotPath = saveSnapshot(copy, reviewerSnapshot(copy, snapshot));
    const output = runCli([
      'import',
      '--from',
      snapshotPath,
      '--apply',
      '--pr-summary',
      summary,
      '--frontend',
      copy,
    ]);
    const pairs = JSON.parse(readFileSync(summary, 'utf8'));
    assert.deepEqual(
      pairs.sort(
        (a, b) =>
          a.key.localeCompare(b.key) || a.language.localeCompare(b.language),
      ),
      [
        { key: hintKey, language: 'en' },
        { key: hintKey, language: 'ja' },
        { key: 'demoWidgetNotice', language: 'en' },
      ],
    );
    assert.ok(!output.includes(privateCorrection));
    assert.ok(!output.includes(editedJapanese.trim()));
    const hint = readSections(copy).entries.get(hintKey);
    assert.equal(hint.values.ja, editedJapanese);
    assert.equal(hint.statuses.ja.status, 'validated');
  });
});

test('CLI import fails when the retirement map is missing', () => {
  withTemporaryCopy((copy) => {
    const path = saveSnapshot(copy, cleanSnapshot());
    rmSync(join(copy, 'src/i18n/key-retirements.json'));
    assert.throws(
      () => runCli(['import', '--from', path, '--frontend', copy]),
      (error) =>
        error.status === 1 &&
        /ENOENT.+key-retirements\.json/.test(error.stderr),
    );
  });
});

test('CLI rejects invalid argument combinations', () => {
  assert.throws(
    () => runCli(['import', '--frontend', fixtureDirectory]),
    /exactly one of --from/,
  );
  assert.throws(
    () => runCli(['export', '--from', 'x.json']),
    /does not take --from/,
  );
  assert.throws(
    () => runCli(['export', '--apply', '--previous', 'x.json']),
    /--previous is only used/,
  );
});
