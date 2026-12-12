import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as scales from 'd3-scale';
import * as shapes from 'd3-shape';
import {
  appHarness,
  ast,
  deferred,
  source as appSource,
} from './app-operation-test-harness.mjs';
import { resourceClient } from './resource-test-harness.mjs';

const compilerOptions = {
  module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2022,
};
function loadModule(relativePath, dependencies = {}, globals = {}) {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { ...compilerOptions, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports = {};
  vm.runInNewContext(
    outputText,
    {
      exports,
      Date,
      AbortController,
      DOMException,
      URLSearchParams,
      ...globals,
      require(name) {
        assert.ok(
          Object.hasOwn(dependencies, name),
          `Unexpected dependency: ${name}`,
        );
        return dependencies[name];
      },
    },
    { filename: relativePath },
  );
  return exports;
}
// Only DOM-facing hooks are stubbed; geometry, JSX, utilities and D3 execute unchanged.
const chartJsx = (type, props, key) => ({ type, props, key });
function loadTrendChart(reactOverrides = {}) {
  return loadModule('../src/components/BiologicalTrendChart.tsx', {
    react: {
      useState: (initial) => [initial, () => {}],
      useMemo: (factory) => factory(),
      useRef: (initial) => ({ current: initial }),
      useId: () => 'synthetic-overview-chart',
      useEffect() {},
      useLayoutEffect() {},
      ...reactOverrides,
    },
    'react/jsx-runtime': {
      jsx: chartJsx,
      jsxs: chartJsx,
      Fragment: Symbol('Fragment'),
    },
    'd3-scale': scales,
    'd3-shape': shapes,
    '../utils/userIdentity': loadModule('../src/utils/userIdentity.ts'),
    '../utils/dateFormat': loadModule('../src/utils/dateFormat.ts'),
    '../utils/chartBiology': loadModule('../src/utils/chartBiology.ts', {
      './environmentFormat': loadModule('../src/utils/environmentFormat.ts'),
    }),
    '../utils/chartLocations': loadModule('../src/utils/chartLocations.ts'),
    '../utils/environmentFormat': loadModule(
      '../src/utils/environmentFormat.ts',
    ),
    get '../utils/temperatureGeometry'() {
      return loadModule('../src/utils/temperatureGeometry.ts');
    },
  });
}
const trendChart = loadTrendChart();
const {
  applyHistoricalTransitions,
  projectBoxHistory,
  projectRecordedMovements,
} = loadModule('../src/utils/boxHistory.ts');
const chartWindow = loadModule('../src/utils/chartWindow.ts');
const chartLocations = loadModule('../src/utils/chartLocations.ts');
const {
  overviewDefaultRange,
  normalizeOverviewMeasurements,
  scopeOverviewTemperatures,
  createOverviewHistory,
} = loadModule('../src/utils/overviewHistory.ts', {
  './chartWindow': chartWindow,
  './chartLocations': chartLocations,
});
// VM objects have different prototypes; compare their plain, serializable values.
const plain = (value) => JSON.parse(JSON.stringify(value));

const recentRange = { startDate: '2026-07-03', endDate: '2026-10-03' };
const olderRange = { startDate: '2024-02-01', endDate: '2024-05-01' };
const otherOlderRange = { startDate: '2025-01-15', endDate: '2025-04-15' };
const loadedRange = { startDate: '2026-08-01', endDate: '2026-09-01' };
// Entirely invented fixtures: no operational records, names, or organization data.
const measurements = Array.from({ length: 140 }, (_, index) => {
  const date = new Date(Date.UTC(2024, 1, 1 + index * 7))
    .toISOString()
    .slice(0, 10);
  return {
    id: index + 1,
    measured_on: date,
    polyp_count: index % 5 === 0 ? 0 : index * 13,
    ephyrae_count: index % 3 === 0 ? 0 : index * 7,
    strobila_count: index % 4,
    salinity_psu: index % 3 === 0 ? null : index % 3 === 1 ? '0.00' : '31.25',
    culture_status: 'synthetic',
    needs_attention: false,
    notes: 'Synthetic test only',
    user: null,
    created_at: `${date}T12:00:00Z`,
    can_edit: false,
    edit_deadline: null,
    edit_restriction: 'role_read_only',
  };
});
const expectedMeasurements = measurements.map((point) => ({
  date: point.measured_on,
  polyp_count: point.polyp_count,
  ephyrae_count: point.ephyrae_count,
  salinity_psu: point.salinity_psu,
}));
const locations = [
  {
    id: 1,
    thermal_zone: { id: 1, name: 'Synthetic zone' },
    starts_at: '2024-02-01T12:00:00Z',
    ends_at: null,
    end_date_unknown: false,
    notes: 'Synthetic test only',
  },
];
const detailTemperatures = [
  {
    date: '2026-07-03',
    average_temperature_c: 0,
    zone_id: 2,
    zone_name: 'Previous synthetic zone',
  },
  {
    date: '2026-10-03',
    average_temperature_c: 18,
    zone_id: 1,
    zone_name: 'Synthetic zone',
  },
];
const detailMovements = [
  { id: 84, kind: 'ordinary', moved_at: '2024-06-15T12:00:00Z' },
  { id: 85, kind: 'unclassified', moved_at: '2026-09-10T12:00:00Z' },
];
const detail = {
  id: 901,
  movements: detailMovements,
  biological_measurements: [...measurements].reverse(),
  locations,
  temperature_history: detailTemperatures,
};
function initialState() {
  return {
    range: { ...recentRange },
    measurements: expectedMeasurements.filter(
      (point) => point.date >= recentRange.startDate,
    ),
    locations: [],
    movements: detailMovements.slice(1),
    temperatures: [{ date: '2026-10-03', average_temperature_c: 20 }],
    complete: false,
    loading: false,
    failedRange: null,
  };
}
function historyHarness(load = () => Promise.resolve(detail)) {
  const initial = initialState();
  const publications = [];
  let state = initial;
  let loads = 0;
  const controller = createOverviewHistory(
    initial,
    recentRange.startDate,
    () => {
      loads += 1;
      return load();
    },
    (next) => {
      state = next;
      publications.push(next);
    },
  );
  return {
    controller,
    initial,
    publications,
    get state() {
      return state;
    },
    get loads() {
      return loads;
    },
  };
}

// Extract the actual callback, not a reimplementation of its organization guard.
// The shared harness supports declarations; handle useCallback arrows locally.
function overviewCallback(harness) {
  let callback;
  function visit(node) {
    if (
      ts.isFunctionDeclaration(node) &&
      node.name?.text === 'loadOverviewHistory'
    )
      callback = node;
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(ast) === 'loadOverviewHistory'
    ) {
      const initializer = node.initializer;
      callback =
        initializer && ts.isCallExpression(initializer)
          ? initializer.arguments[0]
          : initializer;
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(callback, 'Missing App loadOverviewHistory callback');
  const expression = ts.isFunctionDeclaration(callback)
    ? `(() => { ${callback.getText(ast)}; return loadOverviewHistory; })()`
    : `(${callback.getText(ast)})`;
  return harness.evaluate(
    `((operationGeneration) => ${expression})(organizationRequestGenerationRef.current)`,
  );
}

test('initial temperatures follow recorded residence and gaps without inventing unknown ends', () => {
  const location = (id, zone, start, end, unknown = false) => ({
    id,
    thermal_zone: { id: zone, name: `Synthetic ${zone}` },
    starts_at: `${start}T12:00:00Z`,
    ends_at: end ? `${end}T12:00:00Z` : null,
    end_date_unknown: unknown,
  });
  const box = {
    thermal_zone: { id: 1, name: 'Synthetic 1' },
    history_end_date: '2026-10-03',
    locations: [
      location(1, 1, '2026-07-01', null, true),
      location(2, 2, '2026-07-10', '2026-08-01'),
      location(3, 1, '2026-09-01', null),
    ],
    temperatures: [
      '2026-06-30',
      '2026-07-01',
      '2026-07-09',
      '2026-07-10',
      '2026-08-01',
      '2026-08-15',
      '2026-09-01',
      '2026-10-03',
      '2026-10-04',
    ].map((date) => ({ date, average_temperature_c: 0 })),
  };
  const before = plain(box);
  assert.deepEqual(
    plain(scopeOverviewTemperatures(box)),
    box.temperatures
      .filter((point) =>
        ['2026-07-01', '2026-09-01', '2026-10-03'].includes(point.date),
      )
      .map((point) => ({ ...point, zone_id: 1, zone_name: 'Synthetic 1' })),
  );
  assert.deepEqual(box, before, 'Do not mutate source periods or temperatures');
  assert.deepEqual(
    plain(scopeOverviewTemperatures({ ...box, thermal_zone: null })),
    [],
  );
  assert.deepEqual(
    plain(scopeOverviewTemperatures({ ...box, locations: [] })),
    [],
  );
  assert.deepEqual(
    plain(scopeOverviewTemperatures({ ...box, temperatures: [] })),
    [],
  );
  assert.deepEqual(
    plain(
      scopeOverviewTemperatures({
        ...box,
        locations: [location(4, 1, '2026-09-01', null, true)],
      }),
    ),
    [
      {
        ...box.temperatures.find((point) => point.date === '2026-09-01'),
        zone_id: 1,
        zone_name: 'Synthetic 1',
      },
    ],
    'An unknown terminal end must not imply continuing residence',
  );
});

test('initial temperatures do not extend an unknown occupancy end up to its successor', () => {
  const box = {
    thermal_zone: { id: 1, name: 'Synthetic A' },
    history_end_date: '2026-10-03',
    locations: [
      {
        id: 1,
        thermal_zone: { id: 1, name: 'Synthetic A' },
        starts_at: '2026-07-01T12:00:00Z',
        ends_at: null,
        end_date_unknown: true,
      },
      {
        id: 2,
        thermal_zone: { id: 2, name: 'Synthetic B' },
        starts_at: '2026-07-10T12:00:00Z',
        ends_at: '2026-08-01T12:00:00Z',
      },
      {
        id: 3,
        thermal_zone: { id: 1, name: 'Synthetic A' },
        starts_at: '2026-09-01T12:00:00Z',
        ends_at: null,
        end_date_unknown: false,
      },
    ],
    temperatures: ['2026-07-01', '2026-07-09', '2026-08-15', '2026-09-01'].map(
      (date) => ({ date, average_temperature_c: 0 }),
    ),
  };
  assert.deepEqual(
    [...scopeOverviewTemperatures(box)].map((point) => point.date),
    ['2026-07-01', '2026-09-01'],
  );
});

test('initial current-zone values retain inclusive departure days but reject other residence and gaps', () => {
  const box = {
    thermal_zone: { id: 1, name: 'Synthetic A' },
    history_end_date: '2026-06-30',
    locations: [
      {
        id: 1,
        thermal_zone: { id: 1 },
        starts_at: '2026-06-01T12:00:00Z',
        ends_at: '2026-06-15T10:00:00Z',
        end_date_unknown: false,
      },
      {
        id: 2,
        thermal_zone: { id: 2 },
        starts_at: '2026-06-15T10:00:00Z',
        ends_at: '2026-06-20T12:00:00Z',
        end_date_unknown: false,
      },
      {
        id: 3,
        thermal_zone: { id: 1 },
        starts_at: '2026-06-25T12:00:00Z',
        ends_at: null,
        end_date_unknown: false,
      },
    ],
    temperatures: [
      '2026-05-31',
      '2026-06-15',
      '2026-06-16',
      '2026-06-21',
      '2026-06-25',
      '2026-07-01',
    ].map((date) => ({ date, average_temperature_c: 0 })),
  };
  assert.deepEqual(
    plain(scopeOverviewTemperatures(box)),
    ['2026-06-15', '2026-06-25'].map((date) => ({
      date,
      average_temperature_c: 0,
      zone_id: 1,
      zone_name: 'Synthetic A',
    })),
  );
});

test('default range is three calendar months, including month-end clamping and year boundaries', () => {
  for (const [year, month, day, startDate, endDate] of [
    [2026, 10, 3, '2026-07-03', '2026-10-03'],
    [2024, 5, 31, '2024-02-29', '2024-05-31'],
    [2025, 5, 31, '2025-02-28', '2025-05-31'],
    [2024, 2, 29, '2023-11-29', '2024-02-29'],
    [2026, 1, 31, '2025-10-31', '2026-01-31'],
  ]) {
    assert.deepEqual(
      plain(overviewDefaultRange(new Date(year, month - 1, day, 23, 30))),
      { startDate, endDate },
    );
  }
});

test('normalization preserves all 140 exact dates, both counts, zero and null salinity without mutating input', () => {
  const input = [...measurements]
    .reverse()
    .map((point) => Object.freeze({ ...point }));
  Object.freeze(input);
  const before = plain(input);
  const result = plain(normalizeOverviewMeasurements(input));
  assert.equal(result.length, 140);
  assert.deepEqual(result, expectedMeasurements);
  assert.deepEqual(plain(input), before);
  assert.ok(
    result.some(
      (point) => point.polyp_count === 0 && point.ephyrae_count === 0,
    ),
  );
  assert.ok(
    result.some((point) => point.polyp_count > 0 && point.ephyrae_count === 0),
  );
  assert.ok(
    result.some((point) => point.polyp_count === 0 && point.ephyrae_count > 0),
  );
  assert.ok(result.some((point) => point.salinity_psu === null));
  assert.ok(result.some((point) => point.salinity_psu === '0.00'));
  assert.ok(result.some((point) => point.date === '2024-02-29'));
  assert.deepEqual(plain(normalizeOverviewMeasurements([])), []);
});

test('overview normalization and actual mini-chart retain source environments without canonical fallback', () => {
  const sourceLocations = [
    {
      id: 11,
      thermal_zone: { id: 2, name: 'JKA zone 2' },
      starts_at: '2024-02-19',
      ends_at: null,
      end_date_unknown: true,
    },
  ];
  const input = [
    {
      ...measurements[0],
      environment_source_box: 2141,
      environment_locations: [],
    },
    {
      ...measurements[1],
      environment_source_box: 2141,
      environment_locations: sourceLocations,
    },
    {
      ...measurements[2],
      environment_source_box: null,
      environment_locations: null,
    },
    { ...measurements[3], duplicate_of: measurements[0].id },
  ];
  const normalized = normalizeOverviewMeasurements(input);
  assert.equal(normalized.length, 3);
  assert.deepEqual(plain(normalized[0].environment_locations), []);
  assert.deepEqual(plain(normalized[1].environment_locations), sourceLocations);
  assert.equal(normalized[2].environment_locations, null);
  const view = miniChartHarness(componentBox(input, true));
  try {
    assert.deepEqual(
      plain(view.chart.measurements[0].environmentLocations),
      [],
    );
    assert.equal(
      view.chart.measurements[1].environmentLocations[0].name,
      'JKA zone 2',
    );
    assert.equal(
      view.chart.measurements[1].environmentLocations[0].endDateUnknown,
      true,
    );
    assert.equal(view.chart.measurements[2].environmentLocations, null);
    assert.equal(view.chart.labels.temperature, 'temperature');
  } finally {
    view.unmount();
  }
});

test('recent-only initial data makes no GET; older selection commits complete App detail and retains selected range', async () => {
  const app = appHarness();
  const load = overviewCallback(app);
  const history = historyHarness(() => load(detail.id));
  assert.equal(app.requests.length, 0);
  assert.ok(
    history.state.measurements.length > 0 &&
      history.state.measurements.length < 100,
  );
  assert.ok(
    history.state.measurements.every(
      (point) => point.date >= recentRange.startDate,
    ),
  );
  await history.controller.select(recentRange);
  assert.equal(app.requests.length, 0);
  const selection = history.controller.select(olderRange);
  assert.equal(app.requests.length, 1);
  assert.equal(app.requests[0].method, 'apiGet');
  assert.equal(app.requests[0].url, '/api/boxes/901/');
  app.requests[0].resolve(detail);
  await selection;
  assert.deepEqual(plain(history.state), {
    range: olderRange,
    measurements: expectedMeasurements,
    locations,
    movements: detailMovements,
    temperatures: detailTemperatures,
    complete: true,
    loading: false,
    failedRange: null,
  });
  assert.ok(
    history.state.measurements.some((point) => point.date > olderRange.endDate),
    'Commit all history, not just the visible range',
  );
  for (const range of [otherOlderRange, loadedRange, recentRange, olderRange]) {
    await history.controller.select(range);
    assert.deepEqual(plain(history.state.range), range);
    assert.deepEqual(plain(history.state.measurements), expectedMeasurements);
    assert.deepEqual(plain(history.state.temperatures), detailTemperatures);
  }
  assert.equal(app.requests.length, 1);
  assert.equal(history.loads, 1);
});

test('deferred loading keeps the last valid selected range, measurements and locations', async () => {
  const request = deferred();
  const history = historyHarness(() => request.promise);
  await history.controller.select(loadedRange);
  const valid = history.state;
  const selection = history.controller.select(olderRange);
  assert.deepEqual(plain(history.state.range), loadedRange);
  assert.equal(history.state.measurements, valid.measurements);
  assert.equal(history.state.locations, valid.locations);
  assert.equal(history.state.temperatures, valid.temperatures);
  assert.equal(history.state.complete, false);
  assert.equal(history.state.loading, true);
  assert.equal(history.state.failedRange, null);
  request.resolve(detail);
  await selection;
  assert.deepEqual(plain(history.state.range), olderRange);
  assert.equal(history.state.loading, false);
});

test('failure preserves valid data and range, exposes failedRange, and retry commits full history', async () => {
  const requests = [deferred(), deferred()];
  let index = 0;
  const history = historyHarness(() => requests[index++].promise);
  await history.controller.select(loadedRange);
  const valid = history.state;
  const selection = history.controller.select(olderRange);
  requests[0].reject(new Error('Synthetic GET failure'));
  await selection;
  assert.deepEqual(plain(history.state.range), loadedRange);
  assert.equal(history.state.measurements, valid.measurements);
  assert.equal(history.state.locations, valid.locations);
  assert.equal(history.state.temperatures, valid.temperatures);
  assert.equal(history.state.complete, false);
  assert.equal(history.state.loading, false);
  assert.deepEqual(plain(history.state.failedRange), olderRange);
  const retry = history.controller.select(history.state.failedRange);
  assert.equal(history.loads, 2);
  assert.equal(history.state.failedRange, null);
  assert.equal(history.state.loading, true);
  assert.deepEqual(plain(history.state.range), loadedRange);
  requests[1].resolve(detail);
  await retry;
  assert.deepEqual(plain(history.state.measurements), expectedMeasurements);
  assert.deepEqual(plain(history.state.range), olderRange);
  assert.equal(history.state.complete, true);
  assert.equal(history.state.failedRange, null);
});

for (const outcome of ['success', 'failure']) {
  test(`dispose suppresses late ${outcome} publications`, async () => {
    const request = deferred();
    const history = historyHarness(() => request.promise);
    const selection = history.controller.select(olderRange);
    history.controller.dispose();
    const publications = history.publications.length;
    const state = history.state;
    if (outcome === 'success') request.resolve(detail);
    else request.reject(new Error('Synthetic late failure'));
    await selection;
    assert.equal(history.publications.length, publications);
    assert.equal(history.state, state);
  });
}

test('competing older ranges share one pending GET and only the latest selection commits', async () => {
  const request = deferred();
  const history = historyHarness(() => request.promise);
  const first = history.controller.select(olderRange);
  const second = history.controller.select(otherOlderRange);
  assert.equal(history.loads, 1);
  assert.deepEqual(plain(history.state.range), recentRange);
  request.resolve(detail);
  await Promise.all([first, second]);
  const commits = history.publications.filter((state) => state.complete);
  assert.equal(commits.length, 1);
  assert.deepEqual(plain(commits[0].range), otherOlderRange);
  assert.deepEqual(plain(commits[0].measurements), expectedMeasurements);
});

for (const outcome of ['success', 'failure']) {
  test(`choosing an already-loaded range cancels an older selection despite late ${outcome}`, async () => {
    const request = deferred();
    const history = historyHarness(() => request.promise);
    const older = history.controller.select(olderRange);
    await history.controller.select(loadedRange);
    const valid = history.state;
    const publications = history.publications.length;
    assert.deepEqual(plain(valid.range), loadedRange);
    assert.equal(valid.loading, false);
    assert.equal(valid.failedRange, null);
    if (outcome === 'success') request.resolve(detail);
    else request.reject(new Error('Synthetic cancelled failure'));
    await older;
    assert.equal(history.state, valid);
    assert.equal(history.publications.length, publications);
    assert.equal(history.loads, 1);
  });
}

test('normalization preserves date-only values and leap day in multiple real process time zones', () => {
  const childCode = `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import vm from 'node:vm';
    import ts from 'typescript';
    const compilerOptions = ${JSON.stringify(compilerOptions)};
    ${loadModule.toString()}
    const chartWindow = loadModule('../src/utils/chartWindow.ts');
    const utility = loadModule('../src/utils/overviewHistory.ts', {
      './chartWindow': chartWindow, './chartLocations': loadModule('../src/utils/chartLocations.ts'),
    });
    const input = ${JSON.stringify([...measurements].reverse())};
    const result = utility.normalizeOverviewMeasurements(input);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), ${JSON.stringify(expectedMeasurements)});
    const range = utility.overviewDefaultRange(new Date(2024, 4, 31, 0, 15));
    assert.deepEqual(JSON.parse(JSON.stringify(range)), { startDate: '2024-02-29', endDate: '2024-05-31' });
    console.log(new Date(2024, 1, 29, 12).getTimezoneOffset());
  `.replaceAll(
    'new URL(relativePath, import.meta.url)',
    `new URL(relativePath, ${JSON.stringify(import.meta.url)})`,
  );
  const offsets = new Set();
  for (const TZ of [
    'UTC',
    'Europe/Paris',
    'America/Los_Angeles',
    'Pacific/Kiritimati',
  ]) {
    const result = spawnSync(process.execPath, ['--input-type=module'], {
      input: childCode,
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, TZ },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(result.status, 0, `${TZ}: ${result.error ?? result.stderr}`);
    offsets.add(result.stdout.trim());
  }
  assert.ok(
    offsets.size >= 3,
    'Child processes must actually use different time zones',
  );
});

for (const outcome of ['success', 'failure']) {
  test(`actual App callback rejects an organization-stale ${outcome} without publishing foreign history`, async () => {
    const app = appHarness();
    const load = overviewCallback(app);
    const history = historyHarness(() => load(detail.id));
    const selection = history.controller.select(olderRange);
    assert.equal(app.requests.length, 1);
    app.switchOrganization();
    if (outcome === 'success') app.requests[0].resolve(detail);
    else
      app.requests[0].reject(new Error('Synthetic old organization failure'));
    await selection;
    assert.equal(history.state.measurements, history.initial.measurements);
    assert.equal(history.state.locations, history.initial.locations);
    assert.equal(history.state.movements, history.initial.movements);
    assert.deepEqual(plain(history.state.range), recentRange);
    assert.equal(history.state.complete, false);
    assert.ok(!history.publications.some((state) => state.complete));
    await assert.rejects(
      load(detail.id),
      (error) => error instanceof app.context.ApiResourceCancelledError,
    );
    assert.equal(
      app.requests.length,
      1,
      'A stale callback must not issue a new GET',
    );
    const freshLoad = overviewCallback(app);
    const fresh = freshLoad(detail.id);
    assert.equal(app.requests.length, 2);
    app.requests[1].resolve(detail);
    assert.equal(await fresh, detail);
  });
}

test('actual App callback exposes cancellation rather than returning a stale detail', async () => {
  const app = appHarness();
  const load = overviewCallback(app);
  const result = load(detail.id);
  const rejected = assert.rejects(
    result,
    (error) => error instanceof app.context.ApiResourceCancelledError,
  );
  app.switchOrganization();
  app.requests[0].resolve(detail);
  await rejected;
});

test('supplemental component wiring uses the controller, cleanup, retry and organization/window remount', () => {
  const view = readFileSync(
    new URL('../src/components/OverviewView.tsx', import.meta.url),
    'utf8',
  );
  assert.match(
    appSource,
    /<OverviewView\s+key=\{`\$\{activeOrganizationId\}:\$\{data\.overview\?\.history_start_date\}:\$\{data\.overview\?\.history_end_date\}`\}\s+loadHistory=\{loadOverviewHistory\}/,
  );
  assert.match(
    view,
    /createOverviewHistory\(\s*initialState,\s*box\.history_start_date/,
  );
  assert.match(view, /\(\) => loadHistory\(box\.id\)/);
  assert.match(view, /current\.dispose\(\)/);
  assert.match(view, /controller\.current\?\.select\(history\.failedRange\)/);
  assert.match(view, /const \{ startDate, endDate \} = history\.range/);
});

const { createTemperatureLoadQueue } = loadModule(
  '../src/utils/temperatureLoadQueue.ts',
);
const flushQueue = () => new Promise((resolve) => setImmediate(resolve));

// Mock leaf components only; execute the production component's full JSX and hooks.
function TemperatureHistoryStatus() {}
function HistoricalTemperatureStatus() {}
function ChartWindowControls() {}
function BiologicalTrendChart() {}

function miniChartHarness(box, loadHistory, t = (key) => key, options = {}) {
  const slots = [];
  const requests = [];
  const temperatureRequests = [];
  const historicalRequests = [];
  const setpointRequests = [];
  const selections = [];
  const observers = [];
  const element = { synthetic: 'mini-chart-root' };
  let visible = options.visible ?? true;
  let mounted = true;
  class FakeIntersectionObserver {
    constructor(callback, settings) {
      this.callback = callback;
      this.settings = settings;
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) {
      assert.equal(
        target,
        element,
        'The real root ref must be mounted before effects',
      );
      if (visible) this.callback([{ target, isIntersecting: true }]);
    }
    disconnect() {
      this.disconnected = true;
    }
  }
  let cursor = 0;
  let dirty = false;
  let effects = new Map();
  let tree;
  const sameDeps = (left, right) =>
    left &&
    right &&
    left.length === right.length &&
    left.every((value, index) => Object.is(value, right[index]));
  const hooks = {
    useState(initial) {
      const index = cursor++;
      slots[index] ??= {
        value: typeof initial === 'function' ? initial() : initial,
      };
      return [
        slots[index].value,
        (next) => {
          const value =
            typeof next === 'function' ? next(slots[index].value) : next;
          if (!Object.is(value, slots[index].value)) {
            slots[index].value = value;
            dirty = true;
          }
        },
      ];
    },
    useMemo(factory, deps) {
      const index = cursor++;
      if (!sameDeps(slots[index]?.deps, deps))
        slots[index] = { deps, value: factory() };
      return slots[index].value;
    },
    useRef(initial) {
      const index = cursor++;
      slots[index] ??= { value: { current: initial } };
      return slots[index].value;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      if (!sameDeps(slots[index]?.deps, deps))
        effects.set(index, { effect, deps });
    },
  };
  const temperatureClient = resourceClient({
    fetch: (url, fetchOptions) => {
      const request = {
        ...deferred(),
        url,
        options: fetchOptions,
        settled: false,
      };
      const isSetpoint = url.includes('/temperature-setpoints/');
      const requests = isSetpoint
        ? setpointRequests
        : url.includes('/historical-temperatures/')
          ? historicalRequests
          : temperatureRequests;
      requests.push(request);
      const abort = () =>
        request.reject(
          new DOMException('Synthetic request aborted', 'AbortError'),
        );
      if (!(isSetpoint && options.ignoreSetpointAbort)) {
        fetchOptions.signal.addEventListener('abort', abort, { once: true });
      }
      return request.promise.finally(() => {
        request.settled = true;
        fetchOptions.signal.removeEventListener('abort', abort);
      });
    },
  });
  const temperatureUtility = loadModule('../src/utils/temperatureHistory.ts', {
    '../api/client': temperatureClient,
  });
  const { useTemperatureHistory } = loadModule(
    '../src/hooks/useTemperatureHistory.ts',
    {
      react: hooks,
      '../api/client': temperatureClient,
      '../utils/temperatureHistory': temperatureUtility,
    },
  );
  const historicalUtility = loadModule(
    '../src/utils/historicalTemperature.ts',
    {
      '../api/client': temperatureClient,
      './temperatureHistory': temperatureUtility,
    },
  );
  const { useHistoricalTemperatures } = loadModule(
    '../src/hooks/useHistoricalTemperatures.ts',
    {
      react: hooks,
      '../api/client': temperatureClient,
      '../utils/historicalTemperature': historicalUtility,
    },
  );
  const setpointUtility = loadModule('../src/utils/setpointTemperature.ts', {
    '../api/client': temperatureClient,
  });
  const { useTemperatureSetpoints } = loadModule(
    '../src/hooks/useTemperatureSetpoints.ts',
    {
      react: hooks,
      '../api/client': temperatureClient,
      '../utils/setpointTemperature': setpointUtility,
    },
  );
  const { useTemperatureChartActivation } = loadModule(
    '../src/hooks/useTemperatureChartActivation.ts',
    {
      react: hooks,
      '../api/client': temperatureClient,
    },
    { IntersectionObserver: FakeIntersectionObserver },
  );
  // Render the parent once to get its real card and shared loaders. Only the
  // card uses the stateful hook runner below.
  const overviewHooks = {
    useState: (initial) => [initial, () => {}],
    useMemo: (factory) => factory(),
    useRef: (initial) => ({ current: initial }),
    useEffect() {},
  };
  const overview = loadOverview({
    react: Object.fromEntries(
      Object.entries(hooks).map(([name, hook]) => [
        name,
        (...args) => (renderingCard ? hook : overviewHooks[name])(...args),
      ]),
    ),
    '../utils/overviewHistory': {
      overviewDefaultRange,
      scopeOverviewTemperatures,
      createOverviewHistory(...args) {
        const controller = createOverviewHistory(...args);
        return {
          ...controller,
          select(range) {
            selections.push(plain(range));
            return controller.select(range);
          },
        };
      },
    },
    '../hooks/useTemperatureHistory': { useTemperatureHistory },
    '../hooks/useHistoricalTemperatures': { useHistoricalTemperatures },
    '../hooks/useTemperatureSetpoints': { useTemperatureSetpoints },
    '../hooks/useTemperatureChartActivation': { useTemperatureChartActivation },
    '../utils/temperatureHistory': temperatureUtility,
    '../utils/historicalTemperature': historicalUtility,
    '../utils/setpointTemperature': setpointUtility,
    '../utils/temperatureLoadQueue': {
      createTemperatureLoadQueue: options.queue
        ? () => options.queue
        : createTemperatureLoadQueue,
    },
  });
  let renderingCard = false;
  const [card] = jsxNodes(
    overview({
      overview: {
        planning: { counters: { done: 0, to_record: 0, anomalies: 0 } },
        results: [
          {
            planned_weekday: null,
            weekly_status: 'no_day',
            recorded_current_week: false,
            missed_weeks: [],
            ...box,
          },
        ],
      },
      isLoading: false,
      language: 'en',
      t,
      loadHistory:
        loadHistory ??
        ((boxId) => {
          const request = { ...deferred(), boxId };
          requests.push(request);
          return request.promise;
        }),
      onSelectBox() {},
      onOpenZone() {},
    }),
    (node) => node.type?.name === 'OverviewMiniChart',
  );
  assert.ok(card, 'Missing actual OverviewMiniChart component');
  const props = { ...card.props };
  renderingCard = true;
  function render() {
    if (!mounted) return;
    let iterations = 0;
    do {
      assert.ok(++iterations < 20, 'Component renders and effects must settle');
      dirty = false;
      cursor = 0;
      effects = new Map();
      tree = card.type(props);
      assert.ok(tree.props.ref, 'Mini-chart root exposes the activation ref');
      tree.props.ref.current = element;
      for (const [index, { effect, deps }] of effects) {
        slots[index]?.cleanup?.();
        slots[index] = { deps };
        slots[index].cleanup = effect();
      }
    } while (dirty);
  }
  function find(predicate) {
    function visit(node) {
      if (Array.isArray(node)) return node.flatMap(visit);
      if (!node || typeof node !== 'object' || !node.props) return [];
      return [
        ...(predicate(node) ? [node] : []),
        ...visit(node.props.children),
        ...visit(node.props.temperatureStatus),
      ];
    }
    return visit(tree);
  }
  function single(type) {
    const nodes = find((node) => node.type === type);
    assert.equal(nodes.length, 1, `Expected one ${type.name}`);
    return nodes[0].props;
  }
  render();
  return {
    requests,
    temperatureRequests,
    historicalRequests,
    setpointRequests,
    selections,
    observers,
    find,
    render,
    async flush() {
      await flushQueue();
      render();
    },
    intersect(nextVisible = true) {
      visible = nextVisible;
      for (const observer of observers.filter((item) => !item.disconnected)) {
        observer.callback([{ target: element, isIntersecting: visible }]);
      }
      render();
    },
    changeOrganization(id) {
      temperatureClient.setActiveOrganizationContext(id);
      render();
    },
    async settleTemperature(request, results, page = {}) {
      assert.ok(request, 'Expected a started temperature request');
      request.resolve({
        ok: true,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        json: async () => ({
          results,
          count: results.length,
          next: null,
          previous: null,
          ...page,
        }),
      });
      await new Promise((resolve) => setImmediate(resolve));
      render();
    },
    async rejectTemperature(request) {
      request.reject(new Error('Synthetic temperature failure'));
      await new Promise((resolve) => setImmediate(resolve));
      render();
    },
    updateBox(nextBox) {
      props.box = nextBox;
      render();
    },
    get temperatureStatus() {
      return single(TemperatureHistoryStatus);
    },
    get historicalStatus() {
      return single(HistoricalTemperatureStatus);
    },
    get controls() {
      return single(ChartWindowControls);
    },
    get chart() {
      return single(BiologicalTrendChart);
    },
    select(range) {
      single(ChartWindowControls).onChange(range.startDate, range.endDate);
      render();
    },
    async rejectHistory(request) {
      request.reject(new Error('Synthetic biological history failure'));
      await new Promise((resolve) => setImmediate(resolve));
      render();
    },
    async settle(request, fullDetail) {
      request.resolve(fullDetail);
      await new Promise((resolve) => setImmediate(resolve));
      render();
    },
    unmount() {
      if (!mounted) return;
      mounted = false;
      for (const slot of slots) slot?.cleanup?.();
      tree.props.ref.current = null;
    },
  };
}

const serverRange = { startDate: '2026-03-03', endDate: '2026-06-03' };
const fullComponentRange = { startDate: '2024-02-19', endDate: '2026-06-03' };
const componentLocations = [
  { ...locations[0], starts_at: '2024-02-18T12:00:00Z' },
];
const componentMeasurements = measurements.slice(0, 120).map((point, index) => {
  const date = new Date(Date.UTC(2024, 1, 19 + index * 7))
    .toISOString()
    .slice(0, 10);
  return { ...point, measured_on: date, created_at: `${date}T12:00:00Z` };
});
function componentBox(points, complete = false) {
  return {
    id: 902,
    history_complete: complete,
    history_start_date: serverRange.startDate,
    history_end_date: serverRange.endDate,
    earliest_biological_measurement_on: '2024-02-19',
    locations: componentLocations,
    measurements: plain(normalizeOverviewMeasurements(points)),
  };
}
const chartPoints = (points) =>
  points.map((point) => ({
    id: point.measured_on,
    date: point.measured_on,
    polypCount: point.polyp_count,
    ephyraeCount: point.ephyrae_count,
    salinity: point.salinity_psu,
    environmentLocations: null,
  }));
function assertComponentRange(view, range) {
  for (const props of [view.controls, view.chart]) {
    assert.equal(props.startDate, range.startDate);
    assert.equal(props.endDate, range.endDate);
  }
  assert.equal(view.controls.extentStart, '2024-02-19');
  assert.equal(view.controls.extentEnd, '2026-06-03');
}

test('actual mini-chart JSX defaults to the full history, loads it at once and keeps shorter periods explorable', async () => {
  const recent = componentMeasurements.filter(
    (point) => point.measured_on >= serverRange.startDate,
  );
  const view = miniChartHarness(componentBox(recent));
  try {
    assertComponentRange(view, fullComponentRange);
    assert.notEqual(
      view.chart.startDate,
      '2024-02-18',
      'An old location must not anchor the default graph',
    );
    assert.notEqual(
      view.controls.extentStart,
      '2024-02-18',
      'Slider starts at biology, not location',
    );
    assert.deepEqual(
      plain(view.chart.measurements),
      chartPoints(recent),
      'Loaded readings stay until the rest arrives',
    );
    assert.equal(view.chart.locations[0].startsAt, '2024-02-18T12:00:00Z');
    assert.equal(
      view.requests.length,
      1,
      'A partial payload loads the full history on mount',
    );
    assert.equal(view.requests[0].boxId, 902);
    assert.equal(view.find((node) => node.props.role === 'status').length, 1);
    await view.settle(view.requests[0], {
      id: 902,
      biological_measurements: [...componentMeasurements].reverse(),
      locations: componentLocations,
    });
    assertComponentRange(view, fullComponentRange);
    assert.deepEqual(
      plain(view.chart.measurements),
      chartPoints(componentMeasurements),
    );
    assert.equal(view.chart.measurements.length, 120);
    assert.ok(
      view.chart.measurements.some(
        (point) => point.polypCount === 0 && point.ephyraeCount === 0,
      ),
    );
    assert.ok(view.chart.measurements.some((point) => point.salinity === null));
    assert.ok(
      view.chart.measurements.some((point) => point.salinity === '0.00'),
    );
    assert.equal(view.find((node) => node.props.role === 'status').length, 0);
    view.select(serverRange);
    assert.equal(view.chart.startDate, serverRange.startDate);
    assert.equal(
      view.controls.extentStart,
      '2024-02-19',
      'Shorter period keeps the complete extent',
    );
    assert.equal(
      view.chart.measurements.length,
      120,
      'Readings stay loaded for navigation',
    );
    view.select(fullComponentRange);
    assertComponentRange(view, fullComponentRange);
    assert.equal(view.requests.length, 1);
  } finally {
    view.unmount();
  }
});

test('mini-chart combines shared current-zone temperatures with bounded history loads', async () => {
  const initialTemperatures = [
    { date: '2024-01-01', average_temperature_c: 99 },
    { date: '2026-06-01', average_temperature_c: 0 },
  ];
  const box = {
    ...componentBox(componentMeasurements),
    thermal_zone: { id: 1, name: 'Synthetic zone' },
    temperatures: initialTemperatures,
  };
  const view = miniChartHarness(box, undefined, (key) => `translated:${key}`);
  const loadedTemperatures = [
    {
      date: '2026-03-03',
      average_temperature_c: 0,
      zone_id: 2,
      zone_name: 'Previous synthetic zone',
    },
    {
      date: '2026-06-01',
      average_temperature_c: 17,
      zone_id: 1,
      zone_name: 'Synthetic zone',
    },
  ];
  try {
    assert.deepEqual(plain(view.chart.temperatures), [
      {
        date: '2026-06-01',
        average_temperature_c: 0,
        zone_id: 1,
        zone_name: 'Synthetic zone',
      },
    ]);
    assert.equal(view.temperatureRequests.length, 1);
    assert.equal(view.chart.labels.temperature, 'translated:temperature');
    await view.settle(view.requests[0], {
      id: box.id,
      biological_measurements: componentMeasurements,
      locations: componentLocations,
      temperature_history: loadedTemperatures,
    });
    assert.deepEqual(
      plain(view.chart.temperatures),
      loadedTemperatures,
      'Full detail history becomes available without dropping the zero reading',
    );
    for (const range of [serverRange, olderRange]) {
      view.select(range);
      await view.flush();
      assert.deepEqual(plain(view.chart.temperatures), loadedTemperatures);
      const request = view.temperatureRequests.at(-1);
      const query = new URL(request.url, 'https://test').searchParams;
      assert.equal(query.get('start'), range.startDate);
      assert.equal(query.get('end'), range.endDate);
      const inRange = loadedTemperatures.filter(
        (point) => point.date >= range.startDate && point.date <= range.endDate,
      );
      await view.settleTemperature(request, inRange);
      assert.deepEqual(
        plain(view.chart.temperatures),
        loadedTemperatures,
        'The chart keeps loaded history; its selected window controls visibility',
      );
      assert.equal(view.temperatureStatus.loading, false);
      assert.equal(view.temperatureStatus.failed, false);
      assert.deepEqual(plain(view.temperatureStatus.points), inRange);
    }
    assert.equal(view.requests.length, 1);
    view.updateBox({
      ...box,
      id: 903,
      history_complete: true,
      temperatures: [],
    });
    assert.deepEqual(
      plain(view.chart.temperatures),
      [],
      'A new box must not retain the previous detail temperatures',
    );
  } finally {
    view.unmount();
  }
});

const weeklyOverviewTemperature = {
  id: 701,
  iso_year: 2026,
  iso_week: 20,
  interval_start: '2026-05-11',
  interval_end: '2026-05-17',
  temperature_c: '0.00',
};
const setpointOverviewTemperature = {
  ...weeklyOverviewTemperature,
  id: 'synthetic-setpoint-20',
  source_kind: 'zone_setpoint',
  zone_id: 1,
  zone_name: 'Synthetic zone',
};
const dailyOverviewTemperature = {
  date: '2026-05-14',
  average_temperature_c: 17,
  zone_id: 1,
  zone_name: 'Synthetic zone',
};
function assertTemperatureRequest(request, boxId, range, historical = false) {
  const url = new URL(request.url, 'https://test');
  assert.equal(
    url.pathname,
    `/api/boxes/${boxId}/${historical ? 'historical-temperatures' : 'temperatures'}/`,
  );
  assert.equal(url.searchParams.get('start'), range.startDate);
  assert.equal(url.searchParams.get('end'), range.endDate);
}

function assertSetpointRequest(request, boxId, organization = '1') {
  assert.ok(request, 'Expected a started setpoint request');
  assert.equal(request.url, `/api/boxes/${boxId}/temperature-setpoints/`);
  assert.equal(request.options.cache, 'no-store');
  assert.equal(request.options.headers.get('X-Organization-Id'), organization);
}

test('offscreen overview preserves biology without requesting any temperature source', async () => {
  const recent = componentMeasurements.filter(
    (point) => point.measured_on >= serverRange.startDate,
  );
  const box = componentBox(recent);
  const view = miniChartHarness(box, undefined, (key) => key, {
    visible: false,
  });
  try {
    assert.equal(view.temperatureRequests.length, 0);
    assert.equal(view.historicalRequests.length, 0);
    assert.equal(view.setpointRequests.length, 0);
    assert.deepEqual(plain(view.chart.measurements), chartPoints(recent));
    assert.equal(
      view.requests.length,
      1,
      'Biological history is not visibility-gated',
    );
    await view.settle(view.requests[0], {
      id: box.id,
      biological_measurements: componentMeasurements,
      locations: componentLocations,
    });
    assert.deepEqual(
      plain(view.chart.measurements),
      chartPoints(componentMeasurements),
    );
    view.intersect(false);
    await view.flush();
    assert.equal(view.temperatureRequests.length, 0);
    assert.equal(view.historicalRequests.length, 0);
    assert.equal(view.setpointRequests.length, 0);
    view.intersect();
    await view.flush();
    assert.equal(view.temperatureRequests.length, 1);
    assert.equal(view.historicalRequests.length, 1);
    assert.equal(
      view.setpointRequests.length,
      0,
      'Setpoints wait for a shared slot',
    );
    const daily = view.temperatureRequests[0];
    const weekly = view.historicalRequests[0];
    view.intersect(false);
    assert.equal(
      daily.options.signal.aborted,
      false,
      'Leaving the viewport does not cancel activated coverage',
    );
    assert.equal(weekly.options.signal.aborted, false);
    // Select a single covered window before completing it to keep this assertion independent of chunk count.
    view.select(serverRange);
    await view.flush();
    await view.settleTemperature(view.temperatureRequests.at(-1), [
      dailyOverviewTemperature,
    ]);
    await view.settleTemperature(view.historicalRequests.at(-1), [
      weeklyOverviewTemperature,
    ]);
    assert.equal(view.setpointRequests.length, 1);
    assertSetpointRequest(view.setpointRequests[0], box.id);
    assert.equal(view.setpointRequests[0].options.signal.aborted, false);
    await view.settleTemperature(view.setpointRequests[0], [
      setpointOverviewTemperature,
    ]);
    const counts = [
      view.temperatureRequests.length,
      view.historicalRequests.length,
      view.setpointRequests.length,
    ];
    view.intersect();
    view.intersect(false);
    view.intersect();
    await view.flush();
    assert.deepEqual(
      [
        view.temperatureRequests.length,
        view.historicalRequests.length,
        view.setpointRequests.length,
      ],
      counts,
    );
    assert.equal(view.chart.temperatures.length, 3);
  } finally {
    view.unmount();
  }
});

test('queued Box, institution and unmount changes remove obsolete jobs before loaders run', async () => {
  for (const change of ['box', 'organization', 'unmount']) {
    const queue = createTemperatureLoadQueue(2);
    const release = deferred();
    const blockerSignal = new AbortController().signal;
    const blockers = [
      queue.run(blockerSignal, () => release.promise),
      queue.run(blockerSignal, () => release.promise),
    ];
    const box = {
      ...componentBox([], true),
      earliest_biological_measurement_on: null,
    };
    const view = miniChartHarness(box, undefined, (key) => key, {
      queue,
      visible: false,
    });
    try {
      view.intersect();
      assert.equal(view.temperatureRequests.length, 0);
      assert.equal(view.historicalRequests.length, 0);
      view.intersect(false);
      if (change === 'box') view.updateBox({ ...box, id: 903 });
      else if (change === 'organization') view.changeOrganization(2);
      else view.unmount();
      release.resolve();
      await Promise.all(blockers);
      await view.flush();
      assert.equal(
        view.temperatureRequests.length,
        0,
        'Old queued daily loader never starts',
      );
      assert.equal(
        view.historicalRequests.length,
        0,
        'Old queued historical loader never starts',
      );
      assert.equal(
        view.setpointRequests.length,
        0,
        'Old queued setpoint loader never starts',
      );
      if (change !== 'unmount') {
        view.intersect();
        await view.flush();
        assert.equal(view.temperatureRequests.length, 1);
        assert.equal(view.historicalRequests.length, 1);
        const id = change === 'box' ? 903 : box.id;
        assertTemperatureRequest(view.temperatureRequests[0], id, serverRange);
        assertTemperatureRequest(
          view.historicalRequests[0],
          id,
          serverRange,
          true,
        );
        await view.settleTemperature(view.temperatureRequests[0], [
          dailyOverviewTemperature,
        ]);
        await view.settleTemperature(view.historicalRequests[0], [
          weeklyOverviewTemperature,
        ]);
        assert.equal(view.setpointRequests.length, 1);
        assertSetpointRequest(
          view.setpointRequests[0],
          id,
          change === 'organization' ? '2' : '1',
        );
        await view.settleTemperature(view.setpointRequests[0], [
          setpointOverviewTemperature,
        ]);
        assert.equal(view.chart.temperatures.length, 3);
      }
    } finally {
      release.resolve();
      view.unmount();
      await flushQueue();
    }
  }
});

test('active Box and institution replacements abort daily and historical loads and wait for fresh visibility', async () => {
  for (const change of ['box', 'organization']) {
    const box = {
      ...componentBox([], true),
      earliest_biological_measurement_on: null,
    };
    const view = miniChartHarness(box, undefined, (key) => key, {
      visible: false,
    });
    try {
      view.intersect();
      const daily = view.temperatureRequests[0];
      const weekly = view.historicalRequests[0];
      view.intersect(false);
      if (change === 'box') view.updateBox({ ...box, id: 903 });
      else view.changeOrganization(2);
      assert.equal(daily.options.signal.aborted, true);
      assert.equal(weekly.options.signal.aborted, true);
      await view.settleTemperature(daily, [dailyOverviewTemperature]);
      await view.settleTemperature(weekly, [weeklyOverviewTemperature]);
      assert.deepEqual(
        plain(view.chart.temperatures),
        [],
        'Neither obsolete daily nor historical data can publish',
      );
      assert.equal(
        view.temperatureRequests.length,
        1,
        'Replacement remains offscreen',
      );
      assert.equal(view.historicalRequests.length, 1);
      view.intersect();
      await view.flush();
      assert.equal(view.temperatureRequests.length, 2);
      assert.equal(view.historicalRequests.length, 2);
      view.unmount();
      assert.equal(view.temperatureRequests[1].options.signal.aborted, true);
      assert.equal(view.historicalRequests[1].options.signal.aborted, true);
    } finally {
      view.unmount();
      await flushQueue();
    }
  }
});

for (const change of ['publication', 'box', 'organization', 'unmount']) {
  test(`active Overview setpoints are cancelled on ${change}, even with a late response`, async () => {
    const box = {
      ...componentBox([], true),
      earliest_biological_measurement_on: null,
    };
    const view = miniChartHarness(box, undefined, (key) => key, {
      ignoreSetpointAbort: true,
    });
    try {
      await view.settleTemperature(view.temperatureRequests[0], []);
      await view.settleTemperature(view.historicalRequests[0], []);
      const previous = view.setpointRequests[0];
      assertSetpointRequest(previous, box.id);
      view.intersect(false);
      if (change === 'publication') view.updateBox({ ...box });
      if (change === 'box') view.updateBox({ ...box, id: 903 });
      if (change === 'organization') view.changeOrganization(2);
      if (change === 'unmount') view.unmount();
      assert.equal(previous.options.signal.aborted, true);
      assert.equal(
        previous.settled,
        false,
        'The transport can still respond after abort',
      );
      await view.settleTemperature(previous, [setpointOverviewTemperature]);
      if (change === 'unmount') {
        assert.equal(view.setpointRequests.length, 1);
        return;
      }
      assert.deepEqual(
        plain(view.chart.temperatures),
        [],
        'Stale setpoints cannot publish',
      );
      if (change !== 'publication') {
        assert.equal(
          view.setpointRequests.length,
          1,
          'Replacement must intersect again',
        );
        view.intersect();
      }
      await view.settleTemperature(view.temperatureRequests.at(-1), []);
      await view.settleTemperature(view.historicalRequests.at(-1), []);
      assert.equal(view.setpointRequests.length, 2);
      const fresh = view.setpointRequests[1];
      assertSetpointRequest(
        fresh,
        change === 'box' ? 903 : box.id,
        change === 'organization' ? '2' : '1',
      );
      await view.settleTemperature(fresh, [
        { ...setpointOverviewTemperature, temperature_c: '17.00' },
      ]);
      assert.deepEqual(
        Array.from(
          view.chart.temperatures,
          (point) => point.average_temperature_c,
        ),
        [17],
      );
    } finally {
      view.unmount();
      await flushQueue();
    }
  });
}

test('shared overview queue limits multiple cards to two loads and fetches all multi-year chunks and pages', async () => {
  const queue = createTemperatureLoadQueue(2);
  const views = [902, 903, 904].map((id) =>
    miniChartHarness(
      {
        ...componentBox([], true),
        id,
      },
      undefined,
      (key) => key,
      { queue },
    ),
  );
  const seen = new Set();
  const completed = new Map();
  let peak = 0;
  try {
    for (let iteration = 0; iteration < 100; iteration += 1) {
      await Promise.all(views.map((view) => view.flush()));
      const all = views.flatMap((view) =>
        [
          ...view.temperatureRequests,
          ...view.historicalRequests,
          ...view.setpointRequests,
        ].map((request) => ({ view, request })),
      );
      const pending = all.filter(({ request }) => !request.settled);
      peak = Math.max(peak, pending.length);
      assert.ok(
        pending.length <= 2,
        'All three sources share the same two slots across cards',
      );
      const next = pending.find(({ request }) => !seen.has(request));
      if (!next) {
        assert.ok(
          views.every(
            (view) =>
              !view.temperatureStatus.loading && !view.historicalStatus.loading,
          ),
          'The queue must drain every visible card rather than silently lose pending work',
        );
        break;
      }
      const { view, request } = next;
      seen.add(request);
      if (view.setpointRequests.includes(request)) {
        assertSetpointRequest(request, view.chart.selectionScope);
        await view.settleTemperature(request, [setpointOverviewTemperature]);
        continue;
      }
      const url = new URL(request.url, 'https://test');
      const historical = url.pathname.includes('historical-temperatures');
      const offset = Number(url.searchParams.get('offset'));
      const chunk = `${url.pathname}:${url.searchParams.get('start')}:${url.searchParams.get('end')}`;
      const pages = completed.get(chunk) ?? [];
      pages.push(offset);
      completed.set(chunk, pages);
      const start = url.searchParams.get('start');
      let results;
      if (historical) {
        const monday = new Date(`${start}T00:00:00Z`);
        // Use two distinct full weeks inside each chunk, one on each synthetic page.
        monday.setUTCDate(
          monday.getUTCDate() +
            ((8 - monday.getUTCDay()) % 7) +
            (offset === 0 ? 0 : 7),
        );
        const sunday = new Date(monday);
        sunday.setUTCDate(sunday.getUTCDate() + 6);
        const thursday = new Date(monday);
        thursday.setUTCDate(thursday.getUTCDate() + 3);
        const isoYear = thursday.getUTCFullYear();
        const isoWeek = Math.ceil(
          ((thursday.getTime() - Date.UTC(isoYear, 0, 1)) / 86_400_000 + 1) / 7,
        );
        results = [
          {
            id: 1000 + seen.size,
            iso_year: isoYear,
            iso_week: isoWeek,
            interval_start: monday.toISOString().slice(0, 10),
            interval_end: sunday.toISOString().slice(0, 10),
            temperature_c: offset === 0 ? '0.00' : '17.00',
          },
        ];
      } else {
        results = [
          {
            date: start,
            average_temperature_c: offset === 0 ? 0 : 17,
            zone_id: offset === 0 ? 1 : 2,
            zone_name: 'Synthetic zone',
          },
        ];
      }
      await view.settleTemperature(request, results, {
        count: 501,
        next: offset === 0 ? 'https://untrusted.invalid/ignored-page' : null,
      });
      assert.ok(iteration < 99, 'All chunks and pages must eventually finish');
    }
    assert.equal(peak, 2);
    const { temperatureRangeChunks } = loadModule(
      '../src/utils/temperatureHistory.ts',
      {
        '../api/client': {},
      },
    );
    const chunks = temperatureRangeChunks(fullComponentRange);
    for (const view of views) {
      const id = view.chart.selectionScope;
      for (const source of ['temperatures', 'historical-temperatures']) {
        for (const chunk of chunks) {
          assert.deepEqual(
            completed.get(
              `/api/boxes/${id}/${source}/:${chunk.startDate}:${chunk.endDate}`,
            ),
            [0, 500],
          );
        }
      }
      assert.equal(view.temperatureStatus.loading, false);
      assert.equal(view.historicalStatus.loading, false);
      assert.equal(
        view.chart.temperatures.length,
        chunks.length * 4 + 1,
        'Every daily and historical page plus the setpoint coverage reaches the chart',
      );
      assert.equal(view.setpointRequests.length, 1);
      assert.equal(
        view.chart.temperatures.at(-1).week.id,
        setpointOverviewTemperature.id,
      );
      assert.ok(
        view.chart.temperatures.some(
          (point) => point.average_temperature_c === 0,
        ),
      );
    }
  } finally {
    for (const view of views) view.unmount();
    await flushQueue();
  }
});

test('a failed source releases its shared slot and retry cannot strand another card', async () => {
  const queue = createTemperatureLoadQueue(2);
  const box = {
    ...componentBox([], true),
    earliest_biological_measurement_on: null,
  };
  const first = miniChartHarness(box, undefined, (key) => key, { queue });
  const second = miniChartHarness(
    { ...box, id: 903 },
    undefined,
    (key) => key,
    { queue },
  );
  try {
    assert.equal(second.temperatureRequests.length, 0);
    await first.rejectTemperature(first.historicalRequests[0]);
    assert.equal(first.historicalStatus.failed, true);
    assert.equal(
      first.setpointRequests.length,
      1,
      'Rejected historical load frees a slot for setpoints',
    );
    await first.rejectTemperature(first.setpointRequests[0]);
    await second.flush();
    assert.equal(
      second.temperatureRequests.length,
      1,
      'Rejected setpoint load frees a slot for the next card',
    );
    assert.equal(first.temperatureStatus.failed, false);
    assert.equal(first.find((node) => node.props.role === 'alert').length, 0);
    first.historicalStatus.retry();
    first.render();
    await first.settleTemperature(first.temperatureRequests[0], [
      dailyOverviewTemperature,
    ]);
    await second.flush();
    assert.equal(second.historicalRequests.length, 1);
    await second.settleTemperature(second.temperatureRequests[0], []);
    await second.settleTemperature(second.setpointRequests[0], [
      setpointOverviewTemperature,
    ]);
    await first.flush();
    assert.equal(
      first.historicalRequests.length,
      2,
      'Retry eventually obtains a released slot',
    );
    await first.settleTemperature(first.historicalRequests[1], [
      weeklyOverviewTemperature,
    ]);
    await second.settleTemperature(second.historicalRequests[0], []);
    assert.equal(first.historicalStatus.failed, false);
    assert.equal(first.chart.temperatures.length, 2);
    assert.equal(
      first.setpointRequests.length,
      1,
      'Historical retry does not retry setpoints',
    );
    assert.equal(
      second.chart.temperatures[0].week.id,
      setpointOverviewTemperature.id,
    );
    assert.equal(second.temperatureStatus.loading, false);
    assert.equal(second.historicalStatus.loading, false);
  } finally {
    first.unmount();
    second.unmount();
    await flushQueue();
  }
});

test('overview combines daily and weekly temperatures without inventing a day or biological zero', async () => {
  const box = {
    ...componentBox([], true),
    earliest_biological_measurement_on: null,
  };
  const view = miniChartHarness(box, undefined, (key) => `translated:${key}`);
  try {
    assert.equal(view.requests.length, 0);
    assert.equal(view.temperatureRequests.length, 1);
    assert.equal(view.historicalRequests.length, 1);
    assertTemperatureRequest(view.temperatureRequests[0], box.id, serverRange);
    assertTemperatureRequest(
      view.historicalRequests[0],
      box.id,
      serverRange,
      true,
    );
    assert.equal(view.historicalStatus.loading, true);
    await view.settleTemperature(view.historicalRequests[0], [
      weeklyOverviewTemperature,
    ]);
    const weekly = plain(view.chart.temperatures);
    assert.deepEqual(weekly, [
      {
        date: '2026-05-14',
        average_temperature_c: 0,
        source_kind: 'historical_weekly',
        week: {
          id: 701,
          year: 2026,
          number: 20,
          start: '2026-05-11',
          end: '2026-05-17',
          valueText: '0.00',
        },
      },
    ]);
    assert.equal(
      view.temperatureStatus.loading,
      true,
      'Weekly values do not wait for daily aggregates',
    );
    assert.equal(view.historicalStatus.loading, false);
    await view.settleTemperature(view.temperatureRequests[0], [
      dailyOverviewTemperature,
    ]);
    assert.deepEqual(plain(view.chart.temperatures), [
      dailyOverviewTemperature,
      ...weekly,
    ]);
    assert.deepEqual(plain(view.chart.measurements), []);
    assert.equal(view.chart.selectionScope, box.id);
    assert.equal(
      view.chart.labels.historicalTemperature,
      'translated:temperature',
    );
    assert.equal(
      view.chart.labels.historicalWeek,
      'translated:historicalTemperatureWeek',
    );
    assert.equal(
      view.chart.labels.historicalPeriod,
      'translated:historicalTemperaturePeriod',
    );
    assert.equal(
      Object.hasOwn(view.chart.labels, 'temperatureComparable'),
      false,
    );
    assert.equal(
      Object.hasOwn(view.chart.labels, 'temperatureUncertain'),
      false,
    );
    assert.equal(view.temperatureStatus.language, 'en');
    assert.equal(view.historicalStatus.language, 'en');
    view.render();
    assert.equal(
      view.historicalRequests.length,
      1,
      'Unchanged renders do not download again',
    );
  } finally {
    view.unmount();
  }
});

test('Overview forwards projected setpoint bounds at a recorded movement without refetching on zoom', async () => {
  const movedAt = '2026-05-14T12:00:00Z';
  const movement = {
    id: 1,
    kind: 'ordinary',
    moved_at: movedAt,
    from_thermal_zone: { id: 7, name: 'Synthetic origin' },
    to_thermal_zone: { id: 1, name: 'Synthetic zone' },
  };
  const view = miniChartHarness({
    ...componentBox([], true),
    earliest_biological_measurement_on: null,
    movements: [movement],
  });
  try {
    await view.settleTemperature(view.temperatureRequests[0], []);
    await view.settleTemperature(view.historicalRequests[0], []);
    assert.equal(view.setpointRequests.length, 1);
    const request = view.setpointRequests[0];
    assertSetpointRequest(request, view.chart.selectionScope);
    view.select({ startDate: '2026-05-18', endDate: '2026-05-25' });
    await view.flush();
    assert.equal(
      request.options.signal.aborted,
      false,
      'Zoom does not cancel in-flight setpoints',
    );
    const { from_thermal_zone: from, to_thermal_zone: to } = movement;
    await view.settleTemperature(request, [
      {
        ...setpointOverviewTemperature,
        zone_id: from.id,
        zone_name: from.name,
        interval_end: '2026-05-14',
        display_starts_at: '2026-05-11T00:00:00Z',
        display_ends_at: movedAt,
      },
      {
        ...setpointOverviewTemperature,
        id: 'synthetic-setpoint-after-movement',
        temperature_c: '17.00',
        zone_id: to.id,
        zone_name: to.name,
        interval_start: '2026-05-14',
        display_starts_at: movedAt,
        display_ends_at: '2026-05-18T00:00:00Z',
      },
    ]);
    const outOfRange = trendChart.default(view.chart);
    const isTemperaturePoint = (node) =>
      node.props.className === 'bio-trend-temperature-point';
    assert.equal(jsxNodes(outOfRange, isTemperaturePoint).length, 0);
    view.select({ startDate: '2026-05-12', endDate: '2026-05-16' });
    await view.flush();
    const [before, after] = view.chart.temperatures;
    const [event] = view.chart.events;
    assert.equal(event.instant, movedAt);
    assert.equal(before.display_ends_at, event.instant);
    assert.equal(after.display_starts_at, event.instant);
    assert.deepEqual(
      [before, after].map((point) => [
        point.source_kind,
        point.zone_id,
        point.average_temperature_c,
      ]),
      [
        ['zone_setpoint', from.id, 0],
        ['zone_setpoint', to.id, 17],
      ],
    );
    const zoomed = trendChart.default(view.chart);
    assert.equal(jsxNodes(zoomed, isTemperaturePoint).length, 2);
    const [curve] = jsxNodes(
      zoomed,
      (node) => node.props.className === 'bio-trend-line is-temperature',
    );
    const [marker] = jsxNodes(zoomed, (node) =>
      node.props.className?.startsWith('bio-trend-event is-movement'),
    );
    assert.equal(
      Number(curve?.props.d.match(/H([0-9.]+)V/)?.[1]),
      Number(marker?.props.transform.match(/translate\(([0-9.]+)/)?.[1]),
    );
    assert.ok(curve?.props.d.match(/^M[\d.,]+H[\d.]+V[\d.]+H[\d.]+$/));
    assert.equal(
      view.setpointRequests.length,
      1,
      'Zooming out and back reuses the same setpoint coverage',
    );
    assert.equal(view.requests.length, 0);
    assert.deepEqual(plain(view.chart.measurements), []);
  } finally {
    view.unmount();
    await flushQueue();
  }
});

test('overview temperature failures and retries are independent of each other and biological history', async () => {
  const box = {
    ...componentBox(
      componentMeasurements.filter(
        (point) => point.measured_on >= '2026-04-01',
      ),
    ),
    earliest_biological_measurement_on: serverRange.startDate,
    history_start_date: '2026-04-01',
  };
  const view = miniChartHarness(box);
  try {
    const biology = plain(view.chart.measurements);
    await view.rejectTemperature(view.historicalRequests.at(-1));
    assert.equal(view.historicalStatus.failed, true);
    assert.equal(view.temperatureStatus.failed, false);
    await view.settleTemperature(view.temperatureRequests.at(-1), [
      dailyOverviewTemperature,
    ]);
    assert.deepEqual(plain(view.chart.temperatures), [
      dailyOverviewTemperature,
    ]);
    const dailyCount = view.temperatureRequests.length;
    view.historicalStatus.retry();
    view.render();
    await view.flush();
    assert.equal(view.historicalStatus.loading, true);
    assert.equal(view.historicalStatus.failed, false);
    await view.settleTemperature(view.historicalRequests.at(-1), [
      weeklyOverviewTemperature,
    ]);
    assert.equal(view.chart.temperatures.length, 2);
    assert.equal(
      view.temperatureRequests.length,
      dailyCount,
      'Weekly retry does not reload daily temperatures',
    );
    await view.rejectHistory(view.requests[0]);
    assert.deepEqual(plain(view.chart.measurements), biology);
    assert.equal(
      view.chart.temperatures.length,
      2,
      'Biological failure does not discard either temperature source',
    );
    assert.equal(view.historicalStatus.failed, false);
    assert.equal(view.find((node) => node.props.role === 'alert').length, 1);
  } finally {
    view.unmount();
  }

  const dailyFailure = miniChartHarness({
    ...componentBox([], true),
    earliest_biological_measurement_on: null,
  });
  try {
    await dailyFailure.rejectTemperature(dailyFailure.temperatureRequests[0]);
    await dailyFailure.settleTemperature(dailyFailure.historicalRequests[0], [
      weeklyOverviewTemperature,
    ]);
    assert.equal(dailyFailure.temperatureStatus.failed, true);
    assert.equal(dailyFailure.historicalStatus.failed, false);
    assert.equal(
      dailyFailure.chart.temperatures[0].week.id,
      weeklyOverviewTemperature.id,
    );
    dailyFailure.temperatureStatus.retry();
    dailyFailure.render();
    await dailyFailure.flush();
    await dailyFailure.settleTemperature(
      dailyFailure.temperatureRequests.at(-1),
      [dailyOverviewTemperature],
    );
    assert.equal(dailyFailure.chart.temperatures.length, 2);
    assert.equal(
      dailyFailure.historicalRequests.length,
      1,
      'Daily retry does not reload weekly temperatures',
    );
  } finally {
    dailyFailure.unmount();
  }
});

test('overview weekly requests follow selected range and box publication, cancelling stale scopes', async () => {
  const box = {
    ...componentBox([], true),
    earliest_biological_measurement_on: null,
  };
  const view = miniChartHarness(box);
  try {
    const original = view.historicalRequests[0];
    await view.settleTemperature(view.temperatureRequests[0], []);
    await view.settleTemperature(view.setpointRequests[0], []);
    const selected = { startDate: '2026-05-12', endDate: '2026-05-15' };
    view.select(selected);
    await view.flush();
    assert.equal(original.options.signal.aborted, true);
    assertTemperatureRequest(
      view.historicalRequests.at(-1),
      box.id,
      selected,
      true,
    );
    assert.equal(view.chart.startDate, selected.startDate);
    assert.equal(view.chart.endDate, selected.endDate);
    await view.settleTemperature(original, [weeklyOverviewTemperature]);
    assert.deepEqual(
      plain(view.chart.temperatures),
      [],
      'Late old-range data cannot publish',
    );
    await view.settleTemperature(view.historicalRequests.at(-1), [
      weeklyOverviewTemperature,
    ]);
    assert.equal(
      view.chart.temperatures[0].week.id,
      weeklyOverviewTemperature.id,
      'An overlapping week retains its full interval',
    );
    const beforeRefresh = view.historicalRequests.length;
    view.updateBox({ ...box });
    await view.flush();
    assert.ok(
      view.historicalRequests.length > beforeRefresh,
      'Same-ID publication refreshes evidence',
    );
    assert.deepEqual(
      plain(view.chart.temperatures),
      [],
      'Previous publication is hidden immediately',
    );
    const previousBox = view.historicalRequests.at(-1);
    view.updateBox({ ...box, id: 903 });
    await view.flush();
    assert.equal(previousBox.options.signal.aborted, true);
    assert.equal(view.chart.selectionScope, 903);
    assertTemperatureRequest(
      view.historicalRequests.at(-1),
      903,
      serverRange,
      true,
    );
    await view.settleTemperature(previousBox, [weeklyOverviewTemperature]);
    assert.deepEqual(
      plain(view.chart.temperatures),
      [],
      'Previous Box data cannot publish',
    );
    const pending = view.historicalRequests.at(-1);
    view.unmount();
    assert.equal(pending.options.signal.aborted, true);
  } finally {
    view.unmount();
  }
});

test('overview weekly temperatures use the existing organization cancellation guard', async () => {
  const view = miniChartHarness({
    ...componentBox([], true),
    earliest_biological_measurement_on: null,
  });
  try {
    const previous = view.historicalRequests[0];
    view.changeOrganization(2);
    await view.flush();
    assert.equal(previous.options.signal.aborted, true);
    await view.settleTemperature(previous, [weeklyOverviewTemperature]);
    assert.deepEqual(plain(view.chart.temperatures), []);
    assert.equal(view.historicalStatus.loading, true);
    await view.settleTemperature(view.historicalRequests.at(-1), [
      weeklyOverviewTemperature,
    ]);
    assert.equal(
      view.chart.temperatures[0].week.id,
      weeklyOverviewTemperature.id,
    );
  } finally {
    view.unmount();
  }
});

test('an Overview box without biology keeps temperature-only loading, inline failure/retry and successful empty coverage', async () => {
  const box = {
    ...componentBox([], true),
    earliest_biological_measurement_on: null,
  };
  const view = miniChartHarness(box);
  const observed = [
    {
      date: '2026-05-15',
      average_temperature_c: 0,
      min_temperature_c: null,
      max_temperature_c: null,
      zone_id: 11,
      zone_name: 'Synthetic historical zone',
    },
  ];
  try {
    assert.deepEqual(plain(view.chart.measurements), []);
    assert.equal(view.chart.labels.empty, 'overviewNoHistoryEver');
    assert.ok(view.chart.temperatureStatus);
    assert.equal(view.temperatureStatus.loading, true);
    assert.equal(view.temperatureStatus.failed, false);
    assert.equal(
      view.requests.length,
      0,
      'Temperature loading is independent of biological history',
    );
    await view.rejectTemperature(view.temperatureRequests[0]);
    assert.equal(view.temperatureStatus.loading, false);
    assert.equal(view.temperatureStatus.failed, true);
    assert.equal(
      view.find((node) => node.props.role === 'alert').length,
      0,
      'Temperature failures are not standalone alerts',
    );
    await view.settleTemperature(view.setpointRequests[0], []);
    view.temperatureStatus.retry();
    view.render();
    await view.flush();
    assert.equal(view.temperatureStatus.loading, true);
    assert.equal(view.temperatureStatus.failed, false);
    await view.settleTemperature(view.temperatureRequests[1], observed);
    assert.deepEqual(plain(view.chart.temperatures), observed);
    assert.deepEqual(plain(view.temperatureStatus.points), observed);
    assert.deepEqual(
      plain(view.chart.measurements),
      [],
      'A temperature zero does not invent a biological zero',
    );
    assert.equal(view.temperatureStatus.loading, false);
    assert.equal(view.temperatureStatus.failed, false);
    const requestCount = view.temperatureRequests.length;
    view.select({ startDate: '2026-04-01', endDate: '2026-04-02' });
    assert.deepEqual(plain(view.chart.temperatures), []);
    assert.deepEqual(plain(view.temperatureStatus.points), []);
    assert.equal(view.temperatureStatus.loading, false);
    assert.equal(view.temperatureStatus.failed, false);
    assert.equal(
      view.temperatureRequests.length,
      requestCount,
      'Covered empty days do not reload',
    );
    view.select({ startDate: '2026-05-14', endDate: '2026-05-16' });
    assert.deepEqual(plain(view.chart.temperatures), observed);
    assert.equal(view.temperatureRequests.length, requestCount);
  } finally {
    view.unmount();
  }
});

test('A to B detail keeps both occupied zones, including both daily aggregates on the movement day', async () => {
  const movementDay = '2026-06-15';
  const occupiedLocations = [
    {
      id: 11,
      thermal_zone: { id: 11, name: 'Synthetic A' },
      starts_at: '2026-05-01T12:00:00Z',
      ends_at: `${movementDay}T10:00:00Z`,
      end_date_unknown: false,
    },
    {
      id: 22,
      thermal_zone: { id: 22, name: 'Synthetic B' },
      starts_at: `${movementDay}T10:00:00Z`,
      ends_at: null,
      end_date_unknown: false,
    },
  ];
  const temperatures = [
    {
      date: '2026-06-08',
      average_temperature_c: 0,
      min_temperature_c: null,
      max_temperature_c: null,
      zone_id: 11,
      zone_name: 'Synthetic A',
    },
    {
      date: movementDay,
      average_temperature_c: 16,
      zone_id: 11,
      zone_name: 'Synthetic A',
    },
    {
      date: movementDay,
      average_temperature_c: 22,
      zone_id: 22,
      zone_name: 'Synthetic B',
    },
    {
      date: '2026-06-22',
      average_temperature_c: 23,
      zone_id: 22,
      zone_name: 'Synthetic B',
    },
  ];
  const box = {
    ...componentBox(componentMeasurements),
    history_end_date: '2026-06-30',
    thermal_zone: { id: 22, name: 'Synthetic B' },
    locations: occupiedLocations,
    temperatures: [
      { date: '2026-06-08', average_temperature_c: 99 },
      { date: movementDay, average_temperature_c: 22 },
      { date: '2026-06-22', average_temperature_c: 23 },
    ],
  };
  const view = miniChartHarness(box);
  try {
    assert.deepEqual(
      plain(view.chart.temperatures),
      [
        {
          date: movementDay,
          average_temperature_c: 22,
          zone_id: 22,
          zone_name: 'Synthetic B',
        },
        {
          date: '2026-06-22',
          average_temperature_c: 23,
          zone_id: 22,
          zone_name: 'Synthetic B',
        },
      ],
      'The initial shared series includes only current-zone B, not the prior A stay',
    );
    await view.settle(view.requests[0], {
      id: box.id,
      biological_measurements: componentMeasurements,
      locations: occupiedLocations,
      temperature_history: temperatures,
    });
    view.select({ startDate: '2026-06-01', endDate: '2026-06-30' });
    await view.flush();
    await view.settleTemperature(view.temperatureRequests.at(-1), temperatures);
    assert.deepEqual(
      plain(view.chart.temperatures),
      temperatures,
      'The server has scoped detail points per occupancy; never filter detail to current B',
    );
    const details = [];
    const chart = loadTrendChart({
      useState: (initial) => [initial, (value) => details.push(value)],
      useId: () => 'occupancy-chart',
    });
    const tree = chart.default({
      ...view.chart,
      startDate: '2026-06-01',
      endDate: '2026-06-30',
    });
    const points = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      if (node.props?.className === 'bio-trend-temperature-point')
        points.push(node);
      visit(node.props?.children);
    }
    visit(tree);
    assert.equal(points.length, 4);
    points.forEach((node, index) => {
      const expected = temperatures[index];
      node.props.onFocus();
      const detail = details.at(-1);
      assert.equal(detail.date, expected.date);
      const value = `${new Intl.NumberFormat(
        view.chart.labels.temperatureLocale,
        {
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        },
      ).format(expected.average_temperature_c)} °C`;
      assert.ok(
        detail.lines.some(
          (line) => line.kind === 'temperature' && line.value === value,
        ),
      );
      assert.ok(
        detail.lines.every((line) => line.kind !== 'location'),
        'The temperature detail carries no location line',
      );
      assert.ok(node.props['aria-label'].includes(value));
    });
    const markerCenters = points.map((point) => {
      const markers = jsxNodes(
        point,
        (node) =>
          node.type === 'circle' &&
          node.props.className
            ?.split(' ')
            .includes('bio-trend-temperature-marker'),
      );
      assert.equal(
        markers.length,
        1,
        'Each daily temperature keeps one curve marker for focus and selection',
      );
      return markers[0].props.cx;
    });
    assert.equal(
      markerCenters[1],
      markerCenters[2],
      'Two daily aggregates share a date coordinate, not invented before/after measurement times',
    );
    view.select(serverRange);
    await view.flush();
    assert.deepEqual(
      plain(view.chart.temperatures),
      temperatures,
      'Loaded history remains available while the chart window narrows',
    );
    await view.settleTemperature(view.temperatureRequests.at(-1), []);
    assert.deepEqual(plain(view.chart.temperatures), temperatures);
    const requestCount = view.temperatureRequests.length;
    view.select({ startDate: '2026-06-01', endDate: '2026-06-30' });
    assert.deepEqual(
      plain(view.chart.temperatures),
      temperatures,
      'Cached occupancy points retain both historical zones',
    );
    assert.equal(view.temperatureRequests.length, requestCount);
    assert.equal(view.requests.length, 1);
  } finally {
    view.unmount();
  }
});

test('an empty detail temperature history replaces initial temperatures without fallback', async () => {
  const history = historyHarness(() =>
    Promise.resolve({ ...detail, temperature_history: [] }),
  );
  await history.controller.select(olderRange);
  assert.deepEqual(plain(history.state.temperatures), []);
  await history.controller.select(recentRange);
  assert.deepEqual(plain(history.state.temperatures), []);
});

test('complete overview payload shows the whole multi-year history with real zeros and no request', () => {
  const view = miniChartHarness(componentBox(componentMeasurements, true));
  try {
    assertComponentRange(view, fullComponentRange);
    assert.deepEqual(
      plain(view.chart.measurements),
      chartPoints(componentMeasurements),
    );
    assert.ok(
      view.chart.measurements.some(
        (point) => point.polypCount === 0 && point.ephyraeCount === 0,
      ),
    );
    assert.equal(view.requests.length, 0);
    assert.equal(view.find((node) => node.props.role === 'status').length, 0);
  } finally {
    view.unmount();
  }
});

test('complete overview payload of a box with only recent readings keeps at least the recent extent', () => {
  const recentOnly = {
    ...componentBox(
      [{ ...componentMeasurements[0], measured_on: '2026-05-20' }],
      true,
    ),
    earliest_biological_measurement_on: '2026-05-20',
  };
  const view = miniChartHarness(recentOnly);
  try {
    assert.equal(view.controls.extentStart, serverRange.startDate);
    assert.equal(view.chart.startDate, serverRange.startDate);
    assert.equal(view.requests.length, 0);
  } finally {
    view.unmount();
  }
});

test('current stock transitions do not replace historical counts, ephyrae or salinity', () => {
  const readings = [
    {
      ...componentMeasurements[0],
      measured_on: '2026-03-04',
      polyp_count: 0,
      ephyrae_count: 0,
      salinity_psu: null,
    },
    {
      ...componentMeasurements[1],
      measured_on: '2026-06-02',
      polyp_count: 120,
      ephyrae_count: 4,
      salinity_psu: '35.00',
    },
  ];
  const box = componentBox(readings, true);
  const before = JSON.stringify(box.measurements);
  const view = miniChartHarness(box);
  try {
    for (const [count, kind, revision] of [
      [120, 'measurement', 1],
      [35, 'subculture', 2],
      [0, 'subculture', 3],
      [null, null, 4],
    ]) {
      view.updateBox({
        ...box,
        current_polyp_state: {
          polyp_count: count,
          revision: `box:902:${revision}`,
          source: kind
            ? { kind, id: revision, timestamp: '2026-06-03T12:00:00Z' }
            : null,
        },
      });
      assert.deepEqual(plain(view.chart.measurements), chartPoints(readings));
      assertComponentRange(view, fullComponentRange);
      assert.equal(view.requests.length, 0);
    }
    const laterReading = {
      ...readings[1],
      measured_on: '2026-06-03',
      polyp_count: 62,
      ephyrae_count: 2,
      salinity_psu: null,
    };
    view.updateBox({
      ...componentBox([...readings, laterReading], true),
      current_polyp_state: {
        polyp_count: 62,
        revision: 'box:902:5',
        source: {
          kind: 'measurement',
          id: 5,
          timestamp: '2026-06-03T13:00:00Z',
          measured_on: '2026-06-03',
        },
      },
    });
    assert.deepEqual(
      plain(view.chart.measurements),
      chartPoints([...readings, laterReading]),
    );
    assert.equal(JSON.stringify(box.measurements), before);
  } finally {
    view.unmount();
  }
});

test('child current stock including zero does not invent overview history', () => {
  const box = { ...componentBox([]), earliest_biological_measurement_on: null };
  const view = miniChartHarness(box);
  try {
    for (const count of [18, 0, null]) {
      view.updateBox({
        ...box,
        current_polyp_state: {
          polyp_count: count,
          revision: 'box:902:1',
          source:
            count === null
              ? null
              : {
                  kind: 'subculture_initialization',
                  id: 1,
                  timestamp: '2026-06-03T12:00:00Z',
                },
        },
      });
      assert.deepEqual(
        plain(view.chart.measurements),
        [],
        'Stock, including zero, does not invent biological readings',
      );
      assert.equal(view.chart.labels.empty, 'overviewNoHistoryEver');
      assert.equal(
        view.temperatureStatus.loading,
        true,
        'Temperature loading remains available without biology',
      );
      assert.equal(view.requests.length, 0);
    }
  } finally {
    view.unmount();
  }
});

function loadOverview(overrides = {}) {
  const jsx = (type, props, key) => ({ type, props, key });
  return loadModule('../src/components/OverviewView.tsx', {
    react: {
      useMemo: (factory) => factory(),
      useState: (initial) => [initial, () => {}],
      useRef: (initial) => ({ current: initial }),
      useEffect() {},
    },
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: Symbol('Fragment') },
    '../utils/overviewHistory': {
      createOverviewHistory,
      overviewDefaultRange,
      scopeOverviewTemperatures,
    },
    '../utils/boxHistory': {
      applyHistoricalTransitions,
      projectBoxHistory,
      projectRecordedMovements,
    },
    '../utils/memberSpecies': loadModule('../src/utils/memberSpecies.ts'),
    '../hooks/useTemperatureHistory': {
      useTemperatureHistory() {
        return { points: [], loading: false, failed: false, retry() {} };
      },
    },
    './TemperatureHistoryStatus': { default: TemperatureHistoryStatus },
    '../hooks/useHistoricalTemperatures': {
      useHistoricalTemperatures() {
        return { points: [], loading: false, failed: false, retry() {} };
      },
    },
    '../utils/historicalTemperature': {
      weeklyTrendTemperatures: () => [],
      loadHistoricalTemperatures() {},
    },
    '../utils/temperatureHistory': { loadTemperatureHistory() {} },
    '../hooks/useTemperatureSetpoints': {},
    '../utils/setpointTemperature': {},
    '../utils/temperatureLoadQueue': { createTemperatureLoadQueue },
    '../hooks/useTemperatureChartActivation': {
      useTemperatureChartActivation() {
        return { ref: { current: null }, active: true };
      },
    },
    './HistoricalTemperatureStatus': { default: HistoricalTemperatureStatus },
    './BiologicalTrendChart': { default: BiologicalTrendChart },
    './ChartWindowControls': { default: ChartWindowControls },
    './PageLoader': { default() {} },
    './PolypbaseIcon': { default() {} },
    './OverviewPlanningPage': { default() {}, OverviewBoxLink() {} },
    './OverviewPlanningPrint': { default() {} },
    '../i18n': { getLanguageLocale: () => 'en-GB' },
    '../utils/weekday': loadModule('../src/utils/weekday.ts'),
    '../utils/speciesCatalog': {},
    'lucide-react': { Printer() {}, CalendarDays() {} },
    './OverviewFilterBar': {
      default() {},
      OverviewSearchField() {},
      OverviewGroupField() {},
      OverviewSortField() {},
    },
    './overviewPlanning': loadModule('../src/components/overviewPlanning.ts', {
      '../i18n': { getLanguageLocale: () => 'en-GB' },
      '../utils/weekday': loadModule('../src/utils/weekday.ts'),
    }),
    '../utils/chartBiology': loadModule('../src/utils/chartBiology.ts', {
      './environmentFormat': loadModule('../src/utils/environmentFormat.ts'),
    }),
    ...overrides,
  }).default;
}

test('overview uses server weekly status and sorts by record date regardless of current stock', () => {
  const overview = loadOverview();
  const date = '2026-06-03';
  const point = { date, polyp_count: 0, ephyrae_count: 0, salinity_psu: null };
  const base = {
    ...componentBox([]),
    species_name: 'Aurelia aurita',
    strain_code: 'ALA',
    thermal_zone: { id: 1, name: 'Zone 1' },
    planned_weekday: null,
    weekly_status: 'no_day',
    recorded_current_week: false,
    missed_weeks: [],
  };
  const boxes = [
    {
      ...base,
      id: 1,
      global_code: 'ALA-1',
      measurements: [point],
      planned_weekday: 1,
      weekly_status: 'recorded',
      recorded_current_week: true,
    },
    {
      ...base,
      id: 2,
      global_code: 'ALA-2',
      measurements: [{ ...point, date: '2020-01-01', polyp_count: 120 }],
    },
    { ...base, id: 3, global_code: 'ALA-3', measurements: [] },
  ];
  let expected;
  for (const [count, kind] of [
    [35, 'subculture'],
    [0, 'subculture'],
    [null, null],
    [18, 'subculture_initialization'],
  ]) {
    const tree = overview({
      overview: {
        planning: { counters: { done: 1, to_record: 0, anomalies: 0 } },
        results: boxes.map((box) => ({
          ...box,
          current_polyp_state: {
            polyp_count: count,
            revision: `box:${box.id}:1`,
            source: kind
              ? { kind, id: 1, timestamp: `${date}T12:00:00Z` }
              : null,
          },
        })),
      },
      isLoading: false,
      language: 'en',
      t: (key) => key,
      loadHistory() {
        assert.fail('Weekly status must not load history');
      },
      onSelectBox() {},
      onOpenZone() {},
    });
    const cards = jsxNodes(
      tree,
      (node) => node.type?.name === 'OverviewMiniChart',
    );
    assert.equal(cards.length, 3);
    const sharedLoaders = cards[0].props.temperatureLoaders;
    assert.equal(typeof sharedLoaders?.daily, 'function');
    assert.equal(typeof sharedLoaders?.historical, 'function');
    assert.equal(typeof sharedLoaders?.setpoints, 'function');
    assert.ok(
      cards.every((card) => card.props.temperatureLoaders === sharedLoaders),
      'The actual view passes one shared set of loaders to every card',
    );
    const articles = jsxNodes(tree, (node) => node.type === 'article');
    assert.deepEqual(
      articles.map((node) => Number(node.key)),
      [1, 3, 2],
    );
    assert.ok(articles[0].props.className.endsWith('is-done'));
    assert.ok(articles[1].props.className.endsWith('is-neutral'));
    assert.ok(articles[2].props.className.endsWith('is-neutral'));
    const counters = jsxNodes(
      tree,
      (node) =>
        node.type === 'button' && node.props['aria-pressed'] !== undefined,
    ).map((node) => node.props['aria-label']);
    assert.deepEqual(counters, [
      'overviewToRecord: 0',
      'overviewDone: 1',
      'overviewAnomalies: 0',
    ]);
    const snapshot = plain({
      order: articles.map((node) => [node.key, node.props.className]),
      counters,
    });
    if (expected)
      assert.deepEqual(
        snapshot,
        expected,
        'Current state alone must not change weekly/history UI',
      );
    else expected = snapshot;
  }
});

test('actual mini-chart JSX with only older readings renders controls and an empty graph while the full detail loads', async () => {
  const olderPoints = componentMeasurements.filter(
    (point) => point.measured_on < serverRange.startDate,
  );
  const view = miniChartHarness(componentBox([]));
  try {
    assertComponentRange(view, fullComponentRange);
    assert.deepEqual(plain(view.chart.measurements), []);
    assert.equal(view.chart.labels.empty, 'overviewNoHistory');
    assert.equal(
      view.find(
        (node) =>
          node.props.className === 'overview-chart overview-chart-empty',
      ).length,
      0,
      'Older biology must not be mistaken for no history ever',
    );
    assert.equal(view.requests.length, 1);
    await view.settle(view.requests[0], {
      id: 902,
      biological_measurements: [...olderPoints].reverse(),
      locations: componentLocations,
    });
    assertComponentRange(view, fullComponentRange);
    assert.deepEqual(plain(view.chart.measurements), chartPoints(olderPoints));
    assert.ok(view.chart.measurements.length >= 100);
    assert.ok(
      view.chart.measurements.some(
        (point) => point.polypCount === 0 && point.ephyraeCount === 0,
      ),
    );
  } finally {
    view.unmount();
  }
});

test('old-only complete payload shows readings and an empty box retains the no-history label with temperature status', async () => {
  const olderPoints = componentMeasurements.filter(
    (point) => point.measured_on < serverRange.startDate,
  );
  const old = miniChartHarness(componentBox(olderPoints, true));
  try {
    assertComponentRange(old, fullComponentRange);
    assert.deepEqual(plain(old.chart.measurements), chartPoints(olderPoints));
    assert.equal(old.requests.length, 0);
  } finally {
    old.unmount();
  }
  const empty = miniChartHarness({
    ...componentBox([], true),
    earliest_biological_measurement_on: null,
  });
  try {
    assert.deepEqual(plain(empty.chart.measurements), []);
    assert.equal(empty.chart.labels.empty, 'overviewNoHistoryEver');
    assert.equal(empty.temperatureStatus.loading, true);
    assert.equal(empty.requests.length, 0);
    await empty.settleTemperature(empty.temperatureRequests[0], []);
    assert.equal(empty.temperatureStatus.loading, false);
    assert.equal(empty.temperatureStatus.failed, false);
    assert.deepEqual(plain(empty.temperatureStatus.points), []);
  } finally {
    empty.unmount();
  }
});

test('cancelled older load failure is cleared so a new older selection retries with a fresh load', async () => {
  const requests = [deferred(), deferred()];
  let index = 0;
  const history = historyHarness(() => requests[index++].promise);
  const cancelled = history.controller.select(olderRange);
  await history.controller.select(loadedRange);
  const valid = history.state;
  const publications = history.publications.length;
  requests[0].reject(new Error('Synthetic cancelled load failure'));
  await cancelled;
  assert.equal(history.state, valid);
  assert.equal(history.publications.length, publications);
  assert.equal(history.state.failedRange, null);
  const next = history.controller.select(otherOlderRange);
  assert.equal(history.loads, 2, 'Do not reuse the cancelled rejected promise');
  assert.equal(history.state.loading, true);
  assert.deepEqual(plain(history.state.range), loadedRange);
  requests[1].resolve(detail);
  await next;
  assert.deepEqual(plain(history.state.range), otherOlderRange);
  assert.deepEqual(plain(history.state.measurements), expectedMeasurements);
  assert.equal(history.state.complete, true);
  assert.equal(history.state.loading, false);
  assert.equal(history.state.failedRange, null);
});

test('select after dispose publishes nothing and never starts a load, for loaded and older ranges', async () => {
  const history = historyHarness();
  history.controller.dispose();
  const state = history.state;
  for (const range of [loadedRange, olderRange, recentRange, otherOlderRange]) {
    await history.controller.select(range);
    assert.equal(history.state, state);
    assert.equal(history.publications.length, 0);
    assert.equal(history.loads, 0);
  }
});

function memoizedOverviewCallbackHarness() {
  const app = appHarness();
  let initializer;
  function visit(node) {
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(ast) === 'loadOverviewHistory'
    ) {
      initializer = node.initializer;
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(
    initializer && ts.isCallExpression(initializer),
    'Expected actual useCallback initializer',
  );
  assert.equal(initializer.expression.getText(ast), 'useCallback');
  assert.equal(
    initializer.arguments.length,
    2,
    'Execute the source callback and its source dependency array',
  );
  let memo;
  app.context.useCallback = (callback, deps) => {
    if (
      !memo ||
      memo.deps.length !== deps.length ||
      !deps.every((value, index) => Object.is(value, memo.deps[index]))
    ) {
      memo = { callback, deps: [...deps] };
    }
    return memo.callback;
  };
  return {
    app,
    render(organizationId) {
      app.context.activeOrganizationId = organizationId;
      // Capture the generation as a render-local binding, just as App does.
      return app.evaluate(`((activeOrganizationId, operationGeneration) => ${initializer.getText(ast)})(
        activeOrganizationId, organizationRequestGenerationRef.current
      )`);
    },
  };
}

test('actual useCallback dependencies refresh a remembered organization callback on startup generation change', async () => {
  const { app, render } = memoizedOverviewCallbackHarness();
  const rememberedOrganization = 77;
  const startup = render(rememberedOrganization);
  assert.equal(
    render(rememberedOrganization),
    startup,
    'Same organization and generation must reuse the callback',
  );
  assert.equal(app.context.organizationRequestGenerationRef.current, 0);
  app.context.organizationRequestGenerationRef.current = 1;
  const refreshed = render(rememberedOrganization);
  assert.notEqual(
    refreshed,
    startup,
    'Same organization with a new generation must recreate the callback',
  );
  assert.equal(render(rememberedOrganization), refreshed);
  await assert.rejects(
    startup(detail.id),
    (error) => error instanceof app.context.ApiResourceCancelledError,
  );
  assert.equal(
    app.requests.length,
    0,
    'Startup callback must refuse GET after generation advances',
  );
  const result = refreshed(detail.id);
  assert.equal(app.requests.length, 1);
  assert.equal(app.requests[0].method, 'apiGet');
  assert.equal(app.requests[0].url, '/api/boxes/901/');
  assert.equal(app.requests[0].generation, 1);
  app.requests[0].resolve(detail);
  assert.equal(await result, detail);
});

function scrubberControlsHarness(initialProps) {
  const scrubber = loadModule('../src/utils/chartScrubber.ts', {
    './chartWindow': chartWindow,
  });
  const source = readFileSync(
    new URL('../src/components/ChartWindowControls.tsx', import.meta.url),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { ...compilerOptions, jsx: ts.JsxEmit.ReactJSX },
  });
  const refs = [];
  let cursor = 0;
  let tree;
  let props = initialProps;
  const captures = new Set();
  const range = scrubber.buildScrubberRange(
    props.extentStart,
    props.extentEnd,
    props.startDate,
    props.endDate,
  );
  // One pixel per calendar day makes pointer deltas deterministic; production math is unchanged.
  const dom = {
    getBoundingClientRect: () => ({
      left: 0,
      width: range.extentEnd - range.extentStart,
    }),
    setPointerCapture: (id) => captures.add(id),
    hasPointerCapture: (id) => captures.has(id),
    releasePointerCapture: (id) => captures.delete(id),
  };
  const text = {
    commonDisplayedPeriod: 'Displayed period',
    chartPeriodTo: 'to',
    chartMovePeriod: 'Move period',
    chartStartPeriod: 'Start period',
    chartEndPeriod: 'End period',
    chartTotalPeriod: 'Total period',
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const dependencies = {
    react: {
      useRef(initial) {
        const index = cursor++;
        refs[index] ??= { current: initial };
        return refs[index];
      },
      useState: (initial) => [initial, () => {}],
    },
    './ChartWindowControls.module.css': {
      default: {
        track: 'chart-scrubber-track',
        thumb: 'chart-scrubber-thumb',
        start: 'is-start',
      },
    },
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: Symbol('Fragment') },
    '../i18n': {
      translations: { en: text, fr: text },
      getLanguageLocale: (language) =>
        ({ fr: 'fr-FR', en: 'en-GB', ja: 'ja-JP' })[language],
    },
    '../utils/chartScrubber': scrubber,
  };
  const exports = {};
  vm.runInNewContext(
    outputText,
    {
      exports,
      Date,
      Intl,
      require(name) {
        assert.ok(
          Object.hasOwn(dependencies, name),
          `Unexpected controls dependency: ${name}`,
        );
        return dependencies[name];
      },
    },
    { filename: 'ChartWindowControls.tsx' },
  );
  function find(className) {
    function visit(node) {
      if (Array.isArray(node)) return node.flatMap(visit);
      if (!node || typeof node !== 'object' || !node.props) return [];
      return [
        ...(node.props.className === className ? [node] : []),
        ...visit(node.props.children),
      ];
    }
    const nodes = visit(tree);
    assert.equal(nodes.length, 1, `Expected one actual JSX node: ${className}`);
    return nodes[0];
  }
  function render(nextProps = props) {
    props = nextProps;
    cursor = 0;
    tree = exports.default(props);
    find('chart-scrubber-track').props.ref.current = dom;
  }
  function pointer(handler, clientX) {
    const node = find('chart-scrubber-thumb is-start');
    node.props[handler]({
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      isPrimary: true,
      clientX,
      currentTarget: dom,
      target: dom,
      stopPropagation() {},
    });
  }
  render();
  return { render, pointer, captures };
}

for (const outcome of ['success', 'failure']) {
  test(`actual controls narrowing to the loaded range cancels the initial full load before late ${outcome}`, async () => {
    const recent = componentMeasurements.filter(
      (point) => point.measured_on >= serverRange.startDate,
    );
    const view = miniChartHarness(componentBox(recent));
    try {
      assert.equal(
        view.controls.notifyUnchanged,
        true,
        'Overview must opt into unchanged notifications',
      );
      assert.equal(view.requests.length, 1);
      assert.equal(view.find((node) => node.props.role === 'status').length, 1);
      const controls = scrubberControlsHarness(view.controls);
      // One pixel per day: 743 days moves the start thumb from the earliest reading to the loaded start.
      controls.pointer('onPointerDown', 0);
      controls.pointer('onPointerMove', 743);
      view.render();
      controls.render(view.controls);
      assert.equal(
        view.selections.length,
        2,
        'Mount selection plus one drag selection',
      );
      assert.equal(view.selections[1].startDate, serverRange.startDate);
      assert.equal(view.selections[1].endDate, serverRange.endDate);
      assertComponentRange(view, serverRange);
      assert.equal(view.find((node) => node.props.role === 'status').length, 0);
      controls.pointer('onPointerUp', 743);
      assert.equal(controls.captures.size, 0);
      if (outcome === 'success') {
        await view.settle(view.requests[0], {
          id: 902,
          biological_measurements: [...componentMeasurements].reverse(),
          locations: componentLocations,
        });
      } else {
        view.requests[0].reject(
          new Error('Synthetic cancelled scrubber load failure'),
        );
        await new Promise((resolve) => setImmediate(resolve));
        view.render();
      }
      assertComponentRange(view, serverRange);
      assert.deepEqual(plain(view.chart.measurements), chartPoints(recent));
      assert.equal(
        view.find(
          (node) => node.props.role === 'status' || node.props.role === 'alert',
        ).length,
        0,
      );
      assert.equal(view.selections.length, 2);
    } finally {
      view.unmount();
    }
  });
}

test('actual controls default notifyUnchanged=false suppresses unchanged pointer emissions', () => {
  const emitted = [];
  const controls = scrubberControlsHarness({
    language: 'en',
    extentStart: '2024-02-19',
    extentEnd: serverRange.endDate,
    ...serverRange,
    onChange: (startDate, endDate) => emitted.push({ startDate, endDate }),
  });
  controls.pointer('onPointerDown', 100);
  controls.pointer('onPointerMove', 100);
  controls.pointer('onPointerMove', 100);
  assert.equal(
    emitted.length,
    0,
    'Default callers do not receive unchanged range events',
  );
  controls.pointer('onPointerMove', 0);
  assert.equal(emitted.length, 1, 'Changed range still emits');
  assert.ok(emitted[0].startDate < serverRange.startDate);
  controls.pointer('onPointerMove', 100);
  assert.equal(
    emitted.length,
    1,
    'Returning to committed dates remains suppressed without opt-in',
  );
  controls.pointer('onPointerUp', 100);
  assert.equal(controls.captures.size, 0);
});

const continuityLocations = [
  {
    id: 31,
    thermal_zone: { id: 31, name: 'Synthetic previous zone' },
    starts_at: '2024-02-01T12:00:00Z',
    ends_at: null,
    end_date_unknown: true,
    notes: '',
  },
  {
    id: 33,
    thermal_zone: { id: 33, name: 'Synthetic current zone' },
    starts_at: '2026-08-14T12:00:00Z',
    ends_at: null,
    end_date_unknown: false,
    notes: '',
  },
];
const continuityMeasurements = [
  ['2024-02-19', 8, 3],
  ['2026-07-02', 90, 40],
  ['2026-07-03', 0, 0],
  ['2026-07-10', 17, 0],
  ['2026-08-13', 0, 9],
  ['2026-08-14', 31, 12],
  ['2026-09-10', 110, 70],
  ['2026-10-03', 4, 0],
].map(([date, polyps, ephyrae], index) => ({
  ...measurements[index],
  measured_on: date,
  polyp_count: polyps,
  ephyrae_count: ephyrae,
  created_at: `${date}T12:00:00Z`,
}));
const continuityRecent = continuityMeasurements.filter(
  (point) => point.measured_on >= recentRange.startDate,
);
const continuityFullRange = {
  startDate: '2024-02-19',
  endDate: recentRange.endDate,
};
function continuityBox(locationHistory = continuityLocations) {
  return {
    id: 903,
    history_start_date: recentRange.startDate,
    history_end_date: recentRange.endDate,
    earliest_biological_measurement_on: continuityFullRange.startDate,
    measurements: plain(normalizeOverviewMeasurements(continuityRecent)),
    locations: locationHistory,
  };
}
function continuityDetail(locationHistory = continuityLocations) {
  return {
    id: 903,
    biological_measurements: [...continuityMeasurements].reverse(),
    locations: locationHistory,
  };
}
const continuityText = (key) => (key === 'movementEvent' ? 'Transfert' : key);
function chartGeometry(view) {
  const props = view.chart;
  return trendChart.buildGeometry(
    props.measurements,
    props.locations,
    props.events ?? [],
    props.startDate,
    props.endDate,
    props.compact,
  );
}
function graphSnapshot(view) {
  const geometry = chartGeometry(view);
  return plain({
    start: geometry.start,
    end: geometry.end,
    bands: geometry.locationBands,
    events: geometry.eventPoints,
    measurements: geometry.plottedMeasurements,
    segments: geometry.measurementSegments,
    hitAreas: geometry.hitAreas,
    paths: geometry.measurementSegments.map((segment) => ({
      polyps: geometry.countLine((point) => point.polypCount)(segment),
      ephyrae: geometry.countLine((point) => point.ephyraeCount)(segment),
    })),
  });
}
function jsxNodes(tree, predicate) {
  if (Array.isArray(tree))
    return tree.flatMap((node) => jsxNodes(node, predicate));
  if (!tree || typeof tree !== 'object' || !tree.props) return [];
  return [
    ...(predicate(tree) ? [tree] : []),
    ...jsxNodes(tree.props.children, predicate),
  ];
}
function assertDetailGet(app, count) {
  assert.equal(app.requests.length, count);
  for (const request of app.requests) {
    assert.equal(request.method, 'apiGet');
    assert.equal(request.url, '/api/boxes/903/');
  }
}
function assertRecentBiology(view) {
  const geometry = chartGeometry(view);
  assert.deepEqual(
    plain(geometry.plottedMeasurements),
    chartPoints(continuityRecent),
  );
  assert.equal(
    geometry.plottedMeasurements.length,
    6,
    'Every recent reading, including both boundary days, is eligible',
  );
  assert.deepEqual(
    plain(geometry.measurementSegments.flat()),
    chartPoints(continuityRecent),
  );
  const zero = geometry.plottedMeasurements[0];
  assert.equal(zero.polypCount, 0);
  assert.equal(zero.ephyraeCount, 0);
  assert.equal(
    geometry.yCount(zero.polypCount),
    geometry.countHeight - geometry.padding.bottom,
  );
  assert.equal(
    geometry.yCount(zero.ephyraeCount),
    geometry.countHeight - geometry.padding.bottom,
  );
  for (const segment of geometry.measurementSegments) {
    for (const field of ['polypCount', 'ephyraeCount']) {
      const path = geometry.countLine((point) => point[field])(segment);
      assert.ok(
        path.startsWith('M'),
        'Real D3 must produce a path for each biological series',
      );
      assert.doesNotMatch(path, /NaN|Infinity/);
    }
  }
}

test('actual overview geometry has complete previous/current context before GET and is identical after full-history round trip', async () => {
  const app = appHarness();
  const view = miniChartHarness(
    continuityBox(),
    overviewCallback(app),
    continuityText,
  );
  view.select(recentRange); // narrow to the loaded period; the full load stays pending
  try {
    const first = graphSnapshot(view);
    assert.deepEqual(
      { startDate: first.start, endDate: first.end },
      recentRange,
    );
    assert.deepEqual(
      first.bands.map(({ id, name, startDate, endDate }) => ({
        id,
        name,
        startDate,
        endDate,
      })),
      [
        {
          id: 31,
          name: 'Synthetic previous zone',
          startDate: '2026-07-03',
          endDate: '2026-08-14',
        },
        {
          id: 33,
          name: 'Synthetic current zone',
          startDate: '2026-08-14',
          endDate: '2026-10-03',
        },
      ],
    );
    assert.equal(first.events.length, 1);
    assert.deepEqual(first.events[0].event, {
      id: 'zone-transition-31-33',
      date: '2026-08-14',
      instant: '2026-08-14T12:00:00Z',
      detail: 'Synthetic previous zone -> Synthetic current zone',
      kind: 'location_change',
      title: '',
    });
    assert.equal(
      first.events[0].x,
      chartGeometry(view).xPosition('2026-08-14'),
    );
    const rendered = trendChart.default(view.chart);
    const transfers = jsxNodes(
      rendered,
      (node) => node.props.className === 'bio-trend-event-label',
    );
    assert.equal(
      transfers.length,
      0,
      'period attribution is retained without noisy derived markers',
    );
    assertRecentBiology(view);
    assertDetailGet(app, 1);
    const initialLocations = plain(view.chart.locations);
    const initialMeasurements = plain(view.chart.measurements);
    const withinLoaded = { startDate: '2026-08-01', endDate: '2026-09-01' };
    const slider = scrubberControlsHarness(view.controls);
    slider.pointer('onPointerDown', 100);
    slider.pointer('onPointerMove', 120);
    slider.pointer('onPointerUp', 120);
    view.render();
    assert.equal(view.chart.startDate, '2026-07-23');
    assertDetailGet(app, 1);
    view.select(withinLoaded);
    assert.deepEqual(
      plain(view.chart.locations),
      initialLocations,
      'Loaded-window slider never enriches location context',
    );
    assert.deepEqual(plain(view.chart.measurements), initialMeasurements);
    assert.equal(chartGeometry(view).eventPoints[0].event.date, '2026-08-14');
    assertDetailGet(app, 1);
    view.select(recentRange);
    assert.deepEqual(graphSnapshot(view), first);
    view.select(continuityFullRange);
    assertDetailGet(app, 1);
    assert.deepEqual(
      graphSnapshot(view),
      first,
      'Pending extension keeps the committed graph',
    );
    await view.settle(app.requests[0], continuityDetail());
    assert.equal(view.chart.startDate, continuityFullRange.startDate);
    assert.deepEqual(
      plain(chartGeometry(view).plottedMeasurements),
      chartPoints(continuityMeasurements),
    );
    assert.deepEqual(
      plain(view.chart.locations),
      initialLocations,
      'Detail returns the same complete location history',
    );
    view.select(recentRange);
    assertDetailGet(app, 1);
    assertRecentBiology(view);
    assert.deepEqual(
      graphSnapshot(view),
      first,
      'Bands, generated events, eligible readings and D3 paths are unchanged',
    );
  } finally {
    view.unmount();
  }
});

test('actual overview geometry resolves unknown end through a known ended predecessor without extending across a gap', async () => {
  const chain = [
    continuityLocations[0],
    {
      id: 32,
      thermal_zone: { id: 32, name: 'Synthetic ended zone' },
      starts_at: '2025-01-01T12:00:00Z',
      ends_at: '2026-06-01T12:00:00Z',
      end_date_unknown: false,
      notes: '',
    },
    continuityLocations[1],
  ];
  const app = appHarness();
  const view = miniChartHarness(
    continuityBox(chain),
    overviewCallback(app),
    continuityText,
  );
  view.select(recentRange); // narrow to the loaded period; the full load stays pending
  try {
    const first = graphSnapshot(view);
    assert.deepEqual(
      first.bands.map(({ id, startDate, endDate }) => ({
        id,
        startDate,
        endDate,
      })),
      [{ id: 33, startDate: '2026-08-14', endDate: '2026-10-03' }],
    );
    assert.deepEqual(
      first.events,
      [],
      'No invented transfer from the unknown period across the known end and gap',
    );
    assert.equal(
      jsxNodes(
        trendChart.default(view.chart),
        (node) => node.props.className === 'bio-trend-event-label',
      ).length,
      0,
    );
    assertRecentBiology(view);
    assertDetailGet(app, 1);
    view.select(continuityFullRange);
    assertDetailGet(app, 1);
    await view.settle(app.requests[0], continuityDetail(chain));
    const full = graphSnapshot(view);
    assert.deepEqual(
      full.bands.map(({ id, endDate }) => ({ id, endDate })),
      [
        { id: 31, endDate: '2025-01-01' },
        { id: 32, endDate: '2026-06-01' },
        { id: 33, endDate: '2026-10-03' },
      ],
    );
    assert.deepEqual(
      full.events.map(({ event }) => event.date),
      ['2025-01-01'],
      'Only the contiguous old transition is generated',
    );
    view.select(recentRange);
    assertDetailGet(app, 1);
    assert.deepEqual(graphSnapshot(view), first);
  } finally {
    view.unmount();
  }
});

test('actual history loading is an sr-only status; rejection renders error and retry GET without changing committed geometry', async () => {
  const app = appHarness();
  const view = miniChartHarness(
    continuityBox(),
    overviewCallback(app),
    continuityText,
  );
  view.select(recentRange); // narrow to the loaded period; the full load stays pending
  const assertLoading = () => {
    const statuses = view.find((node) => node.props.role === 'status');
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].type, 'p');
    assert.equal(statuses[0].props.className, 'sr-only');
    assert.equal(statuses[0].props.children, 'overviewHistoryLoading');
    assert.equal(statuses[0].props['aria-hidden'], undefined);
    assert.equal(view.find((node) => node.props.role === 'alert').length, 0);
  };
  try {
    const first = graphSnapshot(view);
    assert.equal(
      view.find(
        (node) => node.props.role === 'status' || node.props.role === 'alert',
      ).length,
      0,
    );
    view.select(continuityFullRange);
    assertDetailGet(app, 1);
    assertLoading();
    assert.deepEqual(graphSnapshot(view), first);
    app.requests[0].reject(new Error('Synthetic detail GET failure'));
    await new Promise((resolve) => setImmediate(resolve));
    view.render();
    assert.equal(view.find((node) => node.props.role === 'status').length, 0);
    const alerts = view.find((node) => node.props.role === 'alert');
    assert.equal(alerts.length, 1);
    const errors = jsxNodes(alerts[0], (node) => node.type === 'p');
    assert.equal(errors.length, 1);
    assert.equal(errors[0].props.children, 'overviewHistoryFailed');
    const retries = jsxNodes(alerts[0], (node) => node.type === 'button');
    assert.equal(retries.length, 1);
    assert.equal(retries[0].props.children, 'overviewHistoryRetry');
    assert.equal(retries[0].props.type, 'button');
    assert.notEqual(retries[0].props.disabled, true);
    assert.notEqual(retries[0].props.className, 'sr-only');
    assert.deepEqual(graphSnapshot(view), first);
    retries[0].props.onClick();
    view.render();
    assertDetailGet(app, 2);
    assertLoading();
    assert.deepEqual(
      graphSnapshot(view),
      first,
      'Retry also leaves the committed graph untouched while pending',
    );
    await view.settle(app.requests[1], continuityDetail());
    assert.equal(
      view.find(
        (node) => node.props.role === 'status' || node.props.role === 'alert',
      ).length,
      0,
    );
    assert.equal(
      view.chart.startDate,
      continuityFullRange.startDate,
      'Successful retry commits the requested older window',
    );
    assert.deepEqual(
      plain(chartGeometry(view).plottedMeasurements),
      chartPoints(continuityMeasurements),
    );
    view.select(recentRange);
    assertDetailGet(app, 2);
    assert.deepEqual(graphSnapshot(view), first);
  } finally {
    view.unmount();
  }
});

test('shared primitives sr-only contract is global and remains accessible at every responsive breakpoint', () => {
  const indexUrl = new URL('../src/styles/index.css', import.meta.url);
  const indexCss = readFileSync(indexUrl, 'utf8');
  assert.match(
    indexCss,
    /@import ["']\.\/components\/primitives\.css["'] layer\(components\)/,
  );
  const occurrences = [];
  for (const match of indexCss.matchAll(/@import\s+['"]([^'"]+)['"]/g)) {
    const css = readFileSync(new URL(match[1], indexUrl), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    for (const rule of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/\.sr-only\b/.test(rule[1])) continue;
      occurrences.push(match[1]);
      assert.equal(rule[1].trim(), '.sr-only');
      const prefix = css.slice(0, rule.index);
      assert.equal(
        (prefix.match(/\{/g) ?? []).length,
        (prefix.match(/\}/g) ?? []).length,
        'sr-only must be unconditional, not inside a viewport or pointer media query',
      );
      const declarations = Object.fromEntries(
        rule[2]
          .trim()
          .split(';')
          .filter((value) => value.trim())
          .map((value) => {
            const colon = value.indexOf(':');
            return [
              value.slice(0, colon).trim(),
              value.slice(colon + 1).trim(),
            ];
          }),
      );
      for (const [property, value] of Object.entries({
        position: 'absolute',
        width: '1px',
        height: '1px',
        padding: '0',
        overflow: 'hidden',
        clip: 'rect(0, 0, 0, 0)',
        'white-space': 'nowrap',
        border: '0',
      }))
        assert.equal(declarations[property], `${value} !important`, property);
      assert.equal(
        declarations.display,
        undefined,
        'Do not remove the live region from the accessibility tree',
      );
      assert.equal(declarations.visibility, undefined);
    }
  }
  assert.deepEqual(
    occurrences,
    ['./components/primitives.css'],
    'No page, phone, tablet or print override of sr-only',
  );
});
