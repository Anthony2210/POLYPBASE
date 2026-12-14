import { reviewerTabs } from './i18n-sheet-reviewer-tabs.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSheetsClient,
  hasBalancedParentheses,
  MissingTabError,
  PROTECTION_FIELDS,
  resolveConfig,
  SHEET_FIELDS,
} from './i18n-sheet-sync-google.mjs';
import { syncCatalogTabs } from './i18n-sheet-transport.mjs';

const env = {
  I18N_SHEET_SPREADSHEET_ID: 'fixture-sheet-id',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/actions/token',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fake-oidc-request-token',
  I18N_SHEET_SYNC_WORKLOAD_IDENTITY_PROVIDER:
    '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/pr',
  I18N_SHEET_SYNC_SERVICE_ACCOUNT: 'bot@example.iam.gserviceaccount.com',
};
const base = `https://sheets.googleapis.com/v4/spreadsheets/${env.I18N_SHEET_SPREADSHEET_ID}`;
const MAIN = 'Traductions i18n';
const SECTIONS = 'Sections';
const BACKUP = `${MAIN} (sauvegarde)`;
const ARCHIVE = `${MAIN} (archive 2026-11, avant bot)`;
const SHORT_ARCHIVE = `${MAIN} (archive 2026-11)`;
const LEGACY = 'À vérifier';
const LEGACY_BACKUP = `${LEGACY} (sauvegarde)`;
const header = [
  'Section',
  'Keys',
  '🇫🇷',
  'Validation 🇫🇷',
  '🇬🇧',
  'Validation 🇬🇧',
  'Correction',
  '🇯🇵',
  'Validation 🇯🇵',
];
const oldHeader = header.filter((_, i) => i !== 3);
const lookalike = '=SUM(1,2)';
const privateCorrection = 'FAKE: private correction';
const raw = (value) => ({ userEnteredValue: { stringValue: value } });
const formula = (value) => ({ userEnteredValue: { formulaValue: value } });
const number = (value) => ({ userEnteredValue: { numberValue: value } });
const bool = (value) => ({ userEnteredValue: { boolValue: value } });
const notes = (fr = '', en = '', ja = '') => [
  '',
  '',
  fr,
  '',
  en,
  '',
  '',
  ja,
  '',
];
const colors = ['Fait', 'À vérifier', 'Refusé'];

function sheet(title, sheetId, extra = {}) {
  return {
    properties: {
      title,
      sheetId,
      gridProperties: { rowCount: 12, columnCount: 10 },
    },
    ...extra,
  };
}

function workbook() {
  return {
    locale: 'fr_FR',
    sheets: [
      sheet(MAIN, 1, {
        rows: [
          oldHeader,
          [
            'Old section',
            'b',
            'French',
            { ...formula(lookalike), note: 'old-en' },
            'Fait',
            { ...raw(privateCorrection), note: 'private-note' },
            { ...raw('Text'), note: 'old-ja' },
            'Refusé',
          ],
          [''],
          [],
          [
            null,
            'last',
            null,
            { note: 'note without text' },
            null,
            null,
            null,
            null,
            'stale I',
          ],
        ],
        merges: [
          {
            sheetId: 1,
            startColumnIndex: 0,
            endColumnIndex: 2,
            startRowIndex: 0,
            endRowIndex: 2,
          },
        ],
        conditionalFormats: [
          { ranges: [{ sheetId: 1 }] },
          { ranges: [{ sheetId: 1 }] },
        ],
      }),
      sheet(SECTIONS, 2, {
        rows: [
          ['Section', 'Description', 'EN', 'JA', 'Remarques'],
          ['Old section', '', '', '', lookalike, bool(false), number(0)],
        ],
      }),
      sheet(BACKUP, 3, {
        properties: { ...sheet(BACKUP, 3).properties, hidden: true },
        rows: [['old recovery copy']],
      }),
      sheet(ARCHIVE, 4, {
        rows: [
          ['Section', 'Keys'],
          ['Archived', 'b', 'must not be read'],
          ['', 'a'],
        ],
        widths: [210, 170, 320, 340, 125, 290, 330, 130],
      }),
      sheet(SHORT_ARCHIVE, 5, { rows: [['wrong archive']] }),
      sheet('Glossaire', 6, { rows: [['glossary is out of scope']] }),
      sheet(LEGACY, 7, { rows: [['legacy', lookalike]] }),
      sheet(LEGACY_BACKUP, 8, { rows: [['legacy backup']] }),
    ],
  };
}

const ok = (data, status = 200) => {
  const body = JSON.stringify(data);
  return { ok: status < 400, status, json: async () => JSON.parse(body) };
};

async function mockSheet({
  state = workbook(),
  change,
  readOnly = false,
  serializedActions = false,
  writeError,
  loseWriteResponse = false,
  readError,
  changeDuringRead,
  acquireFailure,
  releaseReadError,
  releaseError,
} = {}) {
  const writes = [];
  const reads = [];
  const events = [];
  const protections = [];
  let protectionId = 100;
  let acquired;
  let scope;
  let catalogs = 0;
  async function fakeFetch(url, options = {}) {
    if (url.startsWith(env.ACTIONS_ID_TOKEN_REQUEST_URL))
      return ok({ value: 'fake-jwt' });
    if (url === 'https://sts.googleapis.com/v1/token')
      return ok({ access_token: 'fake-sts-token' });
    if (url.startsWith('https://iamcredentials.googleapis.com/')) {
      ({ scope } = JSON.parse(options.body));
      return ok({ accessToken: 'fake-sheets-token' });
    }
    if (url === `${base}:batchUpdate`) {
      assert.equal(options.method, 'POST');
      const { requests } = JSON.parse(options.body);
      if (requests[0].addProtectedRange) {
        events.push('acquire');
        protections.push(...requests);
        if (acquireFailure === 'denied')
          return ok({ error: { status: 'PERMISSION_DENIED' } }, 403);
        const replies = requests.map(
          ({ addProtectedRange: { protectedRange } }) => {
            const tab = state.sheets.find(
              ({ properties }) =>
                properties.sheetId === protectedRange.range.sheetId,
            );
            const lock = {
              ...protectedRange,
              protectedRangeId: protectionId++,
            };
            tab.protectedRanges ??= [];
            tab.protectedRanges.push(lock);
            if (tab.properties.title === MAIN) acquired = lock;
            return { addProtectedRange: { protectedRange: lock } };
          },
        );
        if (acquireFailure === 'lost response')
          throw new Error('fake disconnect');
        if (acquireFailure === 'missing ID') return ok({ replies: [] });
        return ok({ replies });
      }
      if (requests[0].deleteProtectedRange) {
        protections.push(...requests);
        events.push('delete protection');
        if (
          releaseError &&
          requests.some(
            ({ deleteProtectedRange }) =>
              deleteProtectedRange.protectedRangeId ===
              acquired?.protectedRangeId,
          )
        )
          return releaseError;
        for (const {
          deleteProtectedRange: { protectedRangeId },
        } of requests) {
          const tab = state.sheets.find(({ protectedRanges }) =>
            protectedRanges?.some(
              (entry) => entry.protectedRangeId === protectedRangeId,
            ),
          );
          assert.ok(
            tab,
            `unexpected deletion of protection ${protectedRangeId}`,
          );
          tab.protectedRanges = tab.protectedRanges.filter(
            (entry) => entry.protectedRangeId !== protectedRangeId,
          );
        }
        return ok({ replies: [] });
      }
      events.push('write');
      writes.push(requests);
      if (writeError) return writeError;
      const duplicate = requests.find(
        ({ duplicateSheet }) => duplicateSheet,
      )?.duplicateSheet;
      if (duplicate) {
        const source = state.sheets.find(
          ({ properties }) => properties.sheetId === duplicate.sourceSheetId,
        );
        assert.ok(source.protectedRanges.includes(acquired));
        const backup = sheet(duplicate.newSheetName, duplicate.newSheetId);
        backup.protectedRanges = source.protectedRanges.map((entry) => ({
          ...entry,
          protectedRangeId: protectionId++,
          range: { ...entry.range, sheetId: duplicate.newSheetId },
        }));
        state.sheets = state.sheets.filter(
          ({ properties }) => properties.title !== BACKUP,
        );
        state.sheets.push(backup);
      }
      if (loseWriteResponse) throw new Error('fake write disconnect');
      return ok({ replies: [] });
    }
    assert.ok(url.startsWith(`${base}?`), url);
    assert.equal(options.method, undefined);
    const params = new URL(url).searchParams;
    const ranges = params.getAll('ranges');
    const fields = params.get('fields');
    assert.ok(SHEET_FIELDS.includes(fields));
    if (fields === PROTECTION_FIELDS) {
      events.push('read protections');
      assert.deepEqual(ranges, []);
      if (acquired && releaseReadError) return releaseReadError;
      return ok({
        sheets: state.sheets.map(
          ({ properties: { title, sheetId }, protectedRanges }) => ({
            properties: { title, sheetId },
            protectedRanges,
          }),
        ),
      });
    }
    if (!ranges.length) {
      catalogs += 1;
      if (catalogs === 2) change?.(state);
      events.push(`catalog ${catalogs}`);
      return ok({
        properties: { locale: state.locale },
        sheets: state.sheets.map(({ properties }) => ({ properties })),
      });
    }
    events.push('read');
    reads.push({ ranges, fields, url });
    if (readError && (!readError.afterAcquire || acquired)) return readError;
    changeDuringRead?.(state);
    const sheets = new Map();
    for (const range of ranges) {
      const [, titleWithEscapes, bounds] = /^'((?:[^']|'')+)'(?:!(.+))?$/.exec(
        range,
      );
      const title = titleWithEscapes.replaceAll("''", "'");
      assert.notEqual(title, 'Glossaire');
      assert.notEqual(title, BACKUP);
      const tab = state.sheets.find(
        (candidate) => candidate.properties.title === title,
      );
      assert.ok(tab, range);
      const { properties, rows = [] } = tab;
      if (!sheets.has(title)) sheets.set(title, { properties, data: [] });
      const result = sheets.get(title);
      if (fields.includes(',merges,')) result.merges = tab.merges;
      if (fields.includes(',conditionalFormats,'))
        result.conditionalFormats = tab.conditionalFormats;
      const [, from, to] = bounds ? /^([A-Z])1?:([A-Z])1?$/.exec(bounds) : [];
      const start = from ? from.charCodeAt(0) - 65 : 0;
      const end = to
        ? to.charCodeAt(0) - 64
        : properties.gridProperties.columnCount;
      assert.ok(end <= properties.gridProperties.columnCount, range);
      const block = { ...(start ? { startColumn: start } : {}) };
      if (fields.includes('columnMetadata')) {
        assert.ok(bounds?.includes('1'));
        assert.ok(!fields.includes('rowData'));
        block.columnMetadata = Array.from({ length: end - start }, (_, i) => ({
          pixelSize: tab.widths?.[start + i],
        }));
      } else {
        if ([ARCHIVE, SHORT_ARCHIVE].includes(title)) {
          assert.equal(bounds, 'A:B');
          assert.ok(!fields.includes('note'));
        }
        const selectedRows = bounds?.includes('1') ? rows.slice(0, 1) : rows;
        block.rowData = selectedRows.map((row) => ({
          values: row.slice(start, end).map((cell) => {
            const { userEnteredValue, note } =
              typeof cell === 'string' ? raw(cell) : (cell ?? {});
            return {
              userEnteredValue,
              ...(fields.includes(',note') && note ? { note } : {}),
            };
          }),
        }));
      }
      result.data.push(block);
    }
    return ok({ sheets: [...sheets.values()] });
  }
  const client = await createSheetsClient(
    { ...resolveConfig(env), readOnly, serializedActions },
    fakeFetch,
  );
  return { client, writes, reads, events, scope, protections, state };
}

// Stand in for the catalog owner's contract, independently of its layout rules.
function layout({ locale } = {}) {
  const separator = locale === 'fr_FR' ? ';' : ',';
  const progress = `=TEXT(0${separator}"0%")`;
  return {
    translations: [
      header,
      [
        'Section',
        'b',
        lookalike,
        'À vérifier',
        'EN',
        'Fait',
        '',
        'JA',
        'Refusé',
      ],
      ['', 'a'],
      ['Singleton', 'c'],
    ],
    sections: [
      ['Section', 'Description', 'EN', 'JA', 'Remarques'],
      ['Section', '', progress, progress, lookalike, true, 0, 3],
    ],
    merges: [
      [2, 3],
      [4, 4],
    ],
    reviewNotes: [
      notes(),
      notes('new-fr', 'new-en', 'new-ja'),
      notes(),
      notes(),
    ],
    unknownSections: ['demo'],
    sourceChanges: ['demo-source-change'],
  };
}
const sync = (client, build = layout) => syncCatalogTabs(client, build);
const ofType = (requests, type) =>
  requests.flatMap((request) => (request[type] ? [request[type]] : []));

const catalogInputs = {
  previousTranslations: [
    oldHeader,
    [
      'Old section',
      'b',
      'French',
      lookalike,
      'Fait',
      privateCorrection,
      'Text',
      'Refusé',
    ],
    [],
    [],
    ['', 'last', '', '', '', '', '', '', 'stale I'],
  ],
  previousSections: [
    ['Section', 'Description', 'EN', 'JA', 'Remarques'],
    ['Old section', '', '', '', lookalike, false, 0],
  ],
  archiveRows: [
    ['Section', 'Keys'],
    ['Archived', 'b'],
    ['', 'a'],
  ],
  archiveTitle: ARCHIVE,
  locale: 'fr_FR',
  legacyRows: [['legacy', lookalike]],
  legacyBackupRows: [['legacy backup']],
  reviewNotes: [
    notes(),
    ['', '', '', 'old-en', '', 'private-note', 'old-ja', '', ''],
    notes(),
    notes(),
    ['', '', '', 'note without text', '', '', '', '', ''],
  ],
};

test('backs up the messy main tab before rebuilding; legacy cleanup is last in the same batch', async () => {
  const { client, writes, reads, events, protections, state } =
    await mockSheet();
  const result = await sync(client, (state) => {
    assert.deepEqual(state, { ...catalogInputs, previousReviewers: {} });
    return layout(state);
  });
  assert.deepEqual(result, { ...layout(catalogInputs), aborted: false });
  assert.deepEqual(events, [
    'catalog 1',
    'read',
    'read',
    'read',
    'read protections',
    'acquire',
    'catalog 2',
    'read',
    'read',
    'read',
    'write',
    'read protections',
    ...Array(5).fill('delete protection'),
  ]);
  const [addProtectedRange] = ofType(protections, 'addProtectedRange');
  const deletes = ofType(protections, 'deleteProtectedRange');
  assert.deepEqual(addProtectedRange.protectedRange, {
    range: { sheetId: 1 },
    description: addProtectedRange.protectedRange.description,
    warningOnly: false,
    editors: {
      users: [env.I18N_SHEET_SYNC_SERVICE_ACCOUNT],
      domainUsersCanEdit: false,
    },
  });
  assert.match(
    addProtectedRange.protectedRange.description,
    /^polypbase:i18n-sheet-sync:v1:/,
  );
  assert.deepEqual(deletes, lockIds(100, 101, 102, 103, 105));
  assert.deepEqual(
    state.sheets.flatMap((tab) => tab.protectedRanges ?? []),
    [],
  );
  const syncRanges = [
    [`'${ARCHIVE}'!A:B`],
    [`'${ARCHIVE}'!A1:H1`],
    [`'${MAIN}'`, `'${SECTIONS}'`, `'${LEGACY}'`, `'${LEGACY_BACKUP}'`],
  ];
  assert.deepEqual(
    reads.map(({ ranges }) => ranges),
    [...syncRanges, ...syncRanges],
  );
  assert.equal(writes.length, 1);
  const [requests] = writes;
  assert.deepEqual(requests.slice(0, 3), [
    { deleteSheet: { sheetId: 3 } },
    {
      duplicateSheet: { sourceSheetId: 1, newSheetId: 0, newSheetName: BACKUP },
    },
    {
      updateSheetProperties: {
        properties: { sheetId: 0, hidden: true },
        fields: 'hidden',
      },
    },
  ]);
  assert.deepEqual(requests.slice(-2), [
    { deleteSheet: { sheetId: 7 } },
    { deleteSheet: { sheetId: 8 } },
  ]);
  for (const request of requests.slice(3, -2)) {
    const payload = Object.values(request)[0];
    const id =
      payload.sheetId ??
      payload.properties?.sheetId ??
      payload.range?.sheetId ??
      payload.rule?.ranges[0]?.sheetId;
    assert.ok([1, 2].includes(id), JSON.stringify(request));
  }
  const [unmerge] = ofType(requests, 'unmergeCells');
  assert.deepEqual(unmerge.range, {
    sheetId: 1,
    startRowIndex: 0,
    endRowIndex: 12,
    startColumnIndex: 0,
    endColumnIndex: 10,
  });
  const freeze = ofType(requests, 'updateSheetProperties')[1];
  assert.deepEqual(freeze.properties, {
    sheetId: 1,
    gridProperties: { frozenRowCount: 1, frozenColumnCount: 2 },
  });
  const [main, sections] = ofType(requests, 'updateCells');
  const [merge] = ofType(requests, 'mergeCells');
  const indexOf = (type, payload) =>
    requests.findIndex((request) => request[type] === payload);
  assert.ok(
    indexOf('unmergeCells', unmerge) < indexOf('updateSheetProperties', freeze),
  );
  assert.ok(
    indexOf('updateSheetProperties', freeze) < indexOf('updateCells', main),
  );
  assert.ok(indexOf('updateCells', main) < indexOf('mergeCells', merge));
  assert.equal(ofType(requests, 'mergeCells').length, 1);
  assert.deepEqual(merge, {
    range: {
      sheetId: 1,
      startRowIndex: 1,
      endRowIndex: 3,
      startColumnIndex: 0,
      endColumnIndex: 1,
    },
    mergeType: 'MERGE_ALL',
  });
  assert.deepEqual(main.range, unmerge.range);
  assert.match(main.fields, /\bnote\b/);
  assert.equal(main.rows.length, 4);
  for (const cell of main.rows[0].values)
    assert.equal(cell.userEnteredFormat.textFormat.bold, true);
  assert.equal(main.rows[1].values[0].userEnteredFormat.textFormat.bold, true);
  assert.equal(main.rows[3].values[0].userEnteredFormat.textFormat.bold, true);
  assert.deepEqual(main.rows[2].values[0], {});
  assert.equal(main.rows[0].values.length, 9);
  assert.equal(sections.rows[0].values.length, 8);
  assert.match(main.rows[0].values[6].note, /pas importé/);
  assert.deepEqual(main.rows[1].values.slice(2), [
    { ...raw(lookalike), note: 'new-fr' },
    raw('À vérifier'),
    { ...raw('EN'), note: 'new-en' },
    raw('Fait'),
    {},
    { ...raw('JA'), note: 'new-ja' },
    raw('Refusé'),
  ]);
  assert.deepEqual(sections.rows[1].values.slice(2), [
    formula('=TEXT(0;"0%")'),
    formula('=TEXT(0;"0%")'),
    raw(lookalike),
    bool(true),
    number(0),
    number(3),
  ]);
  assert.deepEqual(
    ofType(requests, 'updateDimensionProperties').map(
      ({ range, properties }) => [range.startIndex, properties.pixelSize],
    ),
    [210, 170, 320, 125, 340, 125, 290, 330, 130].map((pixels, i) => [
      i,
      pixels,
    ]),
  );
  assert.deepEqual(ofType(requests, 'deleteConditionalFormatRule'), [
    { sheetId: 1, index: 1 },
    { sheetId: 1, index: 0 },
  ]);
  const rules = ofType(requests, 'addConditionalFormatRule');
  assert.deepEqual(
    rules.map(
      ({ rule }) => rule.booleanRule.condition.values[0].userEnteredValue,
    ),
    colors,
  );
  const statusRanges = [3, 5, 8].map((column) => ({
    sheetId: 1,
    startRowIndex: 1,
    endRowIndex: 4,
    startColumnIndex: column,
    endColumnIndex: column + 1,
  }));
  for (const { rule } of rules) assert.deepEqual(rule.ranges, statusRanges);
  const [green, yellow, red] = rules.map(
    ({ rule }) => rule.booleanRule.format.backgroundColorStyle.rgbColor,
  );
  assert.ok(
    green.green > green.red &&
      yellow.green > yellow.blue &&
      red.red > red.green,
  );
  const validation = ofType(requests, 'setDataValidation');
  const dropdowns = validation.filter(({ rule }) => rule);
  assert.deepEqual(
    dropdowns.map(({ range }) => range),
    statusRanges,
  );
  for (const { rule } of dropdowns) {
    assert.equal(rule.strict, true);
    assert.equal(rule.showCustomUi, true);
    assert.deepEqual(
      rule.condition.values.map(({ userEnteredValue }) => userEnteredValue),
      colors,
    );
  }
  const cleared = validation
    .filter(({ rule }) => !rule)
    .map(({ range }) => range);
  assert.deepEqual(
    cleared.map(({ startColumnIndex }) => startColumnIndex),
    [4, 7, 3, 5, 8],
  );
  for (const range of cleared) assert.equal(range.endRowIndex, 12);
  assert.ok(!JSON.stringify(requests).includes(privateCorrection));
});

test('uses the shorter archive title only as fallback and leaves unavailable widths unmodified', async () => {
  const state = workbook();
  state.sheets = state.sheets.filter(
    ({ properties }) =>
      ![ARCHIVE, SECTIONS, BACKUP, LEGACY, LEGACY_BACKUP].includes(
        properties.title,
      ),
  );
  const main = state.sheets.find(({ properties }) => properties.title === MAIN);
  main.properties.gridProperties = { rowCount: 2, columnCount: 6 };
  main.rows = main.rows.slice(0, 2);
  const fallback = state.sheets.find(
    ({ properties }) => properties.title === SHORT_ARCHIVE,
  );
  fallback.widths = [205, undefined, 280];
  state.locale = 'en_US';
  const { client, reads, writes } = await mockSheet({ state });
  const result = await sync(client, (inputs) => {
    assert.equal(inputs.locale, 'en_US');
    assert.deepEqual(inputs.archiveRows, [['wrong archive']]);
    assert.deepEqual(inputs.legacyRows, []);
    return layout(inputs);
  });
  assert.equal(result.aborted, false);
  assert.equal(reads[0].ranges[0], `'${SHORT_ARCHIVE}'!A:B`);
  const [batch] = writes;
  assert.deepEqual(ofType(batch, 'appendDimension'), [
    { sheetId: 1, dimension: 'ROWS', length: 2 },
    { sheetId: 1, dimension: 'COLUMNS', length: 3 },
  ]);
  assert.deepEqual(
    ofType(batch, 'addSheet').map(({ properties }) => properties.title),
    [SECTIONS],
  );
  assert.deepEqual(
    ofType(batch, 'updateDimensionProperties').map(
      ({ range }) => range.startIndex,
    ),
    [0, 2],
  );
  assert.deepEqual(
    ofType(batch, 'updateCells')[1].rows[1].values[2],
    formula('=TEXT(0,"0%")'),
  );
});

test('creates missing live tabs without dropping the only recovery copy or changing widths without an archive', async () => {
  const state = {
    locale: 'en_US',
    sheets: [sheet(BACKUP, 0), sheet('Glossaire', 1)],
  };
  const { client, reads, writes, events } = await mockSheet({ state });
  assert.equal((await sync(client)).aborted, false);
  assert.deepEqual(reads, []);
  assert.deepEqual(events, [
    'catalog 1',
    'read protections',
    'acquire',
    'catalog 2',
    'write',
    'read protections',
    'delete protection',
  ]);
  const [batch] = writes;
  assert.deepEqual(ofType(batch, 'deleteSheet'), []);
  assert.deepEqual(ofType(batch, 'duplicateSheet'), []);
  assert.deepEqual(ofType(batch, 'updateDimensionProperties'), []);
  assert.deepEqual(
    ofType(batch, 'addSheet').map(({ properties }) => [
      properties.title,
      properties.sheetId,
    ]),
    [
      [MAIN, 2],
      [SECTIONS, 3],
    ],
  );
});

for (const [label, title, change] of [
  [
    'formula versus literal',
    MAIN,
    (tab) => {
      tab.rows[1][3].userEnteredValue = raw(lookalike).userEnteredValue;
    },
  ],
  [
    'baseline note',
    MAIN,
    (tab) => {
      tab.rows[1][3].note = 'new concurrent note';
    },
  ],
  [
    'historical correction',
    MAIN,
    (tab) => {
      tab.rows[1][5] = 'new correction';
    },
  ],
  [
    'merge',
    MAIN,
    (tab) => {
      tab.merges = [];
    },
  ],
  [
    'conditional rule',
    MAIN,
    (tab) => {
      tab.conditionalFormats = [];
    },
  ],
  [
    'section remark',
    SECTIONS,
    (tab) => {
      tab.rows[1][4] = 'new remark';
    },
  ],
  [
    'legacy review',
    LEGACY,
    (tab) => {
      tab.rows[0][0] = 'new review';
    },
  ],
  [
    'legacy backup',
    LEGACY_BACKUP,
    (tab) => {
      tab.rows[0][0] = 'new backup';
    },
  ],
  [
    'archive order',
    ARCHIVE,
    (tab) => {
      tab.rows[1][1] = 'new key';
    },
  ],
  [
    'archive width',
    ARCHIVE,
    (tab) => {
      tab.widths[0] += 1;
    },
  ],
  [
    'backup visibility',
    BACKUP,
    (tab) => {
      tab.properties.hidden = false;
    },
  ],
  [
    'backup identity',
    BACKUP,
    (tab) => {
      tab.properties.sheetId = 42;
    },
  ],
]) {
  test(`aborts without writing after a concurrent change to ${label}`, async () => {
    const fake = await mockSheet({
      change: ({ sheets }) =>
        change(sheets.find(({ properties }) => properties.title === title)),
    });
    const result = await sync(fake.client);
    assert.equal(result.aborted, true);
    assert.ok(result.reason.includes(JSON.stringify(title)));
    assert.deepEqual(fake.writes, []);
    assert.deepEqual(
      ofType(fake.protections, 'deleteProtectedRange'),
      lockIds(100, 101, 102, 103, 104),
    );
  });
}

test('a locale change aborts without writing', async () => {
  const { client, writes } = await mockSheet({
    change: (state) => {
      state.locale = 'en_US';
    },
  });
  assert.deepEqual(await sync(client), {
    aborted: true,
    reason:
      'spreadsheet locale changed since the first read; aborting without writing',
  });
  assert.deepEqual(writes, []);
});

test('does not trust grid metadata if a sheet changes identity during the read', async () => {
  const { client, writes } = await mockSheet({
    changeDuringRead: ({ sheets }) => {
      const main = sheets.find(({ properties }) => properties.title === MAIN);
      main.properties = { ...main.properties, sheetId: 42 };
    },
  });
  await assert.rejects(sync(client), /changed while being read/);
  assert.deepEqual(writes, []);
});

test('read-only import only requests reviewer decisions, identities and target text', async () => {
  const specs = Object.values(reviewerTabs);
  const state = workbook();
  state.sheets.push(
    ...specs.map(({ title, header, text, note }, i) => {
      const row = [];
      row[0] = bool(true);
      row[1] = { ...raw('Screen'), note: 'review baseline' };
      row[text] = formula(lookalike);
      row[note] = raw(privateCorrection);
      return sheet(title, 20 + i, { rows: [[], [], header, row] });
    }),
  );
  const { client, scope, reads, writes } = await mockSheet({
    state,
    readOnly: true,
  });
  const { reviewers } = await client.readReviewerTabs();
  assert.deepEqual(scope, [
    'https://www.googleapis.com/auth/spreadsheets.readonly',
  ]);
  assert.deepEqual(
    reads[0].ranges,
    specs.flatMap(({ title, text }) => [
      `'${title}'!A:B`,
      `'${title}'!${'ABCD'[text]}:${'ABCD'[text]}`,
    ]),
  );
  for (const { title, text } of specs) {
    assert.equal(reviewers[title].values[3][text], lookalike);
    assert.equal(reviewers[title].reviewNotes[3][1], 'review baseline');
  }
  assert.ok(!JSON.stringify(reviewers).includes(privateCorrection));
  await assert.rejects(client.writeTabs(), /read-only client/);
  assert.deepEqual(writes, []);
});

test('import requires reviewer tabs even when a legacy reference exists', async () => {
  const { client, reads, writes } = await mockSheet({ readOnly: true });
  await assert.rejects(client.readReviewerTabs(), MissingTabError);
  assert.deepEqual(reads, []);
  assert.deepEqual(writes, []);
});
test('quotes and percent-encodes A1 ranges and uses balanced field masks', async () => {
  const title = "À+A's review";
  const { client, reads } = await mockSheet({
    state: { sheets: [sheet(title, 0)] },
  });
  await client.snapshot([title]);
  assert.deepEqual(reads[0].ranges, ["'À+A''s review'"]);
  assert.ok(reads[0].url.includes('%27%C3%80%2BA%27%27s%20review%27'));
  for (const mask of SHEET_FIELDS)
    assert.ok(hasBalancedParentheses(mask), mask);
  assert.equal(hasBalancedParentheses('a(b(c)'), false);
  assert.equal(hasBalancedParentheses('a)b('), false);
});

test('a rejected batch is not split or retried and does not leak the response body', async () => {
  const writeError = ok(
    {
      error: {
        status: 'INVALID_ARGUMENT',
        message: `${env.I18N_SHEET_SPREADSHEET_ID} ${privateCorrection}`,
      },
    },
    400,
  );
  const { client, writes, protections } = await mockSheet({ writeError });
  await assert.rejects(sync(client), {
    message: 'write bot tabs failed: HTTP 400 (INVALID_ARGUMENT)',
  });
  assert.equal(writes.length, 1);
  assert.deepEqual(
    ofType(protections, 'deleteProtectedRange'),
    lockIds(100, 101, 102, 103, 104),
  );
});

test('does not rebuild a main tab that appeared during the atomic creation path', async () => {
  const { client, writes, protections } = await mockSheet({
    state: { sheets: [sheet('Glossaire', 0)] },
    change: ({ sheets }) => sheets.push(sheet(MAIN, 1)),
  });
  assert.equal((await sync(client)).aborted, true);
  assert.deepEqual(writes, []);
  assert.deepEqual(protections, []);
});

const lockIds = (...ids) =>
  ids.map((protectedRangeId) => ({ protectedRangeId }));
const lockMarker = (age) =>
  `polypbase:i18n-sheet-sync:v1:${Date.now() - age}:00000000-0000-4000-8000-000000000000`;

function existingProtection(tab, protectedRangeId, description, bounds) {
  const protection = {
    protectedRangeId,
    description,
    range: { sheetId: tab.properties.sheetId, ...bounds },
  };
  tab.protectedRanges ??= [];
  tab.protectedRanges.push(protection);
  return protection;
}

test('removes only stale sync protections on the main tab and its recovery copy', async () => {
  const state = workbook();
  const find = (title) =>
    state.sheets.find((tab) => tab.properties.title === title);
  const stale = lockMarker(60 * 60 * 1000);
  const main = find(MAIN);
  existingProtection(main, 20, stale);
  existingProtection(find(BACKUP), 21, stale);
  const manual = existingProtection(main, 22, 'Reviewer protection');
  const bounded = existingProtection(main, 23, stale, { endColumnIndex: 2 });
  const unrelated = existingProtection(find('Glossaire'), 24, stale);
  const { client, protections, events } = await mockSheet({ state });
  assert.equal((await sync(client)).aborted, false);
  assert.ok(events.indexOf('delete protection') < events.indexOf('acquire'));
  assert.deepEqual(
    ofType(protections, 'deleteProtectedRange').map(
      ({ protectedRangeId }) => protectedRangeId,
    ),
    [20, 21, 100, 101, 102, 103, 107],
  );
  assert.deepEqual(main.protectedRanges, [manual, bounded]);
  assert.deepEqual(find('Glossaire').protectedRanges, [unrelated]);
  assert.deepEqual(
    find(BACKUP).protectedRanges.map(({ description }) => description),
    [manual.description, bounded.description],
  );
});

test('the next serialized Actions run clears a fresh protection left by a crashed Actions run', async () => {
  const state = workbook();
  const main = state.sheets.find((tab) => tab.properties.title === MAIN);
  existingProtection(main, 20, `${lockMarker(0)}:actions`);
  const { client, protections } = await mockSheet({
    state,
    serializedActions: true,
  });
  assert.equal((await sync(client)).aborted, false);
  assert.deepEqual(protections[0], {
    deleteProtectedRange: { protectedRangeId: 20 },
  });
});

test('does not clear a fresh sync protection or rebuild behind it', async () => {
  const state = workbook();
  const main = state.sheets.find((tab) => tab.properties.title === MAIN);
  const active = existingProtection(main, 20, lockMarker(0));
  const { client, writes, protections } = await mockSheet({ state });
  await assert.rejects(sync(client), /sync protection is still active/);
  assert.deepEqual(writes, []);
  assert.deepEqual(protections, []);
  assert.deepEqual(main.protectedRanges, [active]);
});

test('an overlapping attempt does not remove a running sync protection', async () => {
  const { client, protections, writes } = await mockSheet();
  await client.withTabProtection([{ title: MAIN, sheetId: 1 }], async () => {
    await assert.rejects(sync(client), /sync protection is still active/);
    assert.equal(protections.length, 1);
    assert.deepEqual(writes, []);
  });
  assert.deepEqual(ofType(protections, 'deleteProtectedRange'), [
    { protectedRangeId: 100 },
  ]);
});

for (const [acquireFailure, error, deleted] of [
  ['denied', /acquire sync protection failed: HTTP 403/, []],
  ['lost response', /fake disconnect/, lockIds(100, 101, 102, 103, 104)],
  [
    'missing ID',
    /acquisition returned no ID/,
    lockIds(100, 101, 102, 103, 104),
  ],
]) {
  test(`does not rebuild after ${acquireFailure} on acquisition and cleans up by marker`, async () => {
    const { client, writes, protections, events } = await mockSheet({
      acquireFailure,
    });
    await assert.rejects(sync(client), error);
    assert.deepEqual(writes, []);
    assert.ok(!events.includes('catalog 2'));
    assert.deepEqual(ofType(protections, 'deleteProtectedRange'), deleted);
  });
}

test('releases protection when the final read or layout construction fails', async () => {
  const readFailure = await mockSheet({
    readError: { ...ok({}, 500), afterAcquire: true },
  });
  const buildFailure = await mockSheet();
  await assert.rejects(
    sync(readFailure.client),
    /read bot tabs failed: HTTP 500/,
  );
  await assert.rejects(
    sync(buildFailure.client, () => {
      throw new Error('layout failed');
    }),
    /layout failed/,
  );
  for (const { writes, protections } of [readFailure, buildFailure]) {
    assert.deepEqual(writes, []);
    assert.deepEqual(
      ofType(protections, 'deleteProtectedRange'),
      lockIds(100, 101, 102, 103, 104),
    );
  }
});

test('releases the main and copied protections after a lost rebuild response', async () => {
  const { client, writes, protections } = await mockSheet({
    loseWriteResponse: true,
  });
  await assert.rejects(sync(client), /fake write disconnect/);
  assert.equal(writes.length, 1);
  assert.deepEqual(
    ofType(protections, 'deleteProtectedRange'),
    lockIds(100, 101, 102, 103, 105),
  );
});

test('uses the acquired ID if protection lookup fails during cleanup', async () => {
  const { client, writes, protections } = await mockSheet({
    writeError: ok({}, 400),
    releaseReadError: ok({}, 503),
  });
  await assert.rejects(
    sync(client),
    /write bot tabs failed: HTTP 400; Could not confirm sync protection cleanup: read sync protections failed: HTTP 503/,
  );
  assert.equal(writes.length, 1);
  assert.deepEqual(
    ofType(protections, 'deleteProtectedRange'),
    lockIds(100, 101, 102, 103, 104),
  );
});

test('reports a cleanup failure and still attempts cleanup of the copied protection', async () => {
  const { client, writes, protections } = await mockSheet({
    releaseError: ok({}, 403),
  });
  await assert.rejects(
    sync(client),
    /Could not confirm sync protection cleanup: release sync protection failed: HTTP 403/,
  );
  assert.equal(writes.length, 1);
  assert.deepEqual(
    ofType(protections, 'deleteProtectedRange'),
    lockIds(100, 101, 102, 103, 105),
  );
});

test('non-JSON read errors report the HTTP status without a status enum', async () => {
  const { client, writes } = await mockSheet({
    readError: {
      ok: false,
      status: 400,
      json: async () => {
        throw new Error('not JSON');
      },
    },
  });
  await assert.rejects(sync(client), {
    message: 'read bot tabs failed: HTTP 400',
  });
  assert.deepEqual(writes, []);
});

test('locks existing reviewer tabs and aborts when one changes before the final read', async () => {
  const state = workbook();
  const tab = sheet(reviewerTabs.ja.title, 30, { rows: [['original']] });
  state.sheets.push(tab);
  const { client, protections, writes } = await mockSheet({
    state,
    change: () => {
      tab.rows[0][0] = 'changed';
    },
  });
  const result = await sync(client);
  assert.equal(result.aborted, true);
  assert.match(result.reason, /To review/);
  assert.ok(
    ofType(protections, 'addProtectedRange').some(
      ({ protectedRange }) => protectedRange.range.sheetId === 30,
    ),
  );
  assert.deepEqual(tab.protectedRanges, []);
  assert.deepEqual(writes, []);
});
