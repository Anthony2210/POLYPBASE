import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { readSections } from './i18n-sections.mjs';
import {
  readSheetSectionMetadata,
  SECTIONS_HEADER,
  SECTIONS_TAB_TITLE,
  TRANSLATIONS_TAB_TITLE,
} from './i18n-sheet-catalog.mjs';
import {
  CATALOG_FIELDS,
  createSheetsClient,
  hasBalancedParentheses,
  MissingTabError,
  READ_FIELDS,
  resolveConfig,
  SHEET_FIELDS,
  syncBotTabs,
  WRITE_FIELDS,
} from './i18n-sheet-sync-google.mjs';
import {
  BACKUP_TAB_TITLE,
  SHEET_HEADER,
  TAB_TITLE,
} from './i18n-sheet-sync.mjs';

const env = {
  I18N_SHEET_SPREADSHEET_ID: 'fixture-sheet-id',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/actions/token',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-request-token',
  I18N_SHEET_SYNC_WORKLOAD_IDENTITY_PROVIDER:
    '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/pr',
  I18N_SHEET_SYNC_SERVICE_ACCOUNT: 'bot@example.iam.gserviceaccount.com',
};
const base = `https://sheets.googleapis.com/v4/spreadsheets/${env.I18N_SHEET_SPREADSHEET_ID}`;
const owned = [
  TAB_TITLE,
  BACKUP_TAB_TITLE,
  TRANSLATIONS_TAB_TITLE,
  SECTIONS_TAB_TITLE,
];
const untouched = ['Glossaire', 'Traductions i18n (archive 2026-11)', 'Other'];
const fixture = fileURLToPath(
  new URL('./fixtures/i18n-sheet-sync/', import.meta.url),
);
const inventory = readSections(fixture);
const metadata = readSheetSectionMetadata(fixture);
const raw = (value) => ({ userEnteredValue: { stringValue: value } });
const formula = (value) => ({ userEnteredValue: { formulaValue: value } });
const oldQueue = [
  'demo-widgets',
  'demoWidgetHint',
  'en',
  'AI text',
  'Aide pour {name}.',
  'Help for {name}.',
  'english-reviewer',
  'Done',
  '=1+2',
  'Reviewer X',
];
const lookalike = '=SUM(1,2)';

async function mockSheet({
  titles = [...owned, ...untouched],
  before = {},
  changed,
  failWrite = false,
  readOnly = false,
  rowCount = 1000,
} = {}) {
  const writes = [];
  const readRanges = [];
  let scope;
  const makeProperties = (title, i) => ({
    title,
    sheetId: i,
    gridProperties: { rowCount, columnCount: 26 },
  });
  const properties = titles.map(makeProperties);
  async function fetchImpl(url, options = {}) {
    const response = (data, status = 200) => ({
      ok: status < 400,
      status,
      json: async () => data,
    });
    if (url.startsWith(env.ACTIONS_ID_TOKEN_REQUEST_URL))
      return response({ value: 'oidc-jwt' });
    if (url === 'https://sts.googleapis.com/v1/token')
      return response({ access_token: 'sts-token' });
    if (url.startsWith('https://iamcredentials.googleapis.com/')) {
      ({ scope } = JSON.parse(options.body));
      return response({ accessToken: 'sheets-token' });
    }
    if (url === `${base}:batchUpdate`) {
      assert.equal(options.method, 'POST');
      writes.push(JSON.parse(options.body).requests);
      return failWrite
        ? response(
            { error: `${env.I18N_SHEET_SPREADSHEET_ID} Reviewer X` },
            400,
          )
        : response({ replies: [] });
    }
    assert.ok(url.startsWith(`${base}?`));
    assert.equal(options.method, undefined);
    const ranges = new URL(url).searchParams.getAll('ranges');
    if (!ranges.length)
      return response({
        sheets: properties.map((tab) => ({ properties: tab })),
      });
    const requested = ranges.map((range) => range.split("'")[1]);
    assert.ok(requested.every((title) => owned.includes(title)));
    readRanges.push(requested);
    const values = readRanges.length === 2 ? { ...before, ...changed } : before;
    return response({
      sheets: properties
        .filter(({ title }) => requested.includes(title))
        .map((tab) => ({
          properties: tab,
          data: [
            {
              rowData: (values[tab.title] ?? []).map((row) => ({
                values: row.map((value) =>
                  typeof value === 'string' ? raw(value) : value,
                ),
              })),
            },
          ],
        })),
    });
  }
  const client = await createSheetsClient(
    { ...resolveConfig(env), readOnly },
    fetchImpl,
  );
  return { client, writes, readRanges, properties, scope };
}

const sync = (client, queue = []) =>
  syncBotTabs(client, queue, inventory, metadata);

test('export writes all four grids in one batch, pads stale rows and never evaluates reviewer text', async () => {
  const queue = [
    {
      section: oldQueue[0],
      key: oldQueue[1],
      language: oldQueue[2],
      reason: oldQueue[3],
      frSource: oldQueue[4],
      currentText: oldQueue[5],
      role: oldQueue[6],
    },
  ];
  const { client, writes, readRanges, properties } = await mockSheet({
    before: {
      [TAB_TITLE]: [SHEET_HEADER, oldQueue, ['stale']],
      [BACKUP_TAB_TITLE]: [SHEET_HEADER, ['old'], ['old'], ['old']],
      [SECTIONS_TAB_TITLE]: [
        SECTIONS_HEADER,
        ['Widgets de démonstration', '', '', '', lookalike],
      ],
    },
  });
  assert.equal((await sync(client, queue)).aborted, false);
  assert.deepEqual(readRanges, [owned, owned]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].length, 4);
  const grid = (title) =>
    writes[0]
      .map((r) => r.updateCells)
      .find(
        (cell) =>
          cell.range.sheetId ===
          properties.find((tab) => tab.title === title).sheetId,
      );
  assert.deepEqual(grid(TAB_TITLE).rows[2].values, Array(10).fill({}));
  assert.deepEqual(grid(BACKUP_TAB_TITLE).rows[3].values, Array(10).fill({}));
  for (const title of [TAB_TITLE, BACKUP_TAB_TITLE]) {
    assert.deepEqual(grid(title).rows[1].values[8], raw('=1+2'));
    assert.deepEqual(grid(title).rows[1].values[9], raw('Reviewer X'));
  }
  assert.equal(
    grid(TRANSLATIONS_TAB_TITLE).rows[0].values[1].userEnteredValue.stringValue,
    'Keys',
  );
  const section = grid(SECTIONS_TAB_TITLE).rows[2].values;
  assert.match(section[2].userEnteredValue.formulaValue, /^=REPT/);
  assert.match(section[3].userEnteredValue.formulaValue, /^=REPT/);
  assert.deepEqual(section[4], raw(lookalike));
  assert.deepEqual(section[5], { userEnteredValue: { boolValue: true } });
  assert.deepEqual(section[6], { userEnteredValue: { numberValue: 4 } });
});

for (const title of owned) {
  test(`changes in ${title} abort before any write, even formula vs literal`, async () => {
    const { client, writes } = await mockSheet({
      before: { [title]: [[raw(lookalike)]] },
      changed: { [title]: [[formula(lookalike)]] },
    });
    // Queue and Sections snapshots need valid headers to plan the rebuild.
    const header =
      title === TAB_TITLE
        ? SHEET_HEADER
        : title === SECTIONS_TAB_TITLE
          ? SECTIONS_HEADER
          : [];
    const table = (cell) => (header.length ? [header, [cell]] : [[cell]]);
    const proper = header.length
      ? await mockSheet({
          before: { [title]: table(raw(lookalike)) },
          changed: { [title]: table(formula(lookalike)) },
        })
      : { client, writes };
    const result = await sync(proper.client);
    assert.equal(result.aborted, true);
    assert.match(result.reason, /changed since the first read/);
    assert.deepEqual(proper.writes, []);
  });
}

test('missing tabs and added rows are handled in the same batch, without writing unrelated tabs', async () => {
  const { client, writes, readRanges } = await mockSheet({
    titles: [...untouched, TRANSLATIONS_TAB_TITLE],
    rowCount: 2,
  });
  assert.equal((await sync(client)).aborted, false);
  assert.deepEqual(readRanges, [
    [TRANSLATIONS_TAB_TITLE],
    [TRANSLATIONS_TAB_TITLE],
  ]);
  assert.equal(writes.length, 1);
  const [requests] = writes;
  assert.deepEqual(
    requests.flatMap((r) => (r.addSheet ? [r.addSheet.properties.title] : [])),
    [BACKUP_TAB_TITLE, TAB_TITLE, SECTIONS_TAB_TITLE],
  );
  assert.deepEqual(requests.find((r) => r.appendDimension)?.appendDimension, {
    sheetId: 3,
    dimension: 'ROWS',
    length: inventory.entries.size - 1,
  });
});

test('a rejected batch is not split into partial writes and does not expose the sheet ID', async () => {
  const { client, writes } = await mockSheet({ failWrite: true });
  await assert.rejects(sync(client), {
    message: 'write bot tabs failed: HTTP 400',
  });
  assert.equal(writes.length, 1);
});

test('import reads only the review tab with a read-only token and preserves formula strings for rejection', async () => {
  const { client, writes, readRanges, scope } = await mockSheet({
    readOnly: true,
    before: {
      [TAB_TITLE]: [SHEET_HEADER, [...oldQueue.slice(0, 8), formula('=1+2')]],
    },
  });
  const { values } = await client.readTab();
  assert.deepEqual(readRanges, [[TAB_TITLE]]);
  assert.deepEqual(writes, []);
  assert.deepEqual(scope, [
    'https://www.googleapis.com/auth/spreadsheets.readonly',
  ]);
  assert.equal(values[1][8], '=1+2');
  const absent = await mockSheet({ titles: untouched, readOnly: true });
  await assert.rejects(absent.client.readTab(), MissingTabError);
  assert.deepEqual(absent.readRanges, []);
  assert.deepEqual(absent.writes, []);
});

const ok = (data, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => data,
});

// Resolve the OIDC/STS/IAM handshake so a test can focus on the Sheets calls.
const authFetch = (url) => {
  if (url.startsWith(env.ACTIONS_ID_TOKEN_REQUEST_URL))
    return ok({ value: 'oidc-jwt' });
  if (url === 'https://sts.googleapis.com/v1/token')
    return ok({ access_token: 'sts-token' });
  if (url.startsWith('https://iamcredentials.googleapis.com/'))
    return ok({ accessToken: 'sheets-token' });
  return undefined;
};

const catalogResponse = () =>
  ok({
    sheets: [
      {
        properties: {
          title: TAB_TITLE,
          sheetId: 0,
          gridProperties: { rowCount: 10, columnCount: 10 },
        },
      },
    ],
  });

// A fake fetch that resolves auth, answers the catalog call, and delegates the
// `ranges` read to `onRead`.
const snapshotFetch = (onRead) => async (url) => {
  const auth = authFetch(url);
  if (auth) return auth;
  return url.includes('ranges=') ? onRead() : catalogResponse();
};

test('encodes spaces in ranges as %20 and keeps quotes, "+" and non-ASCII percent-encoded', async () => {
  const titles = ['Traductions i18n', 'A+B', 'À vérifier (sauvegarde)'];
  const properties = titles.map((title, i) => ({
    title,
    sheetId: i,
    gridProperties: { rowCount: 10, columnCount: 8 },
  }));
  const urls = [];
  const fetchImpl = async (url) => {
    const auth = authFetch(url);
    if (auth) return auth;
    urls.push(url);
    const ranges = new URL(url).searchParams.getAll('ranges');
    return ranges.length
      ? ok({
          sheets: properties.map((tab) => ({
            properties: tab,
            data: [{ rowData: [] }],
          })),
        })
      : ok({ sheets: properties.map((tab) => ({ properties: tab })) });
  };
  const client = await createSheetsClient(resolveConfig(env), fetchImpl);
  await client.snapshot(titles);
  const readUrl = urls.find((url) => url.includes('ranges='));
  assert.ok(readUrl.includes('%27Traductions%20i18n%27'));
  assert.ok(readUrl.includes('%27A%2BB%27'));
  assert.ok(
    readUrl.includes('%27%C3%80%20v%C3%A9rifier%20%28sauvegarde%29%27'),
  );
  assert.ok(!readUrl.includes('+'));
  assert.deepEqual(new URL(readUrl).searchParams.getAll('ranges'), [
    "'Traductions i18n'",
    "'A+B'",
    "'À vérifier (sauvegarde)'",
  ]);
});

test('the read request sends the exact balanced fields mask', async () => {
  const properties = [
    {
      title: TAB_TITLE,
      sheetId: 0,
      gridProperties: { rowCount: 10, columnCount: 10 },
    },
  ];
  const urls = [];
  const fetchImpl = async (url) => {
    const auth = authFetch(url);
    if (auth) return auth;
    urls.push(url);
    const ranges = new URL(url).searchParams.getAll('ranges');
    return ranges.length
      ? ok({
          sheets: properties.map((tab) => ({
            properties: tab,
            data: [{ rowData: [] }],
          })),
        })
      : ok({ sheets: properties.map((tab) => ({ properties: tab })) });
  };
  const client = await createSheetsClient(resolveConfig(env), fetchImpl);
  await client.snapshot([TAB_TITLE]);
  const readUrl = urls.find((url) => url.includes('ranges='));
  assert.equal(
    new URL(readUrl).searchParams.get('fields'),
    'sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)),data(rowData(values(userEnteredValue))))',
  );
});

test('every fields mask the client sends has balanced parentheses', () => {
  assert.deepEqual(SHEET_FIELDS, [CATALOG_FIELDS, READ_FIELDS, WRITE_FIELDS]);
  for (const fields of SHEET_FIELDS)
    assert.ok(
      hasBalancedParentheses(fields),
      `unbalanced fields mask: ${fields}`,
    );
  // The helper must reject the unbalanced mask that broke the live sync.
  assert.equal(hasBalancedParentheses('a(b(c))'), true);
  assert.equal(hasBalancedParentheses('a(b(c)'), false);
  assert.equal(hasBalancedParentheses('a)b('), false);
});

test('a Google error surfaces the status enum but never the message or spreadsheet id', async () => {
  const fetchImpl = snapshotFetch(() =>
    ok(
      {
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: `Unable to parse range: 'Traductions i18n' in ${env.I18N_SHEET_SPREADSHEET_ID}`,
        },
      },
      400,
    ),
  );
  const client = await createSheetsClient(resolveConfig(env), fetchImpl);
  await assert.rejects(client.snapshot([TAB_TITLE]), (error) => {
    assert.equal(
      error.message,
      'read bot tabs failed: HTTP 400 (INVALID_ARGUMENT)',
    );
    assert.ok(!error.message.includes(env.I18N_SHEET_SPREADSHEET_ID));
    assert.ok(!error.message.includes('Unable to parse range'));
    return true;
  });
});

test('a non-JSON Google error body still reports the HTTP status without a status enum', async () => {
  const fetchImpl = snapshotFetch(() => ({
    ok: false,
    status: 400,
    json: async () => {
      throw new Error('not JSON');
    },
  }));
  const client = await createSheetsClient(resolveConfig(env), fetchImpl);
  await assert.rejects(client.snapshot([TAB_TITLE]), {
    message: 'read bot tabs failed: HTTP 400',
  });
});
