import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as scales from 'd3-scale';
import * as shapes from 'd3-shape';
import { resourceClient } from './resource-test-harness.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
function compile(source, dependencies = {}, globals = {}) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    Date,
    Number,
    Map,
    URLSearchParams,
    Promise,
    Error,
    ...globals,
    require(name) {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}
const plain = (value) => JSON.parse(JSON.stringify(value));

// ISO week N of 2026 starts on Monday 2025-12-29 + 7 * (N - 1) days.
const weekBounds = (number) => {
  const start = new Date(
    Date.UTC(2025, 11, 29) + (number - 1) * 7 * 86_400_000,
  );
  const end = new Date(start.getTime() + 6 * 86_400_000);
  return [start.toISOString().slice(0, 10), end.toISOString().slice(0, 10)];
};

// Server setpoint week, clipped to its covered run like the real endpoint.
const setpoint = (zoneId, isoWeek, start, end, value = '15.0') => ({
  id: `zone_setpoint:${zoneId}:${start}`,
  source_kind: 'zone_setpoint',
  temperature_c: value,
  iso_year: 2026,
  iso_week: isoWeek,
  interval_start: start,
  interval_end: end,
  zone_id: zoneId,
  zone_name: `Zone ${zoneId}`,
});

const reading = (isoWeek, value) => {
  const [start, end] = weekBounds(isoWeek);
  return {
    id: isoWeek,
    key: `historical_weekly:${isoWeek}`,
    source_kind: 'historical_weekly',
    temperature_c: value,
    iso_year: 2026,
    iso_week: isoWeek,
    interval_start: start,
    interval_end: end,
    evidence_count: 1,
    box_id: 7,
    biological_measurement_id: 100 + isoWeek,
  };
};

const json = (body) => ({
  ok: true,
  headers: new Headers({ 'Content-Type': 'application/json' }),
  json: async () => body,
});

function utilities(fetch) {
  const client = resourceClient({ fetch });
  return compile(read('../src/utils/setpointTemperature.ts'), {
    '../api/client': client,
  });
}

const utility = (name, dependencies = {}) =>
  compile(read(`../src/utils/${name}.ts`), dependencies);
const environmentFormat = utility('environmentFormat');
const chart = compile(read('../src/components/BiologicalTrendChart.tsx'), {
  'react/jsx-runtime': {},
  react: {},
  'react-dom': { createPortal: (node) => node },
  'd3-scale': scales,
  'd3-shape': shapes,
  '../utils/userIdentity': utility('userIdentity'),
  '../utils/dateFormat': utility('dateFormat'),
  '../utils/chartBiology': utility('chartBiology', {
    './environmentFormat': environmentFormat,
  }),
  '../utils/chartLocations': utility('chartLocations'),
  './BiologicalTrendChart.module.css': { default: { root: 'root' } },
  './ProbeSeriesPalette.module.css': { default: { root: 'palette-root' } },
  '../utils/temperatureGeometry': utility('temperatureGeometry'),
  '../utils/environmentFormat': environmentFormat,
});

const weeklyPoint = (isoWeek, value) => {
  const [start, end] = weekBounds(isoWeek);
  const first = Date.parse(`${start}T00:00:00Z`);
  const last = Date.parse(`${end}T00:00:00Z`);
  return {
    date: new Date(
      first + Math.floor((last - first) / 2 / 86_400_000) * 86_400_000,
    )
      .toISOString()
      .slice(0, 10),
    average_temperature_c: Number(value),
    week: {
      id: isoWeek,
      year: 2026,
      number: isoWeek,
      start,
      end,
      valueText: value,
    },
  };
};

const setpointPoint = (week) =>
  utilities(async () => json({ results: [] })).toSetpointTrendTemperature(week);

test('the setpoint loader reads the box endpoint and publishes its exact results', async () => {
  const week = setpoint(3, 9, '2026-02-23', '2026-02-28', '15.0');
  const requests = [];
  const { loadTemperatureSetpoints } = utilities(async (url, options) => {
    requests.push({ url, options });
    return json({ results: [week] });
  });
  const controller = new AbortController();
  const points = await loadTemperatureSetpoints(7, controller.signal);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/boxes/7/temperature-setpoints/');
  assert.equal(requests[0].options.cache, 'no-store');
  assert.deepEqual(points, [week]);
  controller.abort();
  await assert.rejects(loadTemperatureSetpoints(7, controller.signal));
});

test('a setpoint week keeps its exact text, a real zero and its clipped run', () => {
  const { toSetpointTrendTemperature } = utilities(async () =>
    json({ results: [] }),
  );
  const point = toSetpointTrendTemperature(
    setpoint(3, 9, '2026-02-23', '2026-02-28', '15.0'),
  );
  assert.equal(point.source_kind, 'zone_setpoint');
  assert.equal(point.average_temperature_c, 15);
  assert.equal(point.week.id, 'zone_setpoint:3:2026-02-23');
  assert.equal(point.week.valueText, '15.0');
  assert.deepEqual(
    [point.week.start, point.week.end, point.date],
    ['2026-02-23', '2026-02-28', '2026-02-25'],
  );
  assert.equal(point.zone_id, 3);
  const zero = toSetpointTrendTemperature(
    setpoint(3, 9, '2026-02-23', '2026-02-28', '0.0'),
  );
  assert.equal(zero.average_temperature_c, 0);
  assert.equal(zero.week.valueText, '0.0');
  // Invalid or missing values are dropped, never coerced to zero.
  for (const bad of ['', ' ', 'missing', null]) {
    assert.equal(
      toSetpointTrendTemperature(
        setpoint(3, 9, '2026-02-23', '2026-02-28', bad),
      ),
      null,
    );
  }
});

test('the fill draws one continuous line from history to the first probe data', () => {
  const [w7s, w7e] = weekBounds(7);
  const [w8s, w8e] = weekBounds(8);
  const temperatures = [
    weeklyPoint(6, '15.0'),
    setpointPoint(setpoint(3, 7, w7s, w7e)),
    setpointPoint(setpoint(3, 8, w8s, w8e)),
    setpointPoint(setpoint(3, 9, '2026-02-23', '2026-02-28')),
    {
      date: '2026-03-01',
      average_temperature_c: 14.2,
      zone_id: 3,
      zone_name: 'Zone 3',
    },
    {
      date: '2026-03-02',
      average_temperature_c: 14.4,
      zone_id: 3,
      zone_name: 'Zone 3',
    },
  ];
  const connections = chart.buildTemperatureConnections(temperatures);
  assert.equal(connections.length, 5);
  assert.deepEqual(
    connections.map(({ from, to }) => [from.date, to.date]),
    [
      ['2026-02-05', '2026-02-12'],
      ['2026-02-12', '2026-02-19'],
      ['2026-02-19', '2026-02-25'],
      ['2026-02-25', '2026-03-01'],
      ['2026-03-01', '2026-03-02'],
    ],
  );
  assert.ok(
    connections.every(
      (connection) => connection.stepDate == null && connection.stepX == null,
    ),
    'one location keeps history, fill and the first probe days one solid step line',
  );
  const geometry = chart.buildGeometry(
    [],
    [],
    [],
    '2026-01-01',
    '2026-03-31',
    false,
    undefined,
    [],
    temperatures,
  );
  assert.equal(geometry.plottedTemperatures.length, 6);
});

test('a manual entry splits the fill on its own day', () => {
  const manual = {
    date: '2026-02-15',
    average_temperature_c: 13.8,
    zone_id: 3,
    zone_name: 'Zone 3',
  };
  const temperatures = [
    setpointPoint(setpoint(3, 7, '2026-02-09', '2026-02-14')),
    manual,
    setpointPoint(setpoint(3, 8, '2026-02-16', '2026-02-22')),
  ];
  const connections = chart.buildTemperatureConnections(temperatures);
  assert.equal(connections.length, 2);
  assert.ok(
    connections.every(
      (connection) => connection.stepDate == null && connection.stepX == null,
    ),
    'the manual day joins the fill like a daily reading, never as evidence',
  );
  assert.deepEqual(
    connections.map(({ from, to }) => [from.date, to.date]),
    [
      ['2026-02-11', '2026-02-15'],
      ['2026-02-15', '2026-02-19'],
    ],
  );
});

test('setpoint weeks of different locations step at the movement date', () => {
  const [w7s, w7e] = weekBounds(7);
  const [w8s, w8e] = weekBounds(8);
  const move = '2026-02-12T10:00:00Z';
  const locations = [
    { id: 1, name: 'Zone 3', startsAt: '2026-02-01', endsAt: move },
    { id: 2, name: 'Zone 4', startsAt: move, endsAt: null },
  ];
  const points = [
    setpointPoint(setpoint(3, 7, w7s, w7e)),
    setpointPoint(setpoint(4, 8, w8s, w8e)),
  ];
  const connections = chart.buildTemperatureConnections(
    points,
    new Map(),
    locations,
  );
  assert.equal(connections.length, 1);
  assert.equal(
    connections[0].stepDate,
    move,
    'the vertical rises exactly at the movement marker, never a diagonal',
  );
  // Without recorded move dates the step still never implies one location.
  const bare = chart.buildTemperatureConnections(points);
  assert.equal(bare[0].stepDate, points[1].date);
});

test('setpoint weeks never change the polyp and ephyra series', () => {
  const measurements = [
    {
      id: 1,
      date: '2026-02-10',
      polypCount: 40,
      ephyraeCount: 0,
      enteredBy: 'Lab',
    },
    {
      id: 2,
      date: '2026-02-24',
      polypCount: 45,
      ephyraeCount: 2,
      enteredBy: 'Lab',
    },
  ];
  const [w7s, w7e] = weekBounds(7);
  const [w8s, w8e] = weekBounds(8);
  const setpoints = [
    setpointPoint(setpoint(3, 7, w7s, w7e)),
    setpointPoint(setpoint(3, 8, w8s, w8e)),
  ];
  const without = chart.buildGeometry(
    measurements,
    [],
    [],
    '2026-01-01',
    '2026-03-31',
    false,
    undefined,
    [],
    [],
  );
  const withFill = chart.buildGeometry(
    measurements,
    [],
    [],
    '2026-01-01',
    '2026-03-31',
    false,
    undefined,
    [],
    setpoints,
  );
  assert.deepEqual(
    plain(without.plottedMeasurements),
    plain(withFill.plottedMeasurements),
  );
  assert.equal(withFill.maxCount, without.maxCount);
  assert.deepEqual(
    without.countLine((point) => point.polypCount)(without.plottedMeasurements),
    withFill.countLine((point) => point.polypCount)(
      withFill.plottedMeasurements,
    ),
  );
  assert.deepEqual(
    without.countLine((point) => point.ephyraeCount)(
      without.plottedMeasurements,
    ),
    withFill.countLine((point) => point.ephyraeCount)(
      withFill.plottedMeasurements,
    ),
  );
  assert.equal(
    withFill.plottedTemperatures.length,
    setpoints.length,
    'only the temperature series carries the fill',
  );
});

function TrendChart() {}

function trackingChart({ setpointPoints, setpointFailed }) {
  const jsx = (type, props) => ({ type, props });
  const daily = { date: '2026-01-08', average_temperature_c: 0, zone_id: 7 };
  const historical = compile(
    read('../src/utils/historicalTemperature.ts'),
    {
      '../api/client': resourceClient({
        fetch: async () => json({ results: [] }),
      }),
      './temperatureHistory': compile(
        read('../src/utils/temperatureHistory.ts'),
        {
          '../api/client': resourceClient({
            fetch: async () => json({ results: [] }),
          }),
        },
      ),
    },
    { AbortController },
  );
  const setpoints = compile(read('../src/utils/setpointTemperature.ts'), {
    '../api/client': resourceClient({
      fetch: async () =>
        json({
          results: setpointFailed ? [] : setpointPoints,
        }),
    }),
  });
  const component = compile(read('../src/components/BoxTrackingChart.tsx'), {
    react: {
      useMemo: (fn) => fn(),
      useState: (value) => [value, () => {}],
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    '../i18n': { createTranslator: () => (key) => key },
    '../utils/chartWindow': compile(read('../src/utils/chartWindow.ts')),
    '../utils/biologicalTimeline': compile(
      read('../src/utils/biologicalTimeline.ts'),
    ),
    './BiologicalTrendChart': { ...chart, default: TrendChart },
    './ChartWindowControls': { default: () => null },
    '../hooks/useTemperatureHistory': {
      useTemperatureHistory: () => ({
        points: [daily],
        failed: false,
        loading: false,
      }),
    },
    '../hooks/useHistoricalTemperatures': {
      useHistoricalTemperatures: () => ({
        points: [reading(2, '15.250')],
        failed: false,
        loading: false,
      }),
    },
    '../utils/historicalTemperature': historical,
    '../hooks/useTemperatureSetpoints': {
      useTemperatureSetpoints: () => ({
        points: setpointFailed ? [] : setpointPoints,
        failed: setpointFailed,
        loading: false,
        retry() {},
      }),
    },
    '../utils/setpointTemperature': setpoints,
    '../hooks/useBoxHistory': {
      useBoxHistory: () => ({
        events: [],
        candidates: [],
        assessments: [],
        loading: false,
        failed: false,
        retry() {},
      }),
    },
    '../utils/boxHistory': compile(read('../src/utils/boxHistory.ts')),
    './BoxHistoryStatus': { default: () => null },
    './BoxTrackingChart.module.css': { default: { root: 'tracking' } },
    './TemperatureHistoryStatus': { default: () => null },
    './HistoricalTemperatureStatus': { default: () => null },
  }).default;
  const tree = component({
    compact: false,
    boxId: 7,
    measurements: [],
    locations: [],
    events: [],
    language: 'en',
    labels: {
      chartTitle: 'Chart',
      chartEmpty: 'Empty',
      polyps: 'Polyps',
      ephyraeFull: 'Ephyrae',
    },
  });
  function find(node) {
    if (!node || typeof node !== 'object') return null;
    if (node.type === TrendChart) return node.props;
    for (const child of [node.props?.children].flat(Infinity)) {
      const result = find(child);
      if (result) return result;
    }
    return null;
  }
  return find(tree);
}

test('the box chart forwards daily, weekly and setpoint series together', () => {
  const week = setpoint(7, 2, '2026-01-05', '2026-01-11');
  const props = trackingChart({ setpointPoints: [week] });
  assert.ok(props);
  assert.equal(props.temperatures.length, 3);
  assert.equal(props.temperatures[0].average_temperature_c, 0);
  assert.equal(props.temperatures[1].week.valueText, '15.250');
  assert.equal(props.temperatures[2].week.valueText, '15.0');
  assert.equal(props.temperatures[2].source_kind, 'zone_setpoint');
});

test('a failed setpoint load never removes the measured series', () => {
  const week = setpoint(7, 2, '2026-01-05', '2026-01-11');
  const props = trackingChart({ setpointPoints: [week], setpointFailed: true });
  assert.ok(props);
  assert.equal(props.temperatures.length, 2);
  assert.ok(
    props.temperatures.every((point) => point.source_kind !== 'zone_setpoint'),
  );
});
