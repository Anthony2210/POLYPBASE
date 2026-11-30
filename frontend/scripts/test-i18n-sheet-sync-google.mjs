import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SHEET_HEADER, TAB_TITLE } from './i18n-sheet-sync.mjs';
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
// encodeURIComponent keeps the single quotes, encodes À, space, é.
const ENCODED_TAB = encodeURIComponent(`'${TAB_TITLE}'`);
assert.equal(ENCODED_TAB, `'%C3%80%20v%C3%A9rifier'`);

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
  titles = [TAB_TITLE, 'Reviewers'],
  values = [],
  valuesSequence = null,
  putStatus = 200,
} = {}) {
  let valuesReads = 0;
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
      if (method === 'GET') {
        valuesReads += 1;
        const value =
          valuesSequence?.[valuesReads - 1] ?? valuesSequence?.[0] ?? values;
        return { status: 200, json: { majorDimension: 'ROWS', values: value } };
      }
      if (method === 'PUT')
        return {
          status: putStatus,
          json: putStatus < 400 ? { updatedCells: 1 } : { error: 'boom' },
        };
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

const sheetCalls = (calls) => calls.filter((call) => call.url.startsWith(BASE));
const writeCalls = (calls) =>
  sheetCalls(calls).filter((call) => call.method !== 'GET');
const putBodies = (calls) =>
  sheetCalls(calls)
    .filter((call) => call.method === 'PUT')
    .map((call) => JSON.parse(call.body));

async function withTemp(callback) {
  const directory = mkdtempSync(join(tmpdir(), 'polypbase-sheet-google-'));
  try {
    return await callback(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('every URL addresses only the bot tab, correctly quoted and encoded', async () => {
  const { client, calls } = await makeClient(
    sheetsHandler({ values: [SHEET_HEADER] }),
  );
  await client.tabExists();
  await client.getTabValues();
  await client.writeTab([SHEET_HEADER, ...makeQueue(1)], 1);
  const sheet = sheetCalls(calls);
  assert.ok(sheet.length >= 3);
  for (const call of sheet) assert.ok(!call.url.includes('Reviewers'));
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
          `${BASE}/values/${ENCODED_TAB}!A1%3AJ?valueRenderOption=FORMULA`,
    ),
  );
  assert.ok(
    sheet.some(
      (call) =>
        call.method === 'PUT' &&
        call.url ===
          `${BASE}/values/${ENCODED_TAB}!A1%3AJ2?valueInputOption=RAW`,
    ),
  );
});

test('shrink and grow write the exact final grid in one PUT', async () => {
  // Shrink: 5 previous rows, 2 new rows -> 5 rows written, 3 blank.
  const previous5 = [
    SHEET_HEADER,
    ...makeQueue(4).map((q) => [
      q.section,
      q.key,
      q.language,
      q.reason,
      q.frSource,
      q.currentText,
      q.role,
      'Done',
      '',
      '',
    ]),
  ];
  const shrink = await makeClient(sheetsHandler({ values: previous5 }));
  await syncBotTab(shrink.client, makeQueue(1));
  assert.equal(putBodies(shrink.calls).length, 1);
  const shrinkBody = putBodies(shrink.calls)[0];
  assert.equal(shrinkBody.range, `'${TAB_TITLE}'!A1:J5`);
  assert.equal(shrinkBody.values.length, 5);
  assert.deepEqual(shrinkBody.values[0], SHEET_HEADER);
  for (let i = 2; i < 5; i += 1)
    assert.deepEqual(shrinkBody.values[i], Array(10).fill(''));
  assert.ok(!shrink.calls.some((call) => call.url.includes(':clear')));

  // Grow: 2 previous rows, 5 new rows -> exactly 5 rows, no padding needed.
  const grow = await makeClient(
    sheetsHandler({ values: [SHEET_HEADER, ['old']] }),
  );
  await syncBotTab(grow.client, makeQueue(4));
  const growBody = putBodies(grow.calls)[0];
  assert.equal(growBody.range, `'${TAB_TITLE}'!A1:J5`);
  assert.equal(growBody.values.length, 5);
  assert.equal(growBody.values[4][1], 'demoKey3');
});

test('a write failure leaves the previous content untouched', async () => {
  await withTemp(async (directory) => {
    const previous = [SHEET_HEADER, ['demo-widgets', 'old', 'en']];
    const { client, calls } = await makeClient(
      sheetsHandler({ values: previous, putStatus: 500 }),
    );
    await assert.rejects(
      syncBotTab(client, makeQueue(2), {
        snapshotPath: join(directory, 'previous-tab.json'),
      }),
      /HTTP 500/,
    );
    assert.equal(writeCalls(calls).length, 1);
    assert.equal(writeCalls(calls)[0].method, 'PUT');
    assert.ok(!calls.some((call) => call.url.includes(':clear')));
    // The recovery snapshot was saved before the failed write.
    const snapshot = readFileSync(join(directory, 'previous-tab.json'), 'utf8');
    assert.ok(snapshot.includes('old'));
    assert.ok(!snapshot.includes(ENV.I18N_SHEET_SPREADSHEET_ID));
  });
});

test('a missing tab is created via addSheet before writing', async () => {
  const { client, calls } = await makeClient(
    sheetsHandler({ titles: ['Reviewers'], values: [] }),
  );
  const result = await syncBotTab(client, makeQueue(2));
  assert.equal(result.aborted, false);
  const batch = sheetCalls(calls).find(
    (call) => call.url === `${BASE}:batchUpdate`,
  );
  assert.equal(batch.method, 'POST');
  const body = JSON.parse(batch.body);
  assert.equal(body.requests[0].addSheet.properties.title, TAB_TITLE);
  assert.equal(putBodies(calls).length, 1);
  assert.equal(putBodies(calls)[0].values.length, 3);
});

test('re-read abort: a tab change before writing aborts without writing', async () => {
  const first = [
    SHEET_HEADER,
    ['demo-widgets', 'old', 'en', '', '', '', '', 'Done', '', ''],
  ];
  const second = [
    SHEET_HEADER,
    ['demo-widgets', 'old', 'en', '', '', '', '', 'Done', 'x', ''],
  ];
  const { client, calls } = await makeClient(
    sheetsHandler({ valuesSequence: [first, second] }),
  );
  const result = await syncBotTab(client, makeQueue(1));
  assert.equal(result.aborted, true);
  assert.match(result.reason, /changed since the first read/);
  assert.equal(writeCalls(calls).length, 0);
});

test('import read is read-only: never creates, never writes', async () => {
  const present = await makeClient(
    sheetsHandler({ values: [SHEET_HEADER, ['r']] }),
  );
  const values = await present.client.readTab();
  assert.equal(values.values.length, 2);
  assert.equal(writeCalls(present.calls).length, 0);
  assert.ok(sheetCalls(present.calls).every((call) => call.method === 'GET'));

  const missing = await makeClient(sheetsHandler({ titles: ['Reviewers'] }));
  await assert.rejects(missing.client.readTab(), MissingTabError);
  assert.equal(writeCalls(missing.calls).length, 0);
  assert.ok(!missing.calls.some((call) => call.url === `${BASE}:batchUpdate`));
});
