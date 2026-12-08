import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';

import test from 'node:test';

import {
  appHarness,
  functionNode,
  tick,
} from './app-operation-test-harness.mjs';

import { moduleLoader } from './sharing-test-harness.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

const load = moduleLoader();

const weekday = load('src/utils/weekday.ts');

// --- Weekday names come from the locale (Intl), never a hard-coded list ---

test('weekday util lists ISO days 1..7 and formats names through Intl per locale', () => {
  assert.deepEqual([...weekday.PLANNED_WEEKDAYS], [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(weekday.formatWeekdayName(1, 'fr-FR'), 'lundi');
  assert.equal(weekday.formatWeekdayName(3, 'fr-FR'), 'mercredi');
  assert.equal(weekday.formatWeekdayName(7, 'fr-FR'), 'dimanche');
  assert.equal(weekday.formatWeekdayName(1, 'en-GB'), 'Monday');
  assert.equal(weekday.formatWeekdayName(5, 'en-GB'), 'Friday');
  assert.equal(weekday.formatWeekdayName(7, 'en-GB'), 'Sunday');
  assert.equal(weekday.formatWeekdayName(1, 'ja-JP'), '月曜日');
  assert.equal(weekday.formatWeekdayName(7, 'ja-JP'), '日曜日');
  assert.doesNotMatch(
    read('../src/utils/weekday.ts'),
    /lundi|mercredi|Monday|月曜日/,
    'weekday names must not be hard-coded',
  );
});

// --- PATCH mutation in App: success and error ---

const harnessBox = {
  id: 7,
  global_code: 'BOX-7',
  organization: { id: 1, name: 'Isolated laboratory' },
  status: 'active',
  planned_weekday: null,
};

// Payloads are created inside the VM realm; compare plain JSON copies.
const plain = (value) => JSON.parse(JSON.stringify(value));

// The harness installs a fixed function list; install the new mutation on demand.
function installUpdatePlannedWeekday(h) {
  h.evaluate(functionNode('updatePlannedWeekday').getText());
  assert.equal(typeof h.context.updatePlannedWeekday, 'function');
}

test('updatePlannedWeekday PATCHes the admin endpoint and publishes the returned detail', async () => {
  const h = appHarness();
  installUpdatePlannedWeekday(h);
  h.state.data = {
    ...h.state.data,
    boxes: [harnessBox],
    boxDetails: { 7: { ...harnessBox } },
  };
  const pending = h.context.updatePlannedWeekday(7, 3);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].method, 'apiPatch');
  assert.equal(h.requests[0].url, '/api/boxes/7/planned-weekday/');
  assert.deepEqual(plain(h.requests[0].payload), { planned_weekday: 3 });
  h.requests[0].resolve({ ...harnessBox, planned_weekday: 3 });
  await tick();
  assert.equal(h.state.data.boxDetails[7].planned_weekday, 3);
  assert.equal(h.state.data.overview, null);
  // A guarded fresh read follows the write.
  assert.equal(h.requests[1].method, 'apiGet');
  assert.equal(h.requests[1].url, '/api/boxes/7/');
  h.requests[1].resolve({ ...harnessBox, planned_weekday: 3 });
  await pending;
  assert.equal(h.state.data.boxDetails[7].planned_weekday, 3);
});

test('updatePlannedWeekday sends null to clear the day', async () => {
  const h = appHarness();
  installUpdatePlannedWeekday(h);
  h.state.data = {
    ...h.state.data,
    boxes: [{ ...harnessBox, planned_weekday: 5 }],
    boxDetails: { 7: { ...harnessBox, planned_weekday: 5 } },
  };
  const pending = h.context.updatePlannedWeekday(7, null);
  assert.deepEqual(plain(h.requests[0].payload), { planned_weekday: null });
  h.requests[0].resolve({ ...harnessBox, planned_weekday: null });
  await tick();
  h.requests[1].resolve({ ...harnessBox, planned_weekday: null });
  await pending;
  assert.equal(h.state.data.boxDetails[7].planned_weekday, null);
});

test('updatePlannedWeekday propagates a 403 so the sheet can show a clear message', async () => {
  const h = appHarness();
  installUpdatePlannedWeekday(h);
  h.state.data = {
    ...h.state.data,
    boxes: [harnessBox],
    boxDetails: { 7: { ...harnessBox } },
  };
  const pending = h.context.updatePlannedWeekday(7, 2);
  const denial = new h.context.ApiError(403, 'Forbidden');
  denial.status = 403;
  h.requests[0].reject(denial);
  await assert.rejects(pending, (error) => error.status === 403);
  // No write is replayed and the local value is untouched.
  assert.equal(
    h.requests.filter((request) => request.method !== 'apiPatch').length,
    0,
  );
  assert.equal(h.state.data.boxDetails[7].planned_weekday, null);
});
