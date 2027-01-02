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

test('updatePlannedWeekday PATCHes the admin endpoint and publishes only the weekday without a follow-up request', async () => {
  const h = appHarness();
  installUpdatePlannedWeekday(h);
  h.state.data = {
    ...h.state.data,
    boxes: [harnessBox],
    boxDetails: { 7: { ...harnessBox } },
  };
  const overviewPreview = h.state.data.overview;
  const pending = h.context.updatePlannedWeekday(7, 3);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].method, 'apiPatch');
  assert.equal(h.requests[0].url, '/api/boxes/7/planned-weekday/');
  assert.deepEqual(plain(h.requests[0].payload), { planned_weekday: 3 });
  h.requests[0].resolve({
    ...harnessBox,
    global_code: 'ignored',
    planned_weekday: 3,
  });
  await pending;
  assert.equal(h.requests.length, 1);
  assert.equal(h.state.data.overview, overviewPreview);
  assert.equal(h.state.overviewInvalidations, 1);
  assert.equal(h.state.data.boxDetails[7].planned_weekday, 3);
  assert.equal(h.state.data.boxes[0].planned_weekday, 3);
  assert.equal(h.state.data.boxDetails[7].global_code, harnessBox.global_code);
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
  await pending;
  assert.equal(h.requests.length, 1);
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
  assert.equal(h.requests.length, 1);
  assert.equal(h.state.data.boxDetails[7].planned_weekday, null);
});

// --- Overview planning writes: per-row pending and one coalesced refresh ---

function planningOverview() {
  return {
    months: 3,
    history_start_date: '2025-10-01',
    history_end_date: '2025-12-30',
    planning: {
      reference_date: '2025-12-30',
      current_week: '2026-W01',
      previous_week: '2025-W52',
      counters: { to_record: 0, done: 0, anomalies: 0 },
    },
    results: [
      {
        id: 1,
        planned_weekday: null,
        weekly_status: 'no_day',
        recorded_current_week: false,
        missed_weeks: [],
      },
      {
        id: 2,
        planned_weekday: 2,
        weekly_status: 'upcoming',
        recorded_current_week: false,
        missed_weeks: [],
      },
    ],
  };
}

function planningResult(id, planned_weekday) {
  return {
    id,
    planned_weekday,
    weekly_status: 'upcoming',
    recorded_current_week: false,
    missed_weeks: [],
  };
}

function installOverviewPlanning(h) {
  const { mergeOverviewPlanning, settleOverviewPlanningWrites } = load(
    'src/utils/overviewPlanningWrites.ts',
  );
  h.context.mergeOverviewPlanning = mergeOverviewPlanning;
  h.context.settleOverviewPlanningWrites = settleOverviewPlanningWrites;
  for (const name of [
    'setOverviewPlanningWrites',
    'scheduleOverviewPlanningRefresh',
    'refreshOverviewPlanning',
    'updateOverviewPlanning',
  ]) {
    h.evaluate(functionNode(name).getText());
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

test('overview planning saves stay per-row and coalesce one refresh', async () => {
  const h = appHarness();
  installOverviewPlanning(h);
  h.state.data = { ...h.state.data, overview: planningOverview() };
  const first = h.context.updateOverviewPlanning(1, 1);
  const second = h.context.updateOverviewPlanning(2, 3);
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[0].method, 'apiPatch');
  assert.equal(
    h.requests[0].url,
    '/api/boxes/1/planned-weekday/?return=minimal',
  );
  assert.equal(
    h.requests[1].url,
    '/api/boxes/2/planned-weekday/?return=minimal',
  );
  assert.deepEqual(plain(h.state.planningWrites), {
    1: { target: 1, saving: true },
    2: { target: 3, saving: true },
  });
  h.requests[1].resolve(undefined);
  await second;
  assert.equal(h.state.planningWrites[1].saving, true);
  h.requests[0].resolve(undefined);
  await first;
  assert.deepEqual(plain(h.state.planningWrites), {
    1: { target: 1, saving: false, feedback: 'saved' },
    2: { target: 3, saving: false, feedback: 'saved' },
  });
  await settle();
  const gets = h.requests.filter((request) => request.method === 'apiGet');
  assert.equal(gets.length, 1);
  assert.equal(gets[0].url, '/api/overview/active-boxes/?planning_only=1');
  gets[0].resolve({
    planning: planningOverview().planning,
    results: [planningResult(1, 1), planningResult(2, 3)],
  });
  await tick();
  assert.equal(h.state.data.overview.results[0].planned_weekday, 1);
  assert.equal(h.state.data.overview.results[1].planned_weekday, 3);
  assert.deepEqual(plain(h.state.planningWrites), {
    1: { saving: false, feedback: 'saved' },
    2: { saving: false, feedback: 'saved' },
  });
});

test('a stale refresh does not overwrite a row whose save is still pending', async () => {
  const h = appHarness();
  installOverviewPlanning(h);
  h.state.data = { ...h.state.data, overview: planningOverview() };
  const first = h.context.updateOverviewPlanning(1, 1);
  h.requests[0].resolve(undefined);
  await first;
  await settle();
  const get = h.requests.find((request) => request.method === 'apiGet');
  assert.ok(get);
  const second = h.context.updateOverviewPlanning(1, 3);
  assert.deepEqual(plain(h.state.planningWrites[1]), {
    target: 3,
    saving: true,
  });
  get.resolve({
    planning: planningOverview().planning,
    results: [planningResult(1, 1), planningResult(2, 2)],
  });
  await tick();
  assert.equal(h.state.data.overview.results[0].planned_weekday, null);
  assert.deepEqual(plain(h.state.planningWrites[1]), {
    target: 3,
    saving: true,
  });
  const secondPatch = h.requests.filter(
    (request) => request.method === 'apiPatch',
  )[1];
  secondPatch.resolve(undefined);
  await second;
  assert.deepEqual(plain(h.state.planningWrites[1]), {
    target: 3,
    saving: false,
    feedback: 'saved',
  });
});

test('only the final queued choice is sent, and a late older read cannot undo it', async () => {
  const h = appHarness();
  installOverviewPlanning(h);
  h.state.data = { ...h.state.data, overview: planningOverview() };
  const earlier = h.context.updateOverviewPlanning(1, 1);
  h.requests[0].resolve();
  await earlier;
  await settle();
  const oldRead = h.requests[1];
  const worker = h.context.updateOverviewPlanning(1, 2);
  await h.context.updateOverviewPlanning(1, 4);
  await h.context.updateOverviewPlanning(1, null);
  assert.equal(h.requests.length, 3);
  assert.equal(h.state.planningWrites[1].target, null);
  h.requests[2].resolve();
  await tick();
  assert.deepEqual(plain(h.requests[3].payload), { planned_weekday: null });
  assert.deepEqual(plain(h.state.planningWrites[1]), {
    target: null,
    saving: true,
  });
  h.requests[3].resolve();
  await worker;
  await settle();
  h.requests[4].resolve({
    planning: planningOverview().planning,
    results: [planningResult(1, null), planningResult(2, 2)],
  });
  await tick();
  oldRead.resolve({
    planning: planningOverview().planning,
    results: [planningResult(1, 1), planningResult(2, 2)],
  });
  await tick();
  assert.equal(h.state.data.overview.results[0].planned_weekday, null);
  assert.equal(h.state.planningWrites[1].feedback, 'saved');
});

test('a failed queued save returns that row to its last acknowledged day', async () => {
  const h = appHarness();
  installOverviewPlanning(h);
  h.state.data = { ...h.state.data, overview: planningOverview() };
  const first = h.context.updateOverviewPlanning(1, 1);
  const second = h.context.updateOverviewPlanning(2, 3);
  await h.context.updateOverviewPlanning(1, 5);
  h.requests[0].resolve();
  await tick();
  const denial = new h.context.ApiError('Forbidden');
  denial.status = 403;
  h.requests[2].reject(denial);
  await first;
  assert.deepEqual(plain(h.state.planningWrites[1]), {
    target: 1,
    saving: false,
    feedback: 'forbidden',
  });
  assert.deepEqual(plain(h.state.planningWrites[2]), {
    target: 3,
    saving: true,
  });
  h.requests[1].resolve(undefined);
  await second;
});
