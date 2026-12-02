import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

import {
  SHEET_HEADER,
  TAB_TITLE,
  applyImport,
  buildReviewQueue,
  buildSheetRows,
  formatExportDryRun,
  parseSheetValues,
  planImport,
  readSheetSnapshot,
  replaceSectionValue,
  serializeStringLiteral,
} from './i18n-sheet-sync.mjs';
import { readSections, sha256 } from './i18n-sections.mjs';
import {
  buildCatalogTabs,
  readSheetSectionMetadata,
  SECTIONS_HEADER,
  TRANSLATIONS_HEADER,
} from './i18n-sheet-catalog.mjs';

const scriptsDirectory = fileURLToPath(new URL('./', import.meta.url));
const fixtureDirectory = join(scriptsDirectory, 'fixtures', 'i18n-sheet-sync');
const fixture = (name) => join(fixtureDirectory, name);
const cliPath = join(scriptsDirectory, 'i18n-sheet-sync-cli.mjs');

const inventory = () => readSections(fixtureDirectory);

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

// Stripped environment: no Google credentials, so any Google call would fail.
const bareEnv = { PATH: process.env.PATH };

function runCli(args, env = bareEnv) {
  return execFileSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    env,
  });
}

test('queue building: ai, hash mismatch, validated skipped', () => {
  const queue = buildReviewQueue(inventory());
  const ids = queue.map((row) => `${row.key}.${row.language}`);
  assert.deepEqual(ids, [
    'demoWidgetCount.en',
    'demoWidgetCount.ja',
    'demoWidgetEnOnly.en',
    'demoWidgetFormula.en',
    'demoWidgetFormula.ja',
    'demoWidgetHint.en',
    'demoWidgetHint.ja',
    'demoWidgetNotice.en',
  ]);
  const byId = new Map(ids.map((id, i) => [id, queue[i]]));
  assert.equal(byId.get('demoWidgetCount.en').reason, 'AI text');
  assert.equal(byId.get('demoWidgetCount.en').role, 'english-reviewer');
  assert.equal(byId.get('demoWidgetCount.ja').reason, 'AI text');
  assert.equal(byId.get('demoWidgetCount.ja').role, 'japanese-reviewer');
  assert.equal(byId.get('demoWidgetNotice.en').reason, 'source changed');
  assert.equal(
    byId.get('demoWidgetNotice.en').frSource,
    'Notification du widget.',
  );
  // Validated with a matching hash is never queued; JA absent means no JA row.
  assert.ok(!ids.includes('demoWidgetDone.en'));
  assert.ok(!ids.includes('demoWidgetDone.ja'));
  assert.ok(!ids.includes('demoWidgetNotice.ja'));
  assert.ok(!ids.includes('demoWidgetEnOnly.ja'));
});

test('catalog groups and sorts every key, keeps remarks by display name, and writes exact progress formulas', () => {
  const data = inventory();
  data.sections = new Map([...data.sections].reverse());
  for (const section of data.sections.values())
    section.entries = new Map([...section.entries].reverse());
  const { translations, sections } = buildCatalogTabs(
    data,
    readSheetSectionMetadata(fixtureDirectory),
    [
      SECTIONS_HEADER,
      [
        'Widgets de démonstration',
        'old description',
        '',
        '',
        'Keep this verbatim.',
      ],
      ['Django — exemple', '', '', '', 'not part of the frontend'],
      ['Alpha de démonstration', '', '', '', 0],
    ],
  );
  assert.deepEqual(translations[0], TRANSLATIONS_HEADER);
  assert.deepEqual(
    translations.slice(1).map((row) => row.slice(0, 2)),
    [
      ['Alpha de démonstration', 'demoAlphaA'],
      ['', 'demoAlphaZ'],
      ['Widgets de démonstration', 'demoWidgetCount'],
      ['', 'demoWidgetDone'],
      ['', 'demoWidgetEnOnly'],
      ['', 'demoWidgetFormula'],
      ['', 'demoWidgetHint'],
      ['', 'demoWidgetNotice'],
    ],
  );
  assert.deepEqual(
    translations.slice(1).map((row) => [row[4], row[5], row[7]]),
    [
      ['Fait', '', ''],
      ['Fait', '', ''],
      ['À vérifier', '', 'À vérifier'],
      ['Fait', '', 'Fait'],
      ['À vérifier', '', ''],
      ['À vérifier', '', 'À vérifier'],
      ['À vérifier', '', 'À vérifier'],
      ['À vérifier', '', 'Fait'],
    ],
  );
  assert.deepEqual(sections[0], SECTIONS_HEADER);
  assert.deepEqual(
    sections.slice(1).map((row) => [row[0], row[1], ...row.slice(4)]),
    [
      ['Alpha de démonstration', 'Section de test.', 0, true, 2, 3],
      [
        'Widgets de démonstration',
        'Suivi des widgets de test.',
        'Keep this verbatim.',
        true,
        4,
        9,
      ],
    ],
  );
  assert.equal(
    sections[1][2],
    `=REPT("█",ROUND((COUNTIFS('Traductions i18n'!E2:E3,"Fait",'Traductions i18n'!D2:D3,"<>")/2)*10,0))&REPT("░",10-ROUND((COUNTIFS('Traductions i18n'!E2:E3,"Fait",'Traductions i18n'!D2:D3,"<>")/2)*10,0))&" "&TEXT((COUNTIFS('Traductions i18n'!E2:E3,"Fait",'Traductions i18n'!D2:D3,"<>")/2),"0%")`,
  );
  assert.equal(
    sections[2][3],
    `=REPT("█",ROUND((COUNTIFS('Traductions i18n'!H4:H9,"Fait",'Traductions i18n'!G4:G9,"<>")/6)*10,0))&REPT("░",10-ROUND((COUNTIFS('Traductions i18n'!H4:H9,"Fait",'Traductions i18n'!G4:G9,"<>")/6)*10,0))&" "&TEXT((COUNTIFS('Traductions i18n'!H4:H9,"Fait",'Traductions i18n'!G4:G9,"<>")/6),"0%")`,
  );
});

test('an empty repo section gets a section row but no translation range', () => {
  const data = inventory();
  data.sections.set('demo-empty', { entries: new Map() });
  const { translations, sections } = buildCatalogTabs(data, {
    ...readSheetSectionMetadata(fixtureDirectory),
    'demo-empty': ['Section vide', 'Sans clés.'],
  });
  const empty = '=REPT("░",10)&" "&TEXT(0,"0%")';
  assert.deepEqual(sections[2], [
    'Section vide',
    'Sans clés.',
    empty,
    empty,
    '',
    true,
    '',
    '',
  ]);
  assert.equal(translations.length, data.entries.size + 1);
  assert.deepEqual(sections[3].slice(-2), [4, 9]);
});

test('sheet rows: carry-over of reviewer columns and loss of Done', () => {
  const queue = buildReviewQueue(inventory());
  const previous = parseSheetValues(
    readSheetSnapshot(fixture('sheet-tab.json')),
  ).rows;
  const { rows, changes } = buildSheetRows(queue, previous);
  assert.deepEqual(rows[0], SHEET_HEADER);
  const rowOf = (key, language) =>
    rows.find((row) => row[1] === key && row[2] === language);
  // Unchanged source and text: reviewer cells are carried over.
  assert.deepEqual(rowOf('demoWidgetHint', 'en').slice(7), [
    'Done',
    '',
    'looks good',
  ]);
  assert.deepEqual(rowOf('demoWidgetHint', 'ja').slice(7), [
    '',
    '',
    'à relire',
  ]);
  // Changed text: the old Done is lost, reviewer columns are blank.
  assert.deepEqual(rowOf('demoWidgetNotice', 'en').slice(7), ['', '', '']);
  assert.equal(rowOf('demoWidgetNotice', 'en')[3], 'source changed');
  const kinds = Object.fromEntries(changes.map((c) => [c.id, c.kind]));
  assert.equal(kinds['demo-widgets demoWidgetHint en'], 'carried');
  assert.equal(kinds['demo-widgets demoWidgetNotice en'], 'lost-done');
  assert.equal(kinds['demo-widgets demoWidgetRetired en'], 'removed');
  assert.equal(kinds['demo-widgets demoWidgetCount en'], 'added');
});

test('dry-run output prints the exact rows and planned changes', () => {
  const queue = buildReviewQueue(inventory());
  const previous = parseSheetValues(
    readSheetSnapshot(fixture('sheet-tab.json')),
  ).rows;
  const { rows, changes } = buildSheetRows(queue, previous);
  const output = formatExportDryRun({
    rows,
    changes,
    spreadsheetId: undefined,
    previous: true,
  });
  assert.match(output, /export \(dry-run\)/);
  assert.match(output, /Spreadsheet: \(unset\) {2}Tab: À vérifier/);
  assert.match(output, /demo-widgets\tdemoWidgetNotice\ten\tsource changed/);
  assert.match(
    output,
    /carried over reviewer cells: demo-widgets demoWidgetHint en/,
  );
  assert.match(
    output,
    /lost Done \(text changed\): demo-widgets demoWidgetNotice en/,
  );
  assert.match(output, /removed: demo-widgets demoWidgetRetired en/);
  assert.match(output, /no Google call was made/);
});

test('import planning: done, correction, refusals, skips', () => {
  const { plans, refused, skipped } = planImport(
    readSheetSnapshot(fixture('import-tab.json')),
    inventory(),
  );
  const planOf = (key, language) =>
    plans.find((p) => p.key === key && p.language === language);
  // Done with no correction: validated with the current source hash and role.
  const done = planOf('demoWidgetHint', 'en');
  assert.equal(done.action, 'done');
  assert.deepEqual(done.newStatus, {
    status: 'validated',
    source_sha256: sha256('Aide pour {name}.'),
    reviewer: 'english-reviewer',
  });
  // A correction replaces the text and is marked validated.
  const correction = planOf('demoWidgetHint', 'ja');
  assert.equal(correction.action, 'correction');
  assert.equal(correction.newValue, 'ヘルプ: {name} (v2)');
  assert.equal(correction.newStatus.reviewer, 'japanese-reviewer');
  assert.equal(correction.newStatus.source_sha256, sha256('Help for {name}.'));
  // Revalidation after a source change refreshes the hash.
  const stale = planOf('demoWidgetNotice', 'en');
  assert.equal(
    stale.newStatus.source_sha256,
    sha256('Notification du widget.'),
  );
  assert.notEqual(stale.oldStatus.source_sha256, stale.newStatus.source_sha256);
  const refusedIds = refused.map((row) => `${row.id}: ${row.reason}`);
  assert.ok(
    refusedIds.some(
      (line) =>
        line.includes('demoWidgetCount en') && line.includes('drops or adds'),
    ),
  );
  assert.ok(
    refusedIds.some(
      (line) =>
        line.includes('demoWidgetFormula en') && line.includes('starts with ='),
    ),
  );
  assert.ok(
    refusedIds.some(
      (line) =>
        line.includes('demoWidgetDone ja') && line.includes('reviewer role'),
    ),
  );
  const skippedIds = skipped.map((row) => `${row.id}: ${row.reason}`);
  assert.ok(
    skippedIds.some(
      (line) =>
        line.includes('demoWidgetCount ja') &&
        line.includes('waiting for Done'),
    ),
  );
  assert.ok(
    skippedIds.some(
      (line) =>
        line.includes('demoWidgetDone en') &&
        line.includes('already validated'),
    ),
  );
  assert.ok(
    skippedIds.some(
      (line) =>
        line.includes('demoWidgetEnOnly en') && line.includes('stale row'),
    ),
  );
  assert.ok(
    skippedIds.some(
      (line) => line.includes('demoWidgetGone en') && line.includes('unknown'),
    ),
  );
});

test('importing the current validated text as a correction is a no-op', () => {
  const { plans, refused, skipped } = planImport(
    [
      SHEET_HEADER,
      [
        'demo-widgets',
        'demoWidgetDone',
        'en',
        'AI text',
        'Widget prêt.',
        'Widget ready.',
        'english-reviewer',
        'Done',
        'Widget ready.',
        '',
      ],
    ],
    inventory(),
  );
  assert.deepEqual(plans, []);
  assert.deepEqual(refused, []);
  assert.match(skipped[0].reason, /already validated/);
});

test('import: a correction without Done does not validate', () => {
  const header = SHEET_HEADER;
  const row = [
    'demo-widgets',
    'demoWidgetHint',
    'ja',
    'AI text',
    'Aide pour {name}.',
    'ヘルプ: {name}',
    'japanese-reviewer',
    '',
    'ヘルプ: {name} (sans Done)',
    '',
  ];
  const { plans, refused, skipped } = planImport(
    { values: [header, row] },
    inventory(),
  );
  assert.equal(plans.length, 0);
  assert.equal(refused.length, 0);
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].reason, /waiting for Done/);
});

test('dry-run output masks the spreadsheet id', () => {
  const queue = buildReviewQueue(inventory());
  const { rows, changes } = buildSheetRows(queue, []);
  const output = formatExportDryRun({
    rows,
    changes,
    spreadsheetId: 'secret-sheet-id-123',
    previous: false,
  });
  assert.match(output, /Spreadsheet: \(set, masked\)/);
  assert.ok(!output.includes('secret-sheet-id-123'));
});

test('import refuses malformed placeholder braces in a correction', () => {
  const header = SHEET_HEADER;
  const row = [
    'demo-widgets',
    'demoWidgetCount',
    'en',
    'AI text',
    'Il reste {count} widgets.',
    '{count} widgets left.',
    'english-reviewer',
    'Done',
    'broken {count brace',
    '',
  ];
  const { refused } = planImport({ values: [header, row] }, inventory());
  assert.equal(refused.length, 1);
  assert.match(refused[0].reason, /malformed placeholder braces/);
});

test('import apply writes section and status files; dry-run writes nothing', () => {
  withTemporaryCopy((copy) => {
    const values = readSheetSnapshot(fixture('import-tab-clean.json'));
    const { plans } = planImport(values, inventory());
    const sectionPath = 'src/i18n/sections/demo-widgets.ts';
    const statusPath = 'src/i18n/status/demo-widgets.json';
    const sectionBefore = readFileSync(join(copy, sectionPath), 'utf8');
    const statusBefore = readFileSync(join(copy, statusPath), 'utf8');

    const dry = applyImport(plans, copy, { write: false });
    assert.equal(readFileSync(join(copy, sectionPath), 'utf8'), sectionBefore);
    assert.equal(readFileSync(join(copy, statusPath), 'utf8'), statusBefore);
    assert.match(
      dry.lines.join('\n'),
      /demoWidgetHint\.ja: "ヘルプ: \{name\}" -> "ヘルプ: \{name\} \(v2\)"/,
    );
    assert.match(
      dry.lines.join('\n'),
      /demoWidgetHint\.en: ai -> validated \[english-reviewer, source hash unchanged\]/,
    );
    assert.match(
      dry.lines.join('\n'),
      /demoWidgetNotice\.en: validated -> validated \[english-reviewer, source hash updated\]/,
    );
    assert.deepEqual(dry.counts, { validated: 2, corrections: 1 });

    applyImport(plans, copy, { write: true });
    const after = readSections(copy);
    assert.deepEqual(after.warnings, []);
    const hint = after.entries.get('demoWidgetHint');
    assert.equal(hint.values.ja, 'ヘルプ: {name} (v2)');
    assert.deepEqual(hint.statuses.en, {
      status: 'validated',
      source_sha256: sha256(hint.values.fr),
      reviewer: 'english-reviewer',
    });
    assert.deepEqual(hint.statuses.ja, {
      status: 'validated',
      source_sha256: sha256(hint.values.en),
      reviewer: 'japanese-reviewer',
    });
    const notice = after.entries.get('demoWidgetNotice');
    assert.equal(notice.statuses.en.status, 'validated');
    assert.equal(notice.statuses.en.source_sha256, sha256(notice.values.fr));
    // The status file keeps its original line endings and trailing newline.
    const statusAfter = readFileSync(join(copy, statusPath), 'utf8');
    assert.equal(statusAfter.includes('\r\n'), statusBefore.includes('\r\n'));
    assert.ok(statusAfter.endsWith(statusBefore.endsWith('\n') ? '\n' : ''));
    // The section file keeps every other byte; only the JA literal changed.
    const sectionAfter = readFileSync(join(copy, sectionPath), 'utf8');
    assert.equal(
      sectionAfter.replace("'ヘルプ: {name} (v2)'", "'ヘルプ: {name}'"),
      sectionBefore,
    );
  });
});

test('section value replacement splices only the string literal', () => {
  const source =
    "export const demo = {\n  key: { fr: 'a', en: \"b'c\\\\d\" },\n};\n";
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
  assert.equal(serializeStringLiteral("it's"), "'it\\'s'");
});

test('tab snapshot header must be the bot header', () => {
  assert.throws(
    () => parseSheetValues({ values: [['nope'], ['a']] }),
    /unexpected tab header/,
  );
  assert.equal(TAB_TITLE, 'À vérifier');
});

test('CLI export dry-run prints rows with no credentials and no Google call', () => {
  const output = runCli(['export', '--frontend', fixtureDirectory]);
  assert.match(output, /export \(dry-run\)/);
  assert.match(output, /Queue: 8 rows to write/);
  assert.match(output, /Tab: Traductions i18n \(8 rows\)/);
  assert.match(output, /Tab: Sections \(2 rows\)/);
  assert.match(
    output,
    /Alpha de démonstration\tdemoAlphaA\tAlpha\tAlpha\tFait/,
  );
  assert.ok(output.includes(`COUNTIFS('Traductions i18n'!H2:H3,"Fait"`));
  assert.match(
    output,
    /previous queue becomes the backup and Sections remarks are carried over by name/,
  );
  assert.match(
    output,
    /section\tkey\tlanguage\treason\tFR source\tcurrent text\treviewer role\tValidation\tCorrection\tRemarks/,
  );
  assert.match(output, /demo-widgets\tdemoWidgetCount\tja\tAI text/);
  assert.match(output, /demo-widgets\tdemoWidgetNotice\ten\tsource changed/);
  assert.match(output, /no Google call was made/);
});

test('CLI export dry-run with --previous reports planned changes', () => {
  const output = runCli([
    'export',
    '--dry-run',
    '--frontend',
    fixtureDirectory,
    '--previous',
    fixture('sheet-tab.json'),
  ]);
  assert.match(output, /Planned changes vs the previous tab snapshot/);
  assert.match(
    output,
    /carried over reviewer cells: demo-widgets demoWidgetHint en/,
  );
  assert.match(output, /lost Done \(text changed\)/);
  assert.match(output, /removed: demo-widgets demoWidgetRetired en/);
});

test('CLI import dry-run reports refusals and writes nothing', () => {
  withTemporaryCopy((copy) => {
    const statusBefore = readFileSync(
      join(copy, 'src/i18n/status/demo-widgets.json'),
      'utf8',
    );
    let status = 0;
    try {
      runCli([
        'import',
        '--from',
        fixture('import-tab.json'),
        '--frontend',
        copy,
      ]);
    } catch (error) {
      status = error.status;
      assert.match(
        error.stdout,
        /REFUSED demo-widgets demoWidgetCount en: correction drops or adds/,
      );
      assert.match(error.stdout, /SKIPPED demo-widgets demoWidgetGone en/);
      assert.match(
        error.stdout,
        /Summary: 2 validated, 1 correction, 3 refused, 4 skipped/,
      );
    }
    assert.equal(status, 1);
    assert.equal(
      readFileSync(join(copy, 'src/i18n/status/demo-widgets.json'), 'utf8'),
      statusBefore,
    );
  });
});

test('CLI import --apply updates a copy of the fixture files', () => {
  withTemporaryCopy((copy) => {
    const output = runCli([
      'import',
      '--from',
      fixture('import-tab-clean.json'),
      '--apply',
      '--frontend',
      copy,
    ]);
    assert.match(output, /import \(applied\)/);
    assert.match(output, /no commit or PR was created/);
    const after = readSections(copy);
    assert.equal(
      after.entries.get('demoWidgetHint').values.ja,
      'ヘルプ: {name} (v2)',
    );
    assert.equal(
      after.entries.get('demoWidgetHint').statuses.ja.status,
      'validated',
    );
  });
});

test('CLI import reports keys moved by the dedupe mapping rather than unknown', () => {
  const output = runCli([
    'import',
    '--from',
    fixture('sheet-tab.json'),
    '--frontend',
    fixtureDirectory,
  ]);
  assert.match(
    output,
    /SKIPPED demo-widgets demoWidgetRetired en: moved to demoWidgetHint/,
  );
});

test('CLI import reports moved and removed keys from the repository retirement map', () => {
  withTemporaryCopy((copy) => {
    const snapshot = join(copy, 'retired-keys.json');
    writeFileSync(
      snapshot,
      JSON.stringify([
        SHEET_HEADER,
        ['audit-history', 'adminAuditTitle', 'en'],
        ['locations-thermal', 'adminCreateZone', 'en'],
      ]),
    );
    // With no --frontend override the CLI uses the actual repository map.
    const output = runCli(['import', '--from', snapshot]);
    assert.match(
      output,
      /SKIPPED audit-history adminAuditTitle en: moved to commonInstitutionActions/,
    );
    assert.match(
      output,
      /SKIPPED locations-thermal adminCreateZone en: key was retired without a replacement/,
    );
  });
});

test('CLI import fails when the retirement map is missing', () => {
  withTemporaryCopy((copy) => {
    rmSync(join(copy, 'src/i18n/key-retirements.json'));
    assert.throws(
      () =>
        runCli([
          'import',
          '--from',
          fixture('import-tab-clean.json'),
          '--frontend',
          copy,
        ]),
      (error) =>
        error.status === 1 &&
        /ENOENT.+key-retirements\.json/.test(error.stderr),
    );
  });
});

test('automated import writes a summary with only key and language, without logging reviewer input', () => {
  withTemporaryCopy((copy) => {
    const summary = join(copy, 'summary.json');
    const snapshot = readSheetSnapshot(fixture('import-tab-clean.json'));
    snapshot.values[2][9] = 'Reviewer X private remark';
    const snapshotPath = join(copy, 'private-snapshot.json');
    writeFileSync(snapshotPath, JSON.stringify(snapshot));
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
    assert.deepEqual(JSON.parse(readFileSync(summary, 'utf8')), [
      { key: 'demoWidgetHint', language: 'en' },
      { key: 'demoWidgetHint', language: 'ja' },
      { key: 'demoWidgetNotice', language: 'en' },
    ]);
    assert.equal(output.trim(), 'Import: 3 planned, 0 refused, 0 skipped.');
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
