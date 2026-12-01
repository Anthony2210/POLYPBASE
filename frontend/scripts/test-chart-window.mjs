import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = readFileSync(
  new URL('../src/utils/chartWindow.ts', import.meta.url),
  'utf8',
);
const { outputText } = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const exports = {};
class FixedDate extends Date {
  constructor(...args) {
    super(...(args.length ? args : ['2026-08-20T12:00:00']));
  }
}
vm.runInNewContext(outputText, { exports, Date: FixedDate });

const locationSource = readFileSync(
  new URL('../src/utils/chartLocations.ts', import.meta.url),
  'utf8',
);
const { outputText: locationOutputText } = ts.transpileModule(locationSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
});
const locationExports = {};
vm.runInNewContext(locationOutputText, { exports: locationExports });

test('preview window includes the latest reading, recent, historical or future', () => {
  for (const latest of [
    '2026-08-19',
    '2026-07-31',
    '2024-02-29',
    '2023-01-31',
    '2027-01-01',
  ]) {
    const dates = ['2022-01-01', latest];
    const offset = exports.getLatestChartWindowOffset(dates);
    const window = exports.buildChartWindow(dates, offset, 6);
    assert.ok(window.startDate <= latest && window.endDate >= latest, latest);
    assert.equal(dates[0], '2022-01-01');
  }
});
test('preview offset handles empty, invalid and unordered dates', () => {
  assert.equal(exports.getLatestChartWindowOffset([]), 0);
  assert.equal(exports.getLatestChartWindowOffset(['invalid']), 0);
  assert.equal(
    exports.getLatestChartWindowOffset(['2026-07-31', '2024-01-01']),
    0,
  );
});
test('recent movements do not hide an older latest biological reading', () => {
  const sourceDates = ['2024-02-29', '2026-08-01'];
  const offset = exports.getLatestChartWindowOffset(
    sourceDates,
    ['2024-02-29'],
    6,
  );
  const window = exports.buildChartWindow(sourceDates, offset, 6);
  assert.ok(window.startDate <= '2024-02-29' && window.endDate >= '2024-02-29');
});
test('existing chart windows still clamp before the first reading', () => {
  const window = exports.buildChartWindow(['2026-07-01'], 9999, 6);
  assert.equal(window.offset, 0);
  assert.equal(window.hasOlderWindow, false);
});
test('an inactive location with an unknown end remains visible through its last reading', () => {
  const locations = [
    {
      id: 1,
      name: 'Armoire 10 C',
      startsAt: '2023-01-01T08:00:00Z',
      endsAt: null,
      endDateUnknown: true,
    },
  ];
  const periods = locationExports.resolveChartLocationPeriods(
    locations,
    '2026-08-20',
    '2023-05-14',
  );

  assert.equal(periods[0].startDate, '2023-01-01');
  assert.equal(periods[0].endDate, '2023-05-14');
  assert.equal(
    locationExports.findChartLocationAtDate(locations, '2023-05-14'),
    'Armoire 10 C',
  );
});
test('location periods keep repeated stays, short visits and historical gaps distinct', () => {
  const locations = [
    {
      id: 1,
      name: 'Zone 5',
      startsAt: '2026-01-01T10:00:00Z',
      endsAt: '2026-01-09T10:00:00Z',
    },
    {
      id: 2,
      name: 'Zone 15',
      startsAt: '2026-01-12T10:00:00Z',
      endsAt: '2026-01-12T20:00:00Z',
    },
    {
      id: 3,
      name: 'Zone 5',
      startsAt: '2026-01-14T10:00:00Z',
      endsAt: '2026-01-20T10:00:00Z',
    },
  ];
  const periods = locationExports.resolveChartLocationPeriods(
    locations,
    '2026-02-01',
    '',
  );
  assert.equal(periods.length, 3);
  assert.equal(periods[1].startDate, '2026-01-12');
  assert.equal(periods[1].endDate, '2026-01-12');
  assert.equal(
    locationExports.findChartLocationAtDate(locations, '2026-01-11'),
    undefined,
  );
  assert.equal(
    locationExports.findChartLocationAtDate(locations, '2026-01-16'),
    'Zone 5',
  );
});

test('source locations never extend an unknown end to a reading or a following period', () => {
  const locations = Object.freeze([
    Object.freeze({
      id: 1,
      name: 'JKA zone 2',
      startsAt: '2026-01-12T08:00:00Z',
      endsAt: null,
      endDateUnknown: true,
    }),
    Object.freeze({
      id: 2,
      name: 'JKA zone 3',
      startsAt: '2026-02-02T08:00:00Z',
      endsAt: '2026-02-04T08:00:00Z',
    }),
  ]);
  assert.equal(
    locationExports.findSourceChartLocationAtDate([], '2025-12-29'),
    undefined,
  );
  assert.equal(
    locationExports.findSourceChartLocationAtDate(locations, '2025-12-29'),
    undefined,
  );
  assert.equal(
    locationExports.findSourceChartLocationAtDate(locations, '2026-01-12'),
    'JKA zone 2',
  );
  assert.equal(
    locationExports.findSourceChartLocationAtDate(locations, '2026-01-19'),
    undefined,
  );
  assert.equal(
    locationExports.findSourceChartLocationAtDate(locations, '2026-02-01'),
    undefined,
  );
  assert.equal(
    locationExports.findSourceChartLocationAtDate(locations, '2026-02-02'),
    'JKA zone 3',
  );
  assert.equal(
    locationExports.findSourceChartLocationAtDate(locations, '2026-02-04'),
    'JKA zone 3',
  );
  assert.equal(
    locationExports.findSourceChartLocationAtDate(locations, '2026-02-05'),
    undefined,
  );
});

for (const { season, enteredOn, previousDay, movementDay, offset } of [
  {
    season: 'winter',
    enteredOn: '2026-01-15',
    previousDay: '2026-01-14',
    movementDay: '2026-02-10',
    offset: '+01:00',
  },
  {
    season: 'summer',
    enteredOn: '2026-07-15',
    previousDay: '2026-07-14',
    movementDay: '2026-08-10',
    offset: '+02:00',
  },
]) {
  const initialLocation = Object.freeze({
    id: 1,
    name: 'Initial zone',
    startsAt: `${enteredOn}T00:00:00${offset}`,
    endsAt: null,
  });
  const locations = Object.freeze([initialLocation]);

  test(`backdated initial location starts on entered_on at Paris ${season} midnight (${offset})`, () => {
    // UTC midnight conversion would incorrectly move this band to the previous day.
    assert.equal(
      new Date(initialLocation.startsAt).toISOString().slice(0, 10),
      previousDay,
    );
    const periods = locationExports.resolveChartLocationPeriods(
      locations,
      '2026-08-20',
      enteredOn,
    );
    assert.equal(periods.length, 1);
    assert.equal(periods[0].startDate, enteredOn);
    assert.equal(periods[0].endDate, '2026-08-20');
    assert.equal(periods[0].startsAt, initialLocation.startsAt);
  });

  test(`selected scientific date resolves the backdated initial location (${offset})`, () => {
    const measurement = Object.freeze({
      date: enteredOn,
      recordedAt: '2026-08-20T12:00:00+02:00',
    });
    for (const resolve of [
      locationExports.findChartLocationAtDate,
      locationExports.findSourceChartLocationAtDate,
    ]) {
      assert.equal(resolve(locations, measurement.date), 'Initial zone');
    }
    const windowOffset = exports.getLatestChartWindowOffset(
      [measurement.date],
      [measurement.date],
      6,
    );
    const window = exports.buildChartWindow(
      [measurement.date],
      windowOffset,
      6,
    );
    assert.ok(
      window.startDate <= measurement.date &&
        window.endDate >= measurement.date,
    );
  });

  test(`subsequent movement keeps the backdated initial stay and wins on the movement day (${offset})`, () => {
    const movedAt = `${movementDay}T14:30:00${offset}`;
    // Deliberately unordered, immutable input also guards against rewriting the API history.
    const movedLocations = Object.freeze([
      Object.freeze({
        id: 2,
        name: 'Next zone',
        startsAt: movedAt,
        endsAt: null,
      }),
      Object.freeze({ ...initialLocation, endsAt: movedAt }),
    ]);
    const measurement = Object.freeze({
      date: enteredOn,
      recordedAt: '2026-08-20T12:00:00+02:00',
    });
    const periods = locationExports.resolveChartLocationPeriods(
      movedLocations,
      '2026-08-20',
      measurement.date,
    );
    assert.equal(periods.length, 2);
    assert.equal(periods[0].startDate, enteredOn);
    assert.equal(periods[0].endDate, movementDay);
    assert.equal(periods[0].endsAt, movedAt);
    assert.equal(periods[1].startDate, movementDay);
    assert.equal(periods[1].startsAt, movedAt);
    assert.equal(periods[1].endDate, '2026-08-20');
    for (const resolve of [
      locationExports.findChartLocationAtDate,
      locationExports.findSourceChartLocationAtDate,
    ]) {
      assert.equal(resolve(movedLocations, measurement.date), 'Initial zone');
      assert.equal(resolve(movedLocations, movementDay), 'Next zone');
      assert.equal(
        resolve(movedLocations, measurement.recordedAt.slice(0, 10)),
        'Next zone',
      );
    }
  });

  test(`local midnight does not fabricate location prehistory or backfill a missing initial stay (${offset})`, () => {
    const laterLocations = Object.freeze([
      Object.freeze({
        id: 2,
        name: 'Next zone',
        startsAt: `${movementDay}T14:30:00${offset}`,
        endsAt: null,
      }),
    ]);
    for (const resolve of [
      locationExports.findChartLocationAtDate,
      locationExports.findSourceChartLocationAtDate,
    ]) {
      assert.equal(resolve(locations, previousDay), undefined);
      assert.equal(resolve(laterLocations, enteredOn), undefined);
      assert.equal(resolve([], enteredOn), undefined);
    }
    const periods = locationExports.resolveChartLocationPeriods(
      laterLocations,
      '2026-08-20',
      enteredOn,
    );
    assert.equal(periods.length, 1);
    assert.equal(periods[0].startDate, movementDay);
    assert.equal(
      locationExports.resolveChartLocationPeriods([], '2026-08-20', enteredOn)
        .length,
      0,
    );
  });
}

test('an unknown location end is not extended when no reading supports it', () => {
  const periods = locationExports.resolveChartLocationPeriods(
    [
      {
        id: 1,
        name: 'Armoire 10 C',
        startsAt: '2023-01-01T08:00:00Z',
        endsAt: null,
        endDateUnknown: true,
      },
    ],
    '2026-08-20',
    '',
  );

  assert.equal(periods[0].endDate, '2023-01-01');
});
