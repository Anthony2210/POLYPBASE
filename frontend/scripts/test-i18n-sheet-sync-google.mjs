import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BACKUP_TAB_TITLE,
  SHEET_HEADER,
  TAB_TITLE,
} from './i18n-sheet-sync.mjs';
import {
  MissingTabError,
  createSheetsClient,
  resolveConfig,
  syncBotTab,
} from './i18n-sheet-sync-google.mjs';

const ENV = {
  I18N_SHEET_SPREADSHEET_ID: 'sheet-id-123',
  ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example/actions/token',
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-request-token',
  I18N_SHEET_SYNC_WORKLOAD_IDENTITY_PROVIDER:
    '//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/p/providers/pr',
  I18N_SHEET_SYNC_SERVICE_ACCOUNT: 'bot@example.iam.gserviceaccount.com',
};

const BASE = `https://sheets.googleapis.com/v4/spreadsheets/${ENV.I18N_SHEET_SPREADSHEET_ID}`;
// encodeURIComponent keeps quotes and parentheses, encodes À, space, é.
const ENCODED_MAIN = encodeURIComponent(`'${TAB_TITLE}'`);
const ENCODED_BACKUP = encodeURIComponent(`'${BACKUP_TAB_TITLE}'`);
assert.equal(ENCODED_MAIN, `'%C3%80%20v%C3%A9rifier'`);
assert.equal(ENCODED_BACKUP, `'%C3%80%20v%C3%A9rifier%20(sauvegarde)'`);

function mockFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const call = {
      url: String(url),
      method: options.method ?? 'GET',
      body: options.body == null ? undefined : String(options.body),
    };
    calls.push(call);
    const res = handler(call);
    return {
      ok: res.status < 400,
      status: res.status,
      json: async () => res.json,
      text: async () =>
        typeof res.json === 'string' ? res.json : JSON.stringify(res.json),
    };
  };
  return { calls, fetchImpl };
}

function sheetsHandler({
  titles = [TAB_TITLE, BACKUP_TAB_TITLE, 'Reviewers'],
  valuesByTitle = {},
  mainValuesSequence = null,
  failMainPut = false,
} = {}) {
  let mainReads = 0;
  return (call) => {
    const { url, method } = call;
    if (url.startsWith(ENV.ACTIONS_ID_TOKEN_REQUEST_URL))
      return { status: 200, json: { value: 'oidc-jwt' } };
    if (url === 'https://sts.googleapis.com/v1/token')
      return { status: 200, json: { access_token: 'sts-token' } };
    if (url.startsWith('https://iamcredentials.googleapis.com/'))
      return { status: 200, json: { accessToken: 'sheets-token' } };
    if (url === `${BASE}?fields=sheets.properties.title`)
      return {
        status: 200,
        json: { sheets: titles.map((title) => ({ properties: { title } })) },
      };
    if (url.startsWith(`${BASE}/values/`)) {
      const isMain = url.includes(ENCODED_MAIN);
      if (method === 'GET') {
        if (isMain) {
          mainReads += 1;
          const values =
            mainValuesSequence?.[mainReads - 1] ??
            mainValuesSequence?.[0] ??
            valuesByTitle[TAB_TITLE] ??
            [];
          return { status: 200, json: { majorDimension: 'ROWS', values } };
        }
        return {
          status: 200,
          json: {
            majorDimension: 'ROWS',
            values: valuesByTitle[BACKUP_TAB_TITLE] ?? [],
          },
        };
      }
      if (method === 'PUT') {
        if (isMain && failMainPut)
          return { status: 500, json: { error: 'boom' } };
        return { status: 200, json: { updatedCells: 1 } };
      }
    }
    if (url === `${BASE}:batchUpdate`)
      return { status: 200, json: { replies: [{}] } };
    throw new Error(`unexpected call: ${method} ${url}`);
  };
}

async function makeClient(handler) {
  const { calls, fetchImpl } = mockFetch(handler);
  const client = await createSheetsClient(resolveConfig(ENV), fetchImpl);
  return { client, calls };
}

const queueItem = (n) => ({
  section: 'demo-widgets',
  key: `demoKey${n}`,
  language: 'en',
  reason: 'AI text',
  frSource: `Source ${n}`,
  currentText: `Text ${n}`,
  role: 'english-reviewer',
});
const makeQueue = (n) => Array.from({ length: n }, (_, i) => queueItem(i));
const mainRow = (n, reviewer = ['Done', '', 'remark']) => [
  'demo-widgets',
  `oldKey${n}`,
  'en',
  'AI text',
  `Old source ${n}`,
  `Old text ${n}`,
  'english-reviewer',
  ...reviewer,
];

const sheetCalls = (calls) => calls.filter((call) => call.url.startsWith(BASE));
const writeCalls = (calls) =>
  sheetCalls(calls).filter((call) => call.method !== 'GET');
const putCalls = (calls) =>
  sheetCalls(calls).filter((call) => call.method === 'PUT');
const putTo = (calls, encodedTab) =>
  putCalls(calls).filter((call) => call.url.includes(encodedTab));

test('every URL targets one of the two bot-owned tabs only', async () => {
  const { client, calls } = await makeClient(
    sheetsHandler({ valuesByTitle: { [TAB_TITLE]: [SHEET_HEADER] } }),
  );
  await client.tabExists(TAB_TITLE);
  await client.getTabValues(TAB_TITLE);
  await client.getTabValues(BACKUP_TAB_TITLE);
  await client.writeTab([SHEET_HEADER, ...makeQueue(1)], 1, TAB_TITLE);
  await client.writeTab([SHEET_HEADER], 2, BACKUP_TAB_TITLE);
  const sheet = sheetCalls(calls);
  assert.ok(sheet.length >= 5);
  for (const call of sheet) {
    assert.ok(!call.url.includes('Reviewers'));
    if (call.url.includes('/values/'))
      assert.ok(
        call.url.includes(ENCODED_MAIN) || call.url.includes(ENCODED_BACKUP),
      );
  }
  assert.ok(
    sheet.some(
      (call) =>
        call.method === 'GET' &&
        call.url === `${BASE}?fields=sheets.properties.title`,
    ),
  );
  assert.ok(
    sheet.some(
      (call) =>
        call.method === 'GET' &&
        call.url ===
          `${BASE}/values/${ENCODED_MAIN}!A1%3AJ?valueRenderOption=FORMULA`,
    ),
  );
  assert.ok(
    sheet.some(
      (call) =>
        call.method === 'PUT' &&
        call.url ===
          `${BASE}/values/${ENCODED_MAIN}!A1%3AJ2?valueInputOption=RAW`,
    ),
  );
  assert.ok(
    sheet.some(
      (call) =>
        call.method === 'PUT' &&
        call.url ===
          `${BASE}/values/${ENCODED_BACKUP}!A1%3AJ2?valueInputOption=RAW`,
    ),
  );
});

test('sync writes the exact main grid and copies the previous cells to the backup tab', async () => {
  const previousMain = [
    SHEET_HEADER,
    mainRow(0),
    mainRow(1),
    mainRow(2),
    mainRow(3),
  ];
  const previousBackup = [
    SHEET_HEADER,
    ...Array.from({ length: 7 }, () => ['old']),
  ];
  const { client, calls } = await makeClient(
    sheetsHandler({
      valuesByTitle: {
        [TAB_TITLE]: previousMain,
        [BACKUP_TAB_TITLE]: previousBackup,
      },
    }),
  );
  const result = await syncBotTab(client, makeQueue(1));
  assert.equal(result.aborted, false);

  // Main shrinks from 5 to 2 rows: one PUT, 5 rows, 3 blank padding rows.
  const mainPuts = putTo(calls, ENCODED_MAIN);
  assert.equal(mainPuts.length, 1);
  const mainBody = JSON.parse(mainPuts[0].body);
  assert.equal(mainBody.range, `'${TAB_TITLE}'!A1:J5`);
  assert.equal(mainBody.values.length, 5);
  assert.deepEqual(mainBody.values[0], SHEET_HEADER);
  assert.equal(mainBody.values[1][1], 'demoKey0');
  for (let i = 2; i < 5; i += 1)
    assert.deepEqual(mainBody.values[i], Array(10).fill(''));

  // Backup is fully overwritten with the previous main cells, padded to its
  // own previous row count (8): 5 previous main rows + 3 blank rows.
  const backupPuts = putTo(calls, ENCODED_BACKUP);
  assert.equal(backupPuts.length, 1);
  const backupBody = JSON.parse(backupPuts[0].body);
  assert.equal(backupBody.range, `'${BACKUP_TAB_TITLE}'!A1:J8`);
  assert.equal(backupBody.values.length, 8);
  assert.deepEqual(backupBody.values[0], SHEET_HEADER);
  assert.deepEqual(backupBody.values[1], mainRow(0));
  assert.deepEqual(backupBody.values[4], mainRow(3));
  for (let i = 5; i < 8; i += 1)
    assert.deepEqual(backupBody.values[i], Array(10).fill(''));

  // The backup is written before the main tab, and no clear call exists.
  assert.ok(!calls.some((call) => call.url.includes(':clear')));
  assert.ok(
    putCalls(calls).findIndex((call) => call.url.includes(ENCODED_BACKUP)) <
      putCalls(calls).findIndex((call) => call.url.includes(ENCODED_MAIN)),
  );
});

test('a main write failure still leaves the backup written, previous content otherwise untouched', async () => {
  const previousMain = [SHEET_HEADER, mainRow(0)];
  const { client, calls } = await makeClient(
    sheetsHandler({
      valuesByTitle: { [TAB_TITLE]: previousMain },
      failMainPut: true,
    }),
  );
  await assert.rejects(syncBotTab(client, makeQueue(2)), /HTTP 500/);
  assert.equal(writeCalls(calls).length, 2);
  assert.equal(putTo(calls, ENCODED_BACKUP).length, 1);
  assert.equal(putTo(calls, ENCODED_MAIN).length, 1);
  assert.ok(!calls.some((call) => call.url.includes(':clear')));
  const backupBody = JSON.parse(putTo(calls, ENCODED_BACKUP)[0].body);
  assert.deepEqual(backupBody.values[1], mainRow(0));
});

test('missing bot tabs are created in one batchUpdate, including the backup tab', async () => {
  const { client, calls } = await makeClient(
    sheetsHandler({ titles: ['Reviewers'] }),
  );
  const result = await syncBotTab(client, makeQueue(2));
  assert.equal(result.aborted, false);
  const batches = sheetCalls(calls).filter(
    (call) => call.url === `${BASE}:batchUpdate`,
  );
  assert.equal(batches.length, 1);
  const requests = JSON.parse(batches[0].body).requests;
  assert.deepEqual(
    requests.map((request) => request.addSheet.properties.title),
    [TAB_TITLE, BACKUP_TAB_TITLE],
  );
  // Main tab received the new rows; backup received the (empty) previous main.
  assert.equal(putTo(calls, ENCODED_MAIN).length, 1);
  assert.equal(JSON.parse(putTo(calls, ENCODED_MAIN)[0].body).values.length, 3);
  assert.equal(putTo(calls, ENCODED_BACKUP).length, 1);
});

test('re-read abort: a main tab change before writing aborts without any write', async () => {
  const first = [SHEET_HEADER, mainRow(0)];
  const second = [SHEET_HEADER, mainRow(0, ['Done', 'x', ''])];
  const { client, calls } = await makeClient(
    sheetsHandler({ mainValuesSequence: [first, second] }),
  );
  const result = await syncBotTab(client, makeQueue(1));
  assert.equal(result.aborted, true);
  assert.match(result.reason, /changed since the first read/);
  assert.equal(writeCalls(calls).length, 0);
});

test('import read is read-only: main tab only, never the backup, never writes', async () => {
  const present = await makeClient(
    sheetsHandler({ valuesByTitle: { [TAB_TITLE]: [SHEET_HEADER, ['r']] } }),
  );
  const values = await present.client.readTab();
  assert.equal(values.values.length, 2);
  assert.equal(writeCalls(present.calls).length, 0);
  assert.ok(
    sheetCalls(present.calls).every(
      (call) => call.method === 'GET' && !call.url.includes(ENCODED_BACKUP),
    ),
  );

  const missing = await makeClient(sheetsHandler({ titles: ['Reviewers'] }));
  await assert.rejects(missing.client.readTab(), MissingTabError);
  assert.equal(writeCalls(missing.calls).length, 0);
  assert.ok(
    !missing.calls.some(
      (call) =>
        call.url === `${BASE}:batchUpdate` || call.url.includes(ENCODED_BACKUP),
    ),
  );
});
