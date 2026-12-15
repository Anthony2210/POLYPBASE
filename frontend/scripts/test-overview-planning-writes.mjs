import assert from 'node:assert/strict';

import test from 'node:test';

import { moduleLoader } from './sharing-test-harness.mjs';

const load = moduleLoader();

const { mergeOverviewPlanning, settleOverviewPlanningWrites } = load(
  'src/utils/overviewPlanningWrites.ts',
);

// Helpers return objects from the module's VM realm; compare plain JSON copies.
const plain = (value) => JSON.parse(JSON.stringify(value));

function overview(results) {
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
    results,
  };
}

function row(id, planned_weekday) {
  return {
    id,
    planned_weekday,
    weekly_status: 'upcoming',
    recorded_current_week: false,
    missed_weeks: [],
  };
}

test('a refresh keeps a row whose save is still in flight', () => {
  const current = overview([row(1, 2), row(2, 3)]);
  const merged = mergeOverviewPlanning(
    current,
    {
      planning: {
        ...current.planning,
        counters: { to_record: 1, done: 0, anomalies: 0 },
      },
      results: [row(1, 5), row(2, 3)],
    },
    { 1: { target: 5, saving: true } },
    new Map([[1, 1]]),
    new Map([[1, 1]]),
  );
  assert.equal(merged.results[0].planned_weekday, 2);
  assert.equal(merged.results[1].planned_weekday, 3);
  assert.deepEqual(merged.planning.counters, {
    to_record: 1,
    done: 0,
    anomalies: 0,
  });
});

test('a late refresh does not undo a newer save', () => {
  const current = overview([row(1, 2)]);
  const merged = mergeOverviewPlanning(
    current,
    { planning: current.planning, results: [row(1, 2)] },
    { 1: { target: 5, saving: false } },
    new Map([[1, 1]]),
    new Map([[1, 2]]),
  );
  assert.equal(merged.results[0].planned_weekday, 2);
});

test('a refresh applies rows with no newer save', () => {
  const current = overview([row(1, 2), row(2, 3)]);
  const merged = mergeOverviewPlanning(
    current,
    { planning: current.planning, results: [row(1, 5), row(2, 3)] },
    {},
    new Map(),
    new Map(),
  );
  assert.equal(merged.results[0].planned_weekday, 5);
  assert.equal(merged.results[1].planned_weekday, 3);
});

test('settling drops reconciled overrides and keeps pending or newer ones', () => {
  const settled = settleOverviewPlanningWrites(
    {
      1: { target: 5, saving: false },
      2: { target: 3, saving: true },
      3: { target: 4, saving: false },
    },
    new Map([
      [1, 1],
      [2, 2],
      [3, 3],
    ]),
    new Map([
      [1, 1],
      [2, 2],
      [3, 4],
    ]),
  );
  assert.deepEqual(plain(settled), {
    2: { target: 3, saving: true },
    3: { target: 4, saving: false },
  });
});
