import { resolveStyleValues } from './resolve-style-values.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import postcss from 'postcss';
import ts from 'typescript';
import * as scales from 'd3-scale';
import * as shapes from 'd3-shape';
import { loadI18n } from './i18n-runtime-test-helper.mjs';
import { globalSelectorText } from './css-module-text.mjs';

const chartSource = readFileSync(
  new URL('../src/components/BiologicalTrendChart.tsx', import.meta.url),
  'utf8',
);
const css = globalSelectorText(
  readFileSync(
    new URL(
      '../src/components/BiologicalTrendChart.module.css',
      import.meta.url,
    ),
    'utf8',
  ),
);
function compile(source, dependencies = {}) {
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
    require(name) {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
  });
  return exports;
}
const utility = (name, dependencies = {}) =>
  compile(
    readFileSync(new URL(`../src/utils/${name}.ts`, import.meta.url), 'utf8'),
    dependencies,
  );
const environmentFormat = utility('environmentFormat');
const chart = compile(chartSource, {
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
const reading = (id, date, polypCount, ephyraeCount) => ({
  id,
  date,
  polypCount,
  ephyraeCount,
});
const readings = [
  reading(1, '2026-01-01', 0, 0),
  reading(2, '2026-01-06', 250, 500),
  reading(3, '2026-06-30', 1200, 1000),
];
const locations = [
  {
    id: 1,
    name: 'A very long laboratory location name',
    startsAt: '2026-01-01',
    endsAt: null,
  },
];
const geometry = (width, compact = false, values = readings) =>
  chart.buildGeometry(
    values,
    locations,
    [],
    '2026-01-01',
    '2026-06-30',
    compact,
    chart.resolveChartLayout(compact, width, true),
  );

// Execute the production component and its effects, retaining hook state between renders.
// DOM refs stay unmounted: this harness tests JSX/handlers, not browser layout or hit testing.
function mountTrendChart(overrides = {}) {
  const slots = [];
  let cursor = 0;
  let dirty = false;
  let pendingEffects = [];
  let props = {
    startDate: '2026-01-01',
    endDate: '2026-01-31',
    measurements: readings,
    temperatures: [
      {
        date: '2026-01-01',
        average_temperature_c: 0,
        zone_id: 7,
        zone_name: 'Cold room',
      },
      {
        date: '2026-01-08',
        average_temperature_c: 22,
        zone_id: 7,
        zone_name: 'Cold room',
      },
      {
        date: '2026-01-22',
        average_temperature_c: 24,
        zone_id: 8,
        zone_name: 'Warm room',
      },
    ],
    selectionScope: 'box-1',
    labels: {
      chartTitle: 'Chart',
      closeDetail: 'Close details',
      empty: 'Empty',
      ephyrae: 'Ephyrae',
      location: 'Location',
      locationChange: 'Location change',
      missingReading: 'Missing',
      movement: 'Move',
      polyps: 'Polyps',
      temperature: 'Temperature',
      temperatureLocale: 'en',
      historicalTemperature: 'Imported temperature',
      temperatureOutsideScale: 'Outside usual 0–40 °C range; axis expanded',
    },
    ...overrides,
  };
  const unchanged = (previous, next) =>
    previous != null &&
    next != null &&
    previous.length === next.length &&
    next.every((value, index) => Object.is(value, previous[index]));
  const memo = (callback, dependencies) => {
    const index = cursor++;
    if (!slots[index] || !unchanged(slots[index].dependencies, dependencies)) {
      slots[index] = { value: callback(), dependencies };
    }
    return slots[index].value;
  };
  const effect = (callback, dependencies) => {
    const index = cursor++;
    const previous = slots[index];
    if (previous && unchanged(previous.dependencies, dependencies)) return;
    slots[index] = { dependencies };
    pendingEffects.push(() => {
      previous?.cleanup?.();
      slots[index].cleanup = callback();
    });
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const component = compile(chartSource, {
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in slots))
          slots[index] = typeof initial === 'function' ? initial() : initial;
        return [
          slots[index],
          (update) => {
            const value =
              typeof update === 'function' ? update(slots[index]) : update;
            if (!Object.is(value, slots[index])) {
              slots[index] = value;
              dirty = true;
            }
          },
        ];
      },
      useMemo: memo,
      useRef: (current) => memo(() => ({ current }), []),
      useId: () => memo(() => 'temperature-test', []),
      useEffect: effect,
      useLayoutEffect: effect,
    },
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
  }).default;
  return {
    render(patch = {}) {
      props = { ...props, ...patch };
      for (let pass = 0; pass < 20; pass++) {
        cursor = 0;
        dirty = false;
        pendingEffects = [];
        const tree = component(props);
        for (const run of pendingEffects) run();
        if (!dirty) return chartNodes(tree);
      }
      assert.fail('Chart effects did not settle');
    },
  };
}

function chartNodes(tree) {
  const nodes = [];
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== 'object') return;
    nodes.push(node);
    visit(node.props?.children);
  }
  visit(tree);
  return nodes;
}
const hasClass = (node, name) =>
  node.props?.className?.split(' ').includes(name);
const temperatureControls = (nodes) =>
  nodes.filter((node) => hasClass(node, 'bio-trend-temperature-point'));
const temperatureLegend = (nodes) =>
  nodes.find(
    (node) =>
      node.type === 'button' &&
      hasClass(node, 'is-temperature') &&
      !hasClass(node, 'bio-trend-event-choice'),
  );
const temperaturePaths = (nodes) =>
  nodes.filter(
    (node) =>
      node.type === 'path' &&
      hasClass(node, 'bio-trend-line') &&
      hasClass(node, 'is-temperature'),
  );
const chartTooltip = (nodes) =>
  nodes.find((node) => hasClass(node, 'bio-trend-tooltip'));
const selectionGuide = (nodes) =>
  nodes.find((node) => hasClass(node, 'bio-trend-selection-guide'));
// Daily temperatures use a curve marker (circle), week-only readings a square.
const temperatureMarker = (point) =>
  chartNodes(point).find(
    (node) =>
      hasClass(node, 'bio-trend-temperature-marker') ||
      (hasClass(node, 'bio-trend-dot') && hasClass(node, 'is-temperature')),
  );
const markerX = (marker) =>
  marker.type === 'circle'
    ? marker.props.cx
    : marker.props.x + marker.props.width / 2;
const markerY = (marker) =>
  marker.type === 'circle'
    ? marker.props.cy
    : marker.props.y + marker.props.height / 2;
const isAlwaysVisibleMarker = (marker) =>
  marker.type === 'rect' ||
  hasClass(marker, 'is-isolated') ||
  hasClass(marker, 'is-zero');
const nodeText = (node) =>
  Array.isArray(node)
    ? node.map(nodeText).join('')
    : node && typeof node === 'object'
      ? nodeText(node.props?.children)
      : node == null || node === false
        ? ''
        : String(node);
// Snapshots come only from the returned production JSX, not a second rendering implementation.
const axisFrame = (nodes) =>
  JSON.stringify(
    nodes
      .filter(
        (node) =>
          node.type === 'svg' ||
          hasClass(node, 'bio-trend-axis') ||
          hasClass(node, 'bio-trend-grid') ||
          hasClass(node, 'bio-trend-value-label'),
      )
      .map(
        ({
          type,
          props: { viewBox, className, x, y, x1, x2, y1, y2, children },
        }) => ({
          type,
          viewBox,
          className,
          x,
          y,
          x1,
          x2,
          y1,
          y2,
          text: type === 'text' ? nodeText(children) : undefined,
        }),
      ),
  );
const biologyGeometry = (nodes) =>
  JSON.stringify(
    nodes
      .filter(
        (node) =>
          (hasClass(node, 'is-polyps') || hasClass(node, 'is-ephyrae')) &&
          (node.type === 'path' || node.type === 'circle'),
      )
      .map(({ type, props: { className, d, cx, cy, r } }) => ({
        type,
        className,
        d,
        cx,
        cy,
        r,
      })),
  );
function keyEvent(key, overrides = {}) {
  return {
    key,
    prevented: false,
    preventDefault() {
      this.prevented = true;
    },
    ...overrides,
  };
}
function clickEvent() {
  return {
    stopped: false,
    stopPropagation() {
      this.stopped = true;
    },
  };
}

test('one temperature toggle hides daily and weekly evidence without changing main chart geometry', () => {
  const weekly = {
    date: '2026-01-08',
    average_temperature_c: 0,
    week: {
      id: 55,
      year: 2026,
      number: 2,
      start: '2026-01-05',
      end: '2026-01-11',
      valueText: '0.000',
    },
  };
  const daily = {
    date: '2026-01-08',
    average_temperature_c: 12,
    zone_id: 7,
    zone_name: 'Zone',
  };
  const view = mountTrendChart({
    temperatures: [weekly, daily],
    labels: {
      chartTitle: 'Chart',
      empty: 'Empty',
      polyps: 'Polyps',
      ephyrae: 'Ephyrae',
      location: 'Location',
      temperature: 'Temperature',
      historicalWeek: 'Week',
      historicalPeriod: 'Measured for the period:',
    },
  });
  let nodes = view.render();
  const axes = axisFrame(nodes),
    biology = biologyGeometry(nodes);
  assert.equal(
    nodes.filter(
      (node) => node.type === 'button' && hasClass(node, 'is-temperature'),
    ).length,
    1,
  );
  assert.equal(temperatureControls(nodes).length, 2);
  assert.equal(
    nodes.filter((node) => hasClass(node, 'bio-trend-week-span')).length,
    0,
    'the week span is gone with the probe-style line',
  );
  assert.equal(
    nodes.filter((node) => node.type === 'rect' && hasClass(node, 'is-weekly'))
      .length,
    0,
    'the weekly square marker is gone',
  );
  assert.equal(
    nodes.filter(
      (node) =>
        node.type === 'circle' &&
        hasClass(node, 'bio-trend-temperature-marker'),
    ).length,
    2,
    'daily and weekly readings keep the same probe-style dot',
  );
  const control = temperatureControls(nodes).find((node) =>
    node.props['aria-label'].startsWith('Week 2, 2026'),
  );
  assert.ok(control.props['aria-label'].includes('Temperature: 0.000'));
  assert.doesNotMatch(control.props['aria-label'], /08\/01\/2026/);
  control.props.onMouseEnter();
  nodes = view.render();
  const tooltipText = nodeText(chartTooltip(nodes));
  assert.ok(
    tooltipText.includes(
      `Measured for the period: ${utility('dateFormat').formatDisplayDate(weekly.week.start)} - ${utility('dateFormat').formatDisplayDate(weekly.week.end)}`,
    ),
  );
  assert.ok(
    !tooltipText.includes(utility('dateFormat').formatDisplayDate(weekly.date)),
    'synthetic marker position is never an observed day',
  );
  assert.doesNotMatch(nodeText(chartTooltip(nodes)), /Exact day unknown/);
  temperatureLegend(nodes).props.onClick();
  nodes = view.render();
  assert.equal(
    temperatureControls(nodes).length,
    0,
    'one toggle hides daily and weekly evidence',
  );
  assert.equal(
    chartTooltip(nodes),
    undefined,
    'hidden weekly evidence cannot retain a popup',
  );
  assert.equal(
    nodes.filter((node) => hasClass(node, 'bio-trend-week-span')).length,
    0,
  );
  assert.equal(temperatureLegend(nodes).props['aria-pressed'], false);
  assert.equal(axisFrame(nodes), axes);
  assert.equal(biologyGeometry(nodes), biology);
  temperatureLegend(nodes).props.onClick();
  nodes = view.render();
  assert.equal(temperatureControls(nodes).length, 2);
  assert.equal(
    nodes.filter(
      (node) =>
        node.type === 'circle' &&
        hasClass(node, 'bio-trend-temperature-marker'),
    ).length,
    2,
    'daily and weekly readings keep the same probe-style dot after the toggle',
  );
  assert.equal(temperatureLegend(nodes).props['aria-pressed'], true);
  assert.equal(axisFrame(nodes), axes);
  assert.equal(biologyGeometry(nodes), biology);
});

test('French and English rendered legends and tooltips omit the removed temperature wording', () => {
  const removed =
    /historique par semaine|historical temperature by week|Température observée, notée|Observed temperature recorded with the counts|Température importée|Imported temperature|Observations comparables|Comparable observations|Transition visuelle incertaine|Uncertain visual transition|Période possible|Possible period/i;
  for (const language of ['fr', 'en']) {
    const catalog = loadI18n().translations[language];
    for (const valueText of ['0.000', '15.250', '-0.50']) {
      const view = mountTrendChart({
        measurements: [],
        temperatures: [
          {
            date: '2026-01-08',
            average_temperature_c: Number(valueText),
            week: {
              id: 55,
              year: 2026,
              number: 2,
              start: '2026-01-05',
              end: '2026-01-11',
              valueText,
            },
          },
        ],
        labels: {
          chartTitle: 'Chart',
          empty: 'Empty',
          polyps: catalog.polyps,
          ephyrae: catalog.ephyraeFull,
          location: 'Location',
          temperature: catalog.temperature,
          historicalWeek: catalog.historicalTemperatureWeek,
          historicalPeriod: catalog.historicalTemperaturePeriod,
        },
      });
      let nodes = view.render();
      assert.doesNotMatch(nodeText(nodes), removed);
      assert.ok(
        nodeText(temperatureLegend(nodes)).includes(
          `${catalog.temperature} (°C)`,
        ),
      );
      assert.equal(
        nodes.filter(
          (node) => node.type === 'button' && hasClass(node, 'is-temperature'),
        ).length,
        1,
      );
      assert.equal(
        catalog.historicalTemperaturePeriod,
        language === 'fr'
          ? 'Mesuré pour la période :'
          : 'Measured for the period:',
      );
      temperatureControls(nodes)[0].props.onMouseEnter();
      nodes = view.render();
      assert.doesNotMatch(nodeText(nodes), removed);
      const popup = nodeText(chartTooltip(nodes));
      assert.ok(popup.includes(`${valueText} °C`));
      assert.ok(popup.includes(`${catalog.historicalTemperatureWeek} 2, 2026`));
      assert.ok(
        popup.includes(
          `${catalog.historicalTemperaturePeriod} ${utility('dateFormat').formatDisplayDate('2026-01-05')} - ${utility('dateFormat').formatDisplayDate('2026-01-11')}`,
        ),
      );
      assert.ok(
        !popup.includes(utility('dateFormat').formatDisplayDate('2026-01-08')),
        'midpoint is not an observed date',
      );
    }
  }
});

test('French and English use the temperature label and retain expanded-axis details without connection legend wording', () => {
  for (const language of ['fr', 'en']) {
    const catalog = loadI18n().translations[language];
    const keys = ['temperature', 'temperatureOutsideScale'];
    for (const key of [
      'temperatureComparableObservations',
      'temperatureUncertainTransition',
      'historicalTemperatureSource',
    ]) {
      assert.equal(key in catalog, false, `${language}: removed ${key}`);
    }
    for (const key of keys) {
      assert.equal(typeof catalog[key], 'string', `${language}: ${key}`);
      assert.ok(catalog[key].trim().length > 0);
      assert.doesNotMatch(catalog[key], /·/);
    }
    assert.equal(
      catalog.temperature,
      language === 'fr' ? 'Température' : 'Temperature',
    );
    assert.doesNotMatch(
      catalog.temperatureOutsideScale,
      /Outside the displayed scale|hors de l['’]échelle affichée/i,
    );
    assert.match(
      catalog.temperatureOutsideScale,
      language === 'fr' ? /(?:élargi|étendu|adapté)/i : /expand/i,
    );
    const view = mountTrendChart({
      temperatures: [
        // Adjacent days, then the adjacent week: every pair is connected.
        { date: '2026-01-03', average_temperature_c: -2, zone_id: 7 },
        { date: '2026-01-04', average_temperature_c: 12, zone_id: 7 },
        {
          date: '2026-01-08',
          average_temperature_c: 43,
          week: {
            id: 2,
            year: 2026,
            number: 2,
            start: '2026-01-05',
            end: '2026-01-11',
            valueText: '43.000',
          },
        },
      ],
      labels: {
        chartTitle: 'Chart',
        empty: 'Empty',
        polyps: catalog.polyps,
        ephyrae: catalog.ephyraeFull,
        location: 'Location',
        temperature: catalog.temperature,
        historicalWeek: catalog.historicalTemperatureWeek,
        historicalPeriod: catalog.historicalTemperaturePeriod,
        dailyTemperature: catalog.temperature,
        temperatureOutsideScale: catalog.temperatureOutsideScale,
      },
    });
    let nodes = view.render();
    const paths = temperaturePaths(nodes);
    assert.equal(paths.length, 2);
    assert.equal(hasClass(paths[0], 'is-uncertain'), false);
    assert.equal(hasClass(paths[1], 'is-uncertain'), false);
    assert.doesNotMatch(
      nodeText(nodes),
      /Observations comparables|Comparable observations|Transition visuelle incertaine|Uncertain visual transition/i,
    );
    assert.equal(
      nodes.filter(
        (node) =>
          node.type === 'span' &&
          hasClass(node, 'is-temperature') &&
          (hasClass(node, 'is-comparable') || hasClass(node, 'is-uncertain')),
      ).length,
      0,
    );
    assert.ok(nodeText(nodes).includes(catalog.temperatureOutsideScale));
    temperatureControls(nodes)[0].props.onMouseEnter();
    nodes = view.render();
    assert.ok(nodeText(chartTooltip(nodes)).includes(catalog.temperature));
    assert.ok(
      nodeText(chartTooltip(nodes)).includes(catalog.temperatureOutsideScale),
    );
    temperatureControls(nodes)[2].props.onMouseEnter();
    nodes = view.render();
    assert.ok(
      nodeText(chartTooltip(nodes)).includes(`${catalog.temperature} (°C)`),
    );
    assert.ok(nodeText(chartTooltip(nodes)).includes('43.000'));
    assert.ok(
      nodeText(chartTooltip(nodes)).includes(`${catalog.temperature} (°C)`),
    );
  }
});

test('daily aggregates draw one line through consecutive days, in chronological order, without a marker per day', () => {
  const temperatures = [
    { date: '2026-01-03', average_temperature_c: 18.75, zone_id: 7 },
    { date: '2026-01-01', average_temperature_c: 0, zone_id: 7 },
    { date: '2026-01-02', average_temperature_c: 12, zone_id: 7 },
  ];
  for (const compact of [false, true]) {
    const nodes = mountTrendChart({
      temperatures,
      compact,
      measurements: [],
    }).render();
    const points = temperatureControls(nodes);
    assert.equal(points.length, 3);
    assert.deepEqual(
      points.map((point) => point.key),
      [
        'temperature-7-2026-01-01',
        'temperature-7-2026-01-02',
        'temperature-7-2026-01-03',
      ],
    );
    assert.equal(
      nodes.filter(
        (node) =>
          hasClass(node, 'bio-trend-dot') && hasClass(node, 'is-temperature'),
      ).length,
      0,
      'Daily aggregates no longer draw a square per day',
    );
    const markers = points.map(temperatureMarker);
    assert.ok(markers.every((marker) => marker.type === 'circle'));
    assert.deepEqual(
      markers.map(isAlwaysVisibleMarker),
      [true, false, false],
      'Only the real zero keeps a visible dot on a connected curve',
    );
    const paths = temperaturePaths(nodes);
    assert.equal(paths.length, 2);
    for (const path of paths) {
      assert.equal(hasClass(path, 'is-uncertain'), false);
      assert.match(
        path.props.d,
        /^M[0-9.]+,[0-9.]+H[0-9.]+V[0-9.]+$/,
        'the step line holds each value horizontally, then rises at the next day',
      );
    }
  }
});

test('days without data break the daily temperature line and leave lone days as small dots', () => {
  const temperatures = [
    { date: '2026-01-01', average_temperature_c: 0, zone_id: 7 },
    { date: '2026-01-08', average_temperature_c: 12, zone_id: 7 },
    { date: '2026-01-09', average_temperature_c: 13, zone_id: 7 },
    { date: '2026-01-22', average_temperature_c: 18.75, zone_id: 7 },
  ];
  const connections = chart.buildTemperatureConnections(temperatures);
  assert.deepEqual(
    [...connections].map(({ from, to }) => [from.date, to.date]),
    [['2026-01-08', '2026-01-09']],
    'Only the two consecutive days are joined',
  );
  const nodes = mountTrendChart({ temperatures, measurements: [] }).render();
  assert.equal(temperaturePaths(nodes).length, 1);
  const markers = temperatureControls(nodes).map(temperatureMarker);
  assert.deepEqual(
    markers.map((marker) => hasClass(marker, 'is-isolated')),
    [true, false, false, true],
  );
  assert.ok(markers.every(isAlwaysVisibleMarker) === false);
  assert.ok(
    isAlwaysVisibleMarker(markers[0]) && isAlwaysVisibleMarker(markers[3]),
  );
});

test('a single daily or imported observation stays visible without a fabricated connection', () => {
  const weekly = {
    date: '2026-01-08',
    average_temperature_c: 12,
    week: {
      id: 55,
      year: 2026,
      number: 2,
      start: '2026-01-05',
      end: '2026-01-11',
      valueText: '12',
    },
  };
  for (const [point, type] of [
    [weekly, 'circle'],
    [{ date: '2026-01-08', average_temperature_c: 12, zone_id: 7 }, 'circle'],
  ]) {
    const nodes = mountTrendChart({
      temperatures: [point],
      measurements: [],
    }).render();
    const markers = temperatureControls(nodes).map(temperatureMarker);
    assert.equal(markers.length, 1);
    assert.equal(markers[0].type, type);
    assert.ok(isAlwaysVisibleMarker(markers[0]));
    assert.equal(temperaturePaths(nodes).length, 0);
  }
});

test('composite temperature connections draw every adjacent transition as solid step segments', () => {
  const daily = (date, zone_id, value = 12) => ({
    date,
    zone_id,
    average_temperature_c: value,
  });
  const weekly = {
    date: '2026-01-08',
    average_temperature_c: 14,
    week: {
      id: 55,
      year: 2026,
      number: 2,
      start: '2026-01-05',
      end: '2026-01-11',
      valueText: '14',
    },
  };
  // Every reading touches the next day or week: one location holds, a zone
  // change steps at the next reading's position (no move dates are recorded).
  const temperatures = [
    daily('2026-01-04', 7, 0),
    weekly,
    daily('2026-01-09', 7),
    daily('2026-01-10', 8),
    daily('2026-01-11', 7),
    daily('2026-01-11', 7),
    daily('2026-01-12', undefined),
    daily('2026-01-13', undefined),
  ];
  const result = chart.buildGeometry(
    [],
    [],
    [],
    '2026-01-01',
    '2026-01-31',
    false,
    undefined,
    [],
    temperatures,
  );
  assert.equal(result.plottedTemperatures.length, 8);
  assert.equal('temperatureSegments' in result, false);
  const connections = chart.buildTemperatureConnections(
    result.plottedTemperatures,
  );
  assert.equal(connections.length, 7);
  for (const [index, connection] of connections.entries()) {
    assert.equal(connection.from, result.plottedTemperatures[index]);
    assert.equal(connection.to, result.plottedTemperatures[index + 1]);
  }
  assert.deepEqual(
    connections.map((connection) => connection.stepDate ?? null),
    [null, null, '2026-01-10', '2026-01-11', null, null, null],
    'only the zone changes rise at the next reading; one location holds flat',
  );
  const nodes = mountTrendChart({ temperatures, measurements: [] }).render();
  assert.equal(temperaturePaths(nodes).length, 7);
  assert.ok(
    temperaturePaths(nodes).every((path) => !hasClass(path, 'is-uncertain')),
    'the dashed transition style is gone with the step-line decision',
  );
  assert.deepEqual(
    temperaturePaths(nodes).map(
      (path) => (path.props.d.match(/H/g) ?? []).length,
    ),
    [1, 1, 2, 2, 1, 1, 1],
    'flat segments hold once, zone changes hold up to the move then past it',
  );
  assert.equal(
    nodes.filter((node) => hasClass(node, 'bio-trend-week-span')).length,
    0,
    'the week span is gone with the probe-style line',
  );
});

test('zone changes draw a step and unknown zones never invent a movement', () => {
  const daily = (date, zone_id = 7, source_kind) => ({
    date,
    zone_id,
    source_kind,
    average_temperature_c: 12,
  });
  const weekly = (id, date) => ({
    ...daily(date),
    week: {
      id,
      year: 2026,
      number: id,
      start: '2026-01-05',
      end: '2026-01-11',
      valueText: '12',
    },
  });
  const cases = [
    ['legacy daily', daily('2026-01-01'), daily('2026-01-02'), false],
    [
      'explicit daily',
      daily('2026-01-01', 7, 'daily_aggregate'),
      daily('2026-01-02', 7, 'daily_aggregate'),
      false,
    ],
    [
      'default daily source',
      daily('2026-01-01'),
      daily('2026-01-02', 7, 'daily_aggregate'),
      false,
    ],
    ['different zones', daily('2026-01-01'), daily('2026-01-02', 8), true],
    [
      'unknown zones',
      daily('2026-01-01', null),
      daily('2026-01-02', null),
      false,
    ],
    ['one unknown zone', daily('2026-01-01'), daily('2026-01-02', null), false],
    ['same day', daily('2026-01-01'), daily('2026-01-01'), false],
    [
      'different sources',
      daily('2026-01-01'),
      daily('2026-01-02', 7, 'probe'),
      false,
    ],
    [
      'same unknown source',
      daily('2026-01-01', 7, 'probe'),
      daily('2026-01-02', 7, 'probe'),
      false,
    ],
    [
      'empty source',
      daily('2026-01-01', 7, ''),
      daily('2026-01-02', 7, ''),
      false,
    ],
    ['weekly to daily', weekly(2, '2026-01-08'), daily('2026-01-09'), false],
    ['daily to weekly', daily('2026-01-04'), weekly(2, '2026-01-08'), false],
    [
      'weekly to weekly',
      weekly(2, '2026-01-08'),
      weekly(3, '2026-01-15'),
      false,
    ],
    [
      'coincident weeks',
      weekly(2, '2026-01-08'),
      weekly(3, '2026-01-08'),
      false,
    ],
  ];
  assert.equal(chart.buildTemperatureConnections([]).length, 0);
  assert.equal(
    chart.buildTemperatureConnections([daily('2026-01-01')]).length,
    0,
  );
  // A day covered by neither reading is a period without data, whatever the sources.
  for (const [name, from, to] of [
    ['one missing day', daily('2026-01-01'), daily('2026-01-03')],
    ['missing day across zones', daily('2026-01-01'), daily('2026-01-03', 8)],
    ['daily before a later week', daily('2026-01-03'), weekly(2, '2026-01-08')],
    ['week before a later day', weekly(2, '2026-01-08'), daily('2026-01-13')],
  ]) {
    assert.equal(chart.buildTemperatureConnections([from, to]).length, 0, name);
  }
  for (const [name, from, to, steps] of cases) {
    const points = Object.freeze([Object.freeze(from), Object.freeze(to)]);
    const connections = chart.buildTemperatureConnections(points);
    assert.equal(connections.length, 1, name);
    assert.equal(connections[0].from, from, name);
    assert.equal(connections[0].to, to, name);
    assert.equal(connections[0].stepDate != null, steps, name);
    const nodes = mountTrendChart({
      temperatures: points,
      measurements: [],
    }).render();
    assert.equal(temperaturePaths(nodes).length, 1, name);
    assert.equal(
      hasClass(temperaturePaths(nodes)[0], 'is-uncertain'),
      false,
      name,
    );
    assert.equal(
      (temperaturePaths(nodes)[0].props.d.match(/H/g) ?? []).length,
      steps ? 2 : 1,
      name,
    );
  }
});

test('shared temperature filter restores every composite connection in full and compact charts', () => {
  const temperatures = [
    { date: '2026-01-04', average_temperature_c: 0, zone_id: 7 },
    {
      date: '2026-01-08',
      average_temperature_c: 12,
      week: {
        id: 2,
        year: 2026,
        number: 2,
        start: '2026-01-05',
        end: '2026-01-11',
        valueText: '12',
      },
    },
    {
      date: '2026-01-15',
      average_temperature_c: 14,
      week: {
        id: 3,
        year: 2026,
        number: 3,
        start: '2026-01-12',
        end: '2026-01-18',
        valueText: '14',
      },
    },
    { date: '2026-01-19', average_temperature_c: 20, zone_id: 7 },
  ];
  for (const compact of [false, true]) {
    const view = mountTrendChart({ temperatures, compact });
    let nodes = view.render();
    const frame = axisFrame(nodes),
      biology = biologyGeometry(nodes);
    assert.equal(
      nodes.filter(
        (node) => node.type === 'button' && hasClass(node, 'is-temperature'),
      ).length,
      1,
    );
    assert.equal(temperatureControls(nodes).length, 4);
    assert.equal(temperaturePaths(nodes).length, 3);
    assert.deepEqual(
      temperaturePaths(nodes).map((node) => hasClass(node, 'is-uncertain')),
      [false, false, false],
      'the whole chain draws one solid step line, weekly points included',
    );
    const connections = temperaturePaths(nodes).map((node) => node.props.d);
    temperatureLegend(nodes).props.onClick();
    nodes = view.render();
    assert.equal(temperaturePaths(nodes).length, 0);
    assert.equal(temperatureControls(nodes).length, 0);
    assert.equal(
      nodes.filter((node) => hasClass(node, 'bio-trend-week-span')).length,
      0,
    );
    assert.equal(axisFrame(nodes), frame);
    assert.equal(biologyGeometry(nodes), biology);
    temperatureLegend(nodes).props.onClick();
    nodes = view.render();
    assert.equal(temperatureControls(nodes).length, 4);
    assert.equal(temperaturePaths(nodes).length, 3);
    assert.deepEqual(
      temperaturePaths(nodes).map((node) => node.props.d),
      connections,
    );
    assert.equal(axisFrame(nodes), frame);
    assert.equal(biologyGeometry(nodes), biology);
  }
});

test('temperature uses an independent right axis without synthesizing sparse samples', () => {
  const temperatures = [
    { date: '2026-01-15', average_temperature_c: 24 },
    { date: '2026-01-01', average_temperature_c: 0 },
    { date: '2026-01-08', average_temperature_c: 22 },
    { date: '2026-01-09', average_temperature_c: null },
    { date: '2026-01-10', average_temperature_c: NaN },
    { date: '2025-12-31', average_temperature_c: 100 },
  ];
  for (const compact of [true, false]) {
    for (const responsive of [true, false]) {
      const result = chart.buildGeometry(
        readings,
        locations,
        [],
        '2026-01-01',
        '2026-01-15',
        compact,
        chart.resolveChartLayout(compact, 296, responsive),
        [],
        temperatures,
      );
      assert.equal(result.plottedTemperatures.length, 3);
      assert.equal(result.plottedTemperatures[0].average_temperature_c, 0);
      assert.equal(result.plottedTemperatures[1].date, '2026-01-08');
      const path = result.temperatureLine(result.plottedTemperatures);
      assert.equal((path.match(/M/g) ?? []).length, 1);
      assert.equal((path.match(/L/g) ?? []).length, 2);
      assert.ok(result.padding.right >= 62);
      assert.ok(result.temperatureTicks.length > 1);
      for (const point of result.plottedTemperatures) {
        const y = result.yTemperature(point.average_temperature_c);
        assert.ok(
          y >= result.plotTop &&
            y <= result.countHeight - result.padding.bottom,
        );
      }
      // The count axis follows the plotted counts (250 polyps, 500 ephyrae), not a fixed 1000.
      assert.equal(result.maxCount, 500);
      assert.equal(result.zoneBandHeight, 0);
    }
  }
  const single = chart.buildGeometry(
    [],
    [],
    [],
    '2026-01-01',
    '2026-01-15',
    false,
    undefined,
    [],
    temperatures.slice(0, 1),
  );
  assert.ok(Number.isFinite(single.yTemperature(24)));
  assert.equal(single.plottedTemperatures.length, 1);
  assert.match(chartSource, /className="bio-trend-temperature-axis"/);
  assert.match(
    chartSource,
    /x1=\{width - padding\.right\}\s+x2=\{width - padding\.right\}/,
  );
  assert.match(chartSource, /role="button"\s+tabIndex=\{0\}/);
  assert.match(chartSource, /\{value\} °C/);
});

test('temperature domain expands only for outliers while the count axis follows only the counts', () => {
  const samples = [
    [0],
    [22.3],
    [22.1, 22.4],
    [-4.7, -1.2],
    [-0.2, 0, 0.3],
    [0, 24],
    [43],
    [-2, 0, 43],
  ];
  for (const compact of [true, false]) {
    for (const responsive of [true, false]) {
      for (const values of samples) {
        const temperatures = values.map((value, index) => ({
          date: `2026-01-${String(1 + index * 7).padStart(2, '0')}`,
          average_temperature_c: value,
        }));
        const snapshot = JSON.stringify(temperatures);
        const result = chart.buildGeometry(
          readings,
          [],
          [],
          '2026-01-01',
          '2026-01-31',
          compact,
          chart.resolveChartLayout(compact, 360, responsive),
          [],
          temperatures,
        );
        assert.deepEqual(
          [...result.countTicks],
          scales.scaleLinear().domain([0, 500]).ticks(4),
          'Temperatures never change the count axis',
        );
        const domain = [Math.min(0, ...values), Math.max(40, ...values)];
        assert.deepEqual([...result.yTemperature.domain()], domain);
        if (domain[0] === 0 && domain[1] === 40) {
          assert.deepEqual(
            [...result.temperatureTicks],
            [0, 5, 10, 15, 20, 25, 30, 35, 40],
          );
        } else {
          assert.ok(result.temperatureTicks.length > 1);

          assert.ok(
            [...result.temperatureTicks].every(
              (value) => value >= domain[0] && value <= domain[1],
            ),
          );
        }
        assert.notDeepEqual(
          [...result.temperatureTicks],
          [...result.countTicks],
        );
        assert.equal(
          result.yCount(0),
          result.countHeight - result.padding.bottom,
        );
        assert.equal(
          result.yCount(500),
          result.plotTop,
          'The largest plotted count reaches the top of the plot',
        );

        assert.equal(
          JSON.stringify(result.plottedTemperatures),
          snapshot,
          'Do not round or synthesize real samples',
        );
        assert.equal(
          JSON.stringify(temperatures),
          snapshot,
          'Do not mutate source temperatures',
        );
        for (const value of values) {
          const y = result.yTemperature(value);
          assert.ok(Number.isFinite(y));
          assert.ok(
            y >= result.plotTop &&
              y <= result.countHeight - result.padding.bottom,
          );
          assert.ok(
            Math.abs(result.yTemperature.invert(y) - value) < 1e-10,
            'Outliers retain their real coordinates, not clamped coordinates',
          );
        }
      }
    }
  }
  const empty = chart.buildGeometry(
    readings,
    [],
    [],
    '2026-01-01',
    '2026-01-31',
    false,
    undefined,
    [],
    [
      { date: '2026-01-01', average_temperature_c: null },
      { date: '2026-01-08', average_temperature_c: Infinity },
    ],
  );
  assert.equal(empty.plottedTemperatures.length, 0);
  assert.equal(
    empty.padding.right,
    62,
    'Absent temperatures keep the same axis gutter',
  );
});

test('value axes keep their coordinate offsets and the dedicated olive palette token', () => {
  assert.match(
    chartSource,
    /className="bio-trend-axis"\s+x1=\{width - padding\.right\}/,
  );
  assert.match(
    chartSource,
    /x=\{width - padding\.right \+ 8\}\s+y=\{yTemperature\(value\) \+ 4\}/,
  );
  assert.match(
    chartSource,
    /x=\{padding.left - 8\}\s+y=\{yCount\(value\) \+ 4\}/,
  );
  let axisColor;
  postcss
    .parse(css)
    .walkRules('.bio-trend-temperature-axis .bio-trend-value-label', (rule) => {
      rule.walkDecls('fill', (declaration) => {
        axisColor = declaration.value;
      });
    });
  assert.equal(axisColor, 'var(--color-data-temperature)');
  const paletteColor = resolveStyleValues(
    axisColor,
    (name) => name === '--color-data-temperature',
  );
  assert.equal(
    resolveStyleValues(paletteColor, (name) => name.startsWith('--palette-')),
    '#657d4f',
  );
});

test('rendered temperature axis and legend survive empty/loading/failed props, windows and Box scopes', () => {
  for (const compact of [false, true]) {
    const harness = mountTrendChart({ compact });
    let nodes = harness.render();
    const frame = axisFrame(nodes);
    const biology = biologyGeometry(nodes);
    const samples = [
      { date: '2026-01-01', average_temperature_c: 0 },
      { date: '2026-01-08', average_temperature_c: 22 },
    ];
    for (const [state, temperatures] of [
      ['populated', samples],
      ['empty', []],
      ['loading', []],
      ['failed', []],
    ]) {
      const status = {
        type: 'p',
        props: {
          role: state === 'failed' ? 'alert' : 'status',
          children: state,
        },
      };
      nodes = harness.render({ temperatures, temperatureStatus: status });
      const axis = nodes.find((node) =>
        hasClass(node, 'bio-trend-temperature-axis'),
      );
      assert.ok(axis, state);
      assert.equal(axis.props['aria-label'], 'Temperature (°C)');
      assert.deepEqual(
        chartNodes(axis)
          .filter((node) => node.type === 'text')
          .map(nodeText),
        [
          '0 °C',
          '5 °C',
          '10 °C',
          '15 °C',
          '20 °C',
          '25 °C',
          '30 °C',
          '35 °C',
          '40 °C',
        ],
      );
      assert.equal(temperatureLegend(nodes).props['aria-pressed'], true, state);
      assert.equal(nodeText(temperatureLegend(nodes)), 'Temperature (°C)');
      assert.ok(
        nodes.includes(status),
        'The actual status prop remains in the rendered feedback',
      );
      assert.equal(
        axisFrame(nodes),
        frame,
        `${state}: fixed axes and 62px gutter`,
      );
      assert.equal(
        biologyGeometry(nodes),
        biology,
        `${state}: biological coordinates do not move`,
      );
    }
    for (const patch of [
      { startDate: '2026-01-05', endDate: '2026-01-25' },
      { selectionScope: 'box-2', measurements: [] },
      {
        startDate: '2026-02-01',
        endDate: '2026-02-28',
        temperatureStatus: undefined,
      },
    ]) {
      nodes = harness.render(patch);
      // The count axis follows the plotted counts; the temperature axis and gutter stay put.
      const temperatureFrame = (rendered) =>
        JSON.stringify([
          rendered.find((node) => node.type === 'svg').props.viewBox,
          chartNodes(
            rendered.find((node) =>
              hasClass(node, 'bio-trend-temperature-axis'),
            ),
          ).map(({ type, props: { x, y, x1, x2, y1, y2 } }) => [
            type,
            x,
            y,
            x1,
            x2,
            y1,
            y2,
          ]),
        ]);
      assert.equal(
        temperatureFrame(nodes),
        temperatureFrame(harness.render({ ...patch, temperatures: [] })),
        'Window and Box changes cannot remove or resize the temperature axis',
      );
      assert.ok(
        nodes.some((node) => hasClass(node, 'bio-trend-temperature-axis')),
      );
      const maxCount = Math.max(
        ...nodes
          .filter((node) => hasClass(node, 'bio-trend-y-label'))
          .map((node) => Number(nodeText(node))),
      );
      assert.ok(
        Number.isInteger(maxCount) && maxCount >= 4,
        'Count labels stay whole numbers',
      );
      assert.equal(temperatureLegend(nodes).props['aria-pressed'], true);
    }
    const svg = nodes.find((node) => node.type === 'svg');
    const axisLine = chartNodes(
      nodes.find((node) => hasClass(node, 'bio-trend-temperature-axis')),
    ).find((node) => node.type === 'line');
    assert.equal(
      Number(svg.props.viewBox.split(' ')[2]) - axisLine.props.x1,
      62,
    );
    assert.ok(nodes.some((node) => hasClass(node, 'bio-trend-empty')));
  }
});

test('temperature hover/focus are transient; click, Enter and Space never pin details', () => {
  const harness = mountTrendChart();
  let nodes = harness.render();
  let point = temperatureControls(nodes)[1];
  const frame = axisFrame(nodes);
  assert.equal(point.props.role, 'button');
  assert.equal(point.props.tabIndex, 0);
  assert.equal('aria-pressed' in point.props, false);
  assert.equal(selectionGuide(nodes), undefined);
  point.props.onMouseEnter();
  nodes = harness.render();
  assert.equal(nodeText(chartTooltip(nodes)).includes('22.0 °C'), true);
  assert.equal(
    temperatureControls(nodes)[1].props['aria-describedby'],
    chartTooltip(nodes).props.id,
  );
  assert.equal(selectionGuide(nodes), undefined, 'Hover is not selection');
  point.props.onMouseLeave();
  assert.equal(chartTooltip(harness.render()), undefined);
  point.props.onFocus();
  nodes = harness.render();
  assert.ok(nodeText(chartTooltip(nodes)).includes('22.0 °C'));
  assert.ok(
    !nodeText(chartTooltip(nodes)).includes('Cold room'),
    'the temperature tooltip shows no location line',
  );
  point.props.onBlur();
  assert.equal(chartTooltip(harness.render()), undefined);

  for (const activation of ['click', 'Enter', ' ']) {
    nodes = harness.render();
    point = temperatureControls(nodes)[1];
    point.props.onMouseEnter();
    nodes = harness.render();
    const event = activation === 'click' ? clickEvent() : keyEvent(activation);
    point.props[activation === 'click' ? 'onClick' : 'onKeyDown'](event);
    if (activation === 'click') {
      assert.equal(event.stopped, true);
    } else {
      assert.equal(event.prevented ?? false, false);
    }
    nodes = harness.render();
    point = temperatureControls(nodes)[1];
    assert.equal('aria-pressed' in point.props, false, activation);
    assert.equal(
      temperatureControls(nodes).filter((node) => 'aria-pressed' in node.props)
        .length,
      0,
    );
    assert.equal(hasClass(chartTooltip(nodes), 'is-pinned'), false);
    assert.ok(nodeText(chartTooltip(nodes)).includes('22.0 °C'));
    assert.equal(selectionGuide(nodes), undefined);
    assert.equal(axisFrame(nodes), frame);
    const escapeEvent = keyEvent('Escape');
    point.props.onKeyDown(escapeEvent);
    assert.equal(escapeEvent.prevented, true);
    nodes = harness.render();
    assert.ok(!hasClass(temperatureControls(nodes)[1], 'is-selected'));
    assert.equal(selectionGuide(nodes), undefined);
    assert.equal(chartTooltip(nodes), undefined);
  }
});

test('box tooltips keep full continuous and Japanese source names at both chart edges', () => {
  const names = [
    'ColdRoomProbe0123456789'.repeat(6),
    '温度調整用の飼育室'.repeat(12),
  ];
  const view = mountTrendChart({
    temperatures: names.map((zone_name, index) => ({
      date: index === 0 ? '2026-01-01' : '2026-01-31',
      average_temperature_c: index === 0 ? 0 : 39,
      zone_id: index + 1,
      zone_name,
    })),
  });
  for (const [index, name] of names.entries()) {
    temperatureControls(view.render())[index].props.onFocus();
    const tooltip = nodeText(chartTooltip(view.render()));
    assert.ok(tooltip.includes(index === 0 ? '0.0 °C' : '39.0 °C'));
    assert.ok(
      !tooltip.includes(name),
      'the temperature tooltip shows no location line',
    );
    temperatureControls(view.render())[index].props.onBlur();
    assert.equal(chartTooltip(view.render()), undefined);
  }
});

test('temperature arrow/Home/End navigation focuses temperature queries, including boundary clamps', () => {
  const harness = mountTrendChart();
  let nodes = harness.render();
  const queries = [];
  let focused;
  const svg = {
    querySelector(selector) {
      queries.push(selector);
      const target = temperatureControls(harness.render()).find(
        (node) =>
          selector ===
          `[data-temperature-index="${node.props['data-temperature-index']}"]`,
      );
      assert.ok(
        target,
        `Navigation must query a real temperature control: ${selector}`,
      );
      return {
        focus() {
          focused?.props.onBlur();
          focused = target;
          target.props.onFocus();
        },
      };
    },
  };
  for (const [from, key, to] of [
    [1, 'ArrowLeft', 0],
    [0, 'ArrowLeft', 0],
    [0, 'ArrowRight', 1],
    [1, 'ArrowRight', 2],
    [2, 'ArrowRight', 2],
    [1, 'Home', 0],
    [0, 'End', 2],
  ]) {
    const event = keyEvent(key, { currentTarget: { ownerSVGElement: svg } });
    temperatureControls(nodes)[from].props.onKeyDown(event);
    assert.equal(event.prevented, true, key);
    assert.equal(queries.at(-1), `[data-temperature-index="${to}"]`);
    nodes = harness.render();
    assert.equal(
      temperatureControls(nodes)[to].props['aria-describedby'],
      chartTooltip(nodes).props.id,
    );
    assert.equal(
      nodeText(chartTooltip(nodes)).includes(
        to === 2 ? '24.0 °C' : to === 1 ? '22.0 °C' : '0.0 °C',
      ),
      true,
    );
    assert.equal(
      selectionGuide(nodes),
      undefined,
      'Focus navigation does not silently pin',
    );
    assert.ok(
      temperatureControls(nodes).every(
        (node) => !('aria-pressed' in node.props),
      ),
    );
  }
  const ignored = keyEvent('Tab', { currentTarget: { ownerSVGElement: svg } });
  temperatureControls(nodes)[0].props.onKeyDown(ignored);
  assert.equal(ignored.prevented, false);
  assert.equal(queries.length, 7);
});

test('temperature toggle preserves focused biological details and axes while clearing hidden temperature details', () => {
  const harness = mountTrendChart();
  let nodes = harness.render();
  const frame = axisFrame(nodes);
  const biology = biologyGeometry(nodes);
  const measurement = nodes.find(
    (node) => node.props?.['data-measurement-index'] === 1,
  );
  measurement.props.onFocus();
  nodes = harness.render();
  const biologicalDetail = nodeText(chartTooltip(nodes));
  temperatureControls(nodes)[0].props.onMouseEnter();
  temperatureLegend(nodes).props.onClick();
  nodes = harness.render();
  assert.equal(temperatureLegend(nodes).props['aria-pressed'], false);
  assert.equal(temperatureControls(nodes).length, 0);
  assert.equal(
    nodes.filter(
      (node) =>
        hasClass(node, 'bio-trend-line') && hasClass(node, 'is-temperature'),
    ).length,
    0,
  );
  assert.equal(
    'aria-pressed' in
      nodes.find((node) => node.props?.['data-measurement-index'] === 1).props,
    false,
  );
  assert.equal(nodeText(chartTooltip(nodes)), biologicalDetail);
  assert.equal(axisFrame(nodes), frame);
  assert.equal(biologyGeometry(nodes), biology);

  temperatureLegend(nodes).props.onClick();
  nodes = harness.render();
  const point = temperatureControls(nodes)[2];
  point.props.onFocus();
  point.props.onMouseEnter();
  nodes = harness.render();
  assert.ok(nodeText(chartTooltip(nodes)).includes('24.0 °C'));
  temperatureLegend(nodes).props.onClick();
  nodes = harness.render();
  assert.equal(chartTooltip(nodes), undefined);
  assert.equal(axisFrame(nodes), frame);
  assert.equal(biologyGeometry(nodes), biology);
  temperatureLegend(nodes).props.onClick();
  nodes = harness.render();
  assert.equal(temperatureControls(nodes).length, 3);
  assert.ok(
    temperatureControls(nodes).every((node) => !('aria-pressed' in node.props)),
  );
  assert.equal(
    chartTooltip(nodes),
    undefined,
    'Re-enabling must not resurrect hidden focus/hover details',
  );
});

test('Box selectionScope resets temperature details and legend visibility but not chart geometry', () => {
  const harness = mountTrendChart();
  let nodes = harness.render();
  const frame = axisFrame(nodes);
  temperatureControls(nodes)[1].props.onMouseEnter();
  nodes = harness.render();
  assert.ok(nodeText(chartTooltip(nodes)).includes('22.0 °C'));
  nodes = harness.render({ selectionScope: 'box-2' });
  assert.equal(selectionGuide(nodes), undefined);
  assert.equal(chartTooltip(nodes), undefined);
  assert.ok(
    temperatureControls(nodes).every((node) => !('aria-pressed' in node.props)),
  );
  temperatureLegend(nodes).props.onClick();
  nodes
    .find((node) => node.type === 'button' && hasClass(node, 'is-polyps'))
    .props.onClick();
  nodes = harness.render();
  assert.equal(temperatureLegend(nodes).props['aria-pressed'], false);
  nodes = harness.render({ selectionScope: 'box-3' });
  assert.equal(temperatureLegend(nodes).props['aria-pressed'], true);
  assert.equal(
    nodes.find((node) => node.type === 'button' && hasClass(node, 'is-polyps'))
      .props['aria-pressed'],
    true,
  );
  assert.equal(axisFrame(nodes), frame);
});

test('temperature zone/date identity retains a hover across overlapping windows and refreshed sources', () => {
  const harness = mountTrendChart();
  let nodes = harness.render();
  const selected = temperatureControls(nodes)[1];
  assert.equal(selected.key, 'temperature-7-2026-01-08');
  selected.props.onMouseEnter();
  nodes = harness.render({ startDate: '2026-01-05', endDate: '2026-01-25' });
  const retained = temperatureControls(nodes)[0];
  assert.equal(
    retained.key,
    selected.key,
    'Dropping an earlier sparse observation cannot change the ID',
  );
  assert.equal(retained.props['data-temperature-index'], 0);
  assert.equal(
    chartTooltip(nodes),
    undefined,
    'Window changes clear the transient hover',
  );
  retained.props.onMouseEnter();
  nodes = harness.render({
    temperatures: [
      {
        date: '2026-01-22',
        average_temperature_c: 24,
        zone_id: 8,
        zone_name: 'Warm room',
      },
      {
        date: '2026-01-08',
        average_temperature_c: 21.75,
        zone_id: 7,
        zone_name: 'Renamed room',
      },
    ],
  });
  assert.equal(temperatureControls(nodes)[0].key, selected.key);
  assert.ok(
    nodeText(chartTooltip(nodes)).includes('21.8 °C'),
    'Details resolve from current data, not stale hover objects',
  );
  assert.ok(
    !nodeText(chartTooltip(nodes)).includes('Renamed room'),
    'The temperature tooltip shows no location line',
  );
  nodes = harness.render({ startDate: '2026-01-15' });
  assert.equal(chartTooltip(nodes), undefined);
  assert.equal(selectionGuide(nodes), undefined);
  assert.ok(
    temperatureControls(nodes).every((node) => !('aria-pressed' in node.props)),
  );
});

test('removed or null temperature sources cannot display stale hovered or focused details', () => {
  const harness = mountTrendChart();
  for (const handler of ['onMouseEnter', 'onFocus']) {
    for (const replacement of [
      [],
      [{ date: '2026-01-08', average_temperature_c: null, zone_id: 7 }],
      [
        {
          date: '2026-01-08',
          average_temperature_c: 22,
          zone_id: 99,
          zone_name: 'Another room',
        },
      ],
    ]) {
      let nodes = harness.render({
        selectionScope: `${handler}-${JSON.stringify(replacement)}`,
        temperatures: [
          {
            date: '2026-01-08',
            average_temperature_c: 22,
            zone_id: 7,
            zone_name: 'Cold room',
          },
        ],
      });
      temperatureControls(nodes)[0].props[handler](clickEvent());
      assert.ok(chartTooltip(harness.render()), handler);
      nodes = harness.render({ temperatures: replacement });
      assert.equal(
        chartTooltip(nodes),
        undefined,
        `${handler}: stale details disappear without changing the window`,
      );
      assert.equal(selectionGuide(nodes), undefined);
      assert.ok(
        temperatureControls(nodes).every((node) => !node.props['aria-pressed']),
      );
    }
  }
});

test('rendered sparse daily observations retain zero and round only the displayed value', () => {
  const temperatures = [
    { date: '2026-01-22', average_temperature_c: 22.125, zone_id: 7 },
    { date: '2026-01-01', average_temperature_c: 0, zone_id: 7 },
    { date: '2026-01-08', average_temperature_c: null, zone_id: 7 },
    { date: '2026-01-09', average_temperature_c: NaN, zone_id: 7 },
    { date: '2026-01-10', average_temperature_c: Infinity, zone_id: 7 },
    { date: '2025-12-31', average_temperature_c: 24, zone_id: 7 },
  ];
  const original = JSON.stringify(temperatures);
  const harness = mountTrendChart({ temperatures, measurements: [] });
  let nodes = harness.render();
  const points = temperatureControls(nodes);
  assert.deepEqual(
    points.map((node) => node.key),
    ['temperature-7-2026-01-01', 'temperature-7-2026-01-22'],
  );
  const dots = points.map(temperatureMarker);
  const axis = chartNodes(
    nodes.find((node) => hasClass(node, 'bio-trend-temperature-axis')),
  ).find((node) => node.type === 'line');
  assert.ok(
    dots.every((dot) => dot.type === 'circle' && isAlwaysVisibleMarker(dot)),
  );
  assert.equal(
    markerY(dots[0]),
    axis.props.y2,
    'A real zero is centered on the zero tick',
  );
  assert.ok(
    hasClass(dots[0], 'is-zero'),
    'Zero retains its deliberate visible marker',
  );
  assert.ok(points[0].props['aria-label'].includes('Temperature: 0.0 °C'));
  assert.ok(points[1].props['aria-label'].includes('22.1 °C'));
  assert.equal(
    temperaturePaths(nodes).length,
    0,
    'Three weeks without a valid reading are never bridged by a line',
  );
  assert.equal(
    nodes.some((node) => hasClass(node, 'bio-trend-empty')),
    false,
  );
  points[0].props.onMouseEnter();
  nodes = harness.render();
  assert.ok(nodeText(chartTooltip(nodes)).includes('0.0 °C'));
  assert.equal(JSON.stringify(temperatures), original);
});

test('outlier -2/43 temperatures use one continuous line and exact details on the expanded axis', () => {
  const harness = mountTrendChart({
    temperatures: [
      { date: '2026-01-01', average_temperature_c: 20, zone_id: 7 },
      { date: '2026-01-02', average_temperature_c: -2, zone_id: 7 },
      { date: '2026-01-03', average_temperature_c: 20, zone_id: 7 },
      { date: '2026-01-04', average_temperature_c: 43, zone_id: 7 },
      { date: '2026-01-05', average_temperature_c: 20, zone_id: 7 },
    ],
  });
  let nodes = harness.render();
  const points = temperatureControls(nodes);
  const axis = chartNodes(
    nodes.find((node) => hasClass(node, 'bio-trend-temperature-axis')),
  ).find((node) => node.type === 'line');
  const paths = temperaturePaths(nodes);
  assert.equal(paths.length, 4);
  assert.ok(
    paths.every(
      (path) =>
        !hasClass(path, 'is-uncertain') &&
        (path.props.d.match(/H/g) ?? []).length === 1 &&
        (path.props.d.match(/V/g) ?? []).length === 1,
    ),
    'each value holds horizontally then rises at the next day',
  );
  const squares = points.map(temperatureMarker);
  assert.equal(squares.length, 5);
  assert.ok(
    squares.every(
      (marker) => marker.type === 'circle' && !isAlwaysVisibleMarker(marker),
    ),
    'A connected daily curve draws no marker per day',
  );
  const center = markerY;
  assert.equal(center(squares[1]), axis.props.y2);
  assert.equal(center(squares[3]), axis.props.y1);
  assert.ok(
    center(squares[0]) > axis.props.y1 && center(squares[0]) < axis.props.y2,
  );
  const note = nodeText(
    nodes.find((node) => hasClass(node, 'bio-trend-temperature-overflow-note')),
  );
  assert.equal(note, 'Outside usual 0–40 °C range; axis expanded');
  for (const [index, value] of [
    [1, -2],
    [3, 43],
  ]) {
    const point = points[index];
    const hit = chartNodes(point).find((node) =>
      hasClass(node, 'bio-trend-temperature-hit'),
    );
    assert.equal(hit.props.cy, center(squares[index]));
    const displayedValue = `${value.toFixed(1)} °C`;
    assert.ok(point.props['aria-label'].includes(displayedValue));
    assert.ok(point.props['aria-label'].includes(note));
    point.props.onMouseEnter();
    nodes = harness.render();
    assert.ok(nodeText(chartTooltip(nodes)).includes(displayedValue));
    assert.ok(nodeText(chartTooltip(nodes)).includes(note));
    assert.equal(
      'aria-pressed' in temperatureControls(nodes)[index].props,
      false,
    );
  }
});

const septemberWeek = (value = 15) => ({
  date: '2026-09-24',
  average_temperature_c: value,
  week: {
    id: 39,
    year: 2026,
    number: 39,
    start: '2026-09-21',
    end: '2026-09-27',
    valueText: String(value),
  },
});
const septemberDaily = (value = 15, date = '2026-09-24') => ({
  date,
  average_temperature_c: value,
  zone_id: 7,
  zone_name: 'Laboratory',
});
const temperatureChoices = (nodes) =>
  nodes.filter(
    (node) =>
      hasClass(node, 'bio-trend-event-choice') &&
      hasClass(node, 'is-temperature'),
  );
const temperatureLabels = (catalog) => ({
  chartTitle: 'Chart',
  empty: 'Empty',
  polyps: catalog.polyps,
  ephyrae: catalog.ephyraeFull,
  location: 'Location',
  temperature: catalog.temperature,
  dailyTemperature: catalog.temperature,
  historicalWeek: catalog.historicalTemperatureWeek,
  historicalPeriod: catalog.historicalTemperaturePeriod,
  temperatureMultipleSources: catalog.temperatureMultipleSources,
  temperatureCombinedSources: catalog.temperatureCombinedSources,
  temperatureHistoricalSource: catalog.temperatureHistoricalSource,
});

test('capture coincidence shares one tooltip value and real sources without any temperature card in FR/EN', () => {
  for (const language of ['fr', 'en']) {
    const catalog = loadI18n().translations[language];
    for (const value of [15, 0]) {
      for (const compact of [false, true]) {
        const temperatures = [septemberWeek(value), septemberDaily(value)];
        const original = JSON.stringify(temperatures);
        const harness = mountTrendChart({
          measurements: [],
          temperatures,
          compact,
          startDate: '2026-09-01',
          endDate: '2026-09-30',
          labels: {
            ...temperatureLabels(catalog),
            temperatureLocale: language,
          },
        });
        let nodes = harness.render();
        assert.equal(temperatureControls(nodes).length, 1);
        assert.equal(temperatureChoices(nodes).length, 0);
        assert.equal(
          nodes.filter((node) => hasClass(node, 'bio-trend-week-span')).length,
          0,
          'the week extent moved from the plot to the shared tooltip',
        );
        const markers = nodes.filter(
          (node) =>
            hasClass(node, 'bio-trend-temperature-marker') ||
            (hasClass(node, 'bio-trend-dot') &&
              hasClass(node, 'is-temperature')),
        );
        assert.deepEqual(
          markers.map((marker) => marker.type),
          ['circle'],
          'The shared anchor keeps one probe-style dot without a daily dot over it',
        );
        assert.equal(
          markers.filter((node) => hasClass(node, 'is-weekly')).length,
          0,
        );
        const geometry = chart.buildGeometry(
          [],
          [],
          [],
          '2026-09-01',
          '2026-09-30',
          compact,
          chart.resolveChartLayout(compact),
          [],
          temperatures,
        );
        assert.equal(markers[0].props.cx, geometry.xPosition('2026-09-24'));
        assert.equal(markers[0].props.cy, geometry.yTemperature(value));
        temperatureControls(nodes)[0].props.onMouseEnter();
        assert.ok(chartTooltip(harness.render()));
        temperatureControls(nodes)[0].props.onMouseLeave();
        assert.equal(chartTooltip(harness.render()), undefined);
        temperatureControls(nodes)[0].props.onFocus();
        nodes = harness.render();
        const tooltip = chartTooltip(nodes);
        assert.equal(
          temperatureMarker(temperatureControls(nodes)[0]).type,
          'circle',
        );
        const text = nodeText(tooltip);
        assert.equal(
          chartNodes(tooltip).filter(
            (node) => node.type === 'span' && hasClass(node, 'is-temperature'),
          ).length,
          1,
        );
        assert.ok(
          text.includes(`${value}${language === 'fr' ? ',' : '.'}0 °C`),
        );
        assert.ok(text.includes(catalog.temperatureMultipleSources));
        assert.ok(text.includes(catalog.temperatureCombinedSources));
        assert.ok(
          text.includes(`${catalog.historicalTemperatureWeek} 39, 2026`),
        );
        for (const date of ['2026-09-24', '2026-09-21', '2026-09-27']) {
          assert.ok(
            text.includes(utility('dateFormat').formatDisplayDate(date)),
          );
        }
        temperatureControls(nodes)[0].props.onClick(clickEvent());
        nodes = harness.render();
        assert.equal(hasClass(chartTooltip(nodes), 'is-pinned'), false);
        assert.equal(
          temperatureMarker(temperatureControls(nodes)[0]).type,
          'circle',
        );
        assert.equal(
          temperatureChoices(nodes).length,
          0,
          'No replacement card while the detail is shown',
        );
        assert.equal(
          'aria-pressed' in temperatureControls(nodes)[0].props,
          false,
        );
        assert.equal(selectionGuide(nodes), undefined);
        temperatureControls(nodes)[0].props.onBlur();
        assert.equal(
          chartTooltip(harness.render()),
          undefined,
          'Blur hides the combined detail',
        );
        temperatureControls(nodes)[0].props.onKeyDown(keyEvent('Escape'));
        nodes = harness.render();
        assert.equal(chartTooltip(nodes), undefined);
        assert.equal(selectionGuide(nodes), undefined);
        for (const key of ['Enter', ' ']) {
          temperatureControls(nodes)[0].props.onFocus();
          nodes = harness.render();
          temperatureControls(nodes)[0].props.onKeyDown(keyEvent(key));
          nodes = harness.render();
          assert.ok(
            nodeText(chartTooltip(nodes)).includes(
              catalog.temperatureCombinedSources,
            ),
            'Enter and Space keep the focus detail without pinning',
          );
          assert.equal(hasClass(chartTooltip(nodes), 'is-pinned'), false);
          temperatureControls(nodes)[0].props.onKeyDown(keyEvent('Escape'));
          nodes = harness.render();
        }
        temperatureLegend(nodes).props.onClick();
        nodes = harness.render();
        assert.equal(temperatureControls(nodes).length, 0);
        assert.equal(
          nodes.filter((node) => hasClass(node, 'bio-trend-week-span')).length,
          0,
        );
        assert.equal(temperaturePaths(nodes).length, 0);
        temperatureLegend(nodes).props.onClick();
        nodes = harness.render();
        assert.equal(
          nodes.filter(
            (node) =>
              node.type === 'circle' &&
              hasClass(node, 'bio-trend-temperature-marker'),
          ).length,
          1,
          'the shared anchor keeps its probe-style dot after the toggle',
        );
        assert.equal(temperatureChoices(nodes).length, 0);
        assert.equal(
          JSON.stringify(temperatures),
          original,
          'Source data is untouched',
        );
      }
    }
  }
});

test('shared tooltip preserves every original temperature connection and its step', () => {
  for (const compact of [false, true]) {
    const temperatures = [
      septemberDaily(16, '2026-09-26'),
      septemberWeek(),
      septemberDaily(),
      septemberDaily(14, '2026-09-23'),
    ];
    const catalog = loadI18n().translations.fr;
    const harness = mountTrendChart({
      measurements: [],
      temperatures,
      compact,
      startDate: '2026-09-01',
      endDate: '2026-09-30',
      labels: temperatureLabels(catalog),
    });
    let nodes = harness.render();
    const geometry = chart.buildGeometry(
      [],
      [],
      [],
      '2026-09-01',
      '2026-09-30',
      compact,
      chart.resolveChartLayout(compact),
      [],
      temperatures,
    );
    const expected = chart
      .buildTemperatureConnections(geometry.plottedTemperatures)
      .map(({ from, to, stepDate }) => {
        const fromX = geometry.xPosition(from.date);
        const toX = geometry.xPosition(to.date);
        const fromY = geometry.yTemperature(from.average_temperature_c);
        const toY = geometry.yTemperature(to.average_temperature_c);
        const stepX =
          stepDate != null ? geometry.xPosition(stepDate) : undefined;
        return stepX == null
          ? `M${fromX},${fromY}H${toX}V${toY}`
          : `M${Math.min(fromX, stepX)},${fromY}H${stepX}V${toY}H${Math.max(toX, stepX)}`;
      });
    assert.equal(expected.length, 3);
    const paths = (nodes) =>
      temperaturePaths(nodes).map((node) => node.props.d);
    assert.deepEqual(
      paths(nodes),
      Array.from(expected),
      'Connections must use all original observations, not shared tooltip entries',
    );
    assert.equal(temperatureChoices(nodes).length, 0);
    assert.equal(temperatureControls(nodes).length, 3);
    assert.equal(
      temperatureControls(nodes).flatMap((point) =>
        chartNodes(point).filter(
          (node) =>
            hasClass(node, 'bio-trend-temperature-marker') ||
            hasClass(node, 'bio-trend-dot'),
        ),
      ).length,
      3,
    );
    const queries = [];
    const svg = {
      querySelector(selector) {
        queries.push(selector);
        const target = temperatureControls(harness.render()).find(
          (node) =>
            selector ===
            `[data-temperature-index="${node.props['data-temperature-index']}"]`,
        );
        assert.ok(
          target,
          'Navigation uses shared interactive entries, not raw observations',
        );
        return {
          focus() {
            target.props.onFocus();
          },
        };
      },
    };
    for (const [from, key, to] of [
      [0, 'ArrowRight', 1],
      [1, 'End', 2],
      [2, 'Home', 0],
      [0, 'ArrowRight', 1],
    ]) {
      temperatureControls(nodes)[from].props.onKeyDown(
        keyEvent(key, { currentTarget: { ownerSVGElement: svg } }),
      );
      nodes = harness.render();
      assert.equal(queries.at(-1), `[data-temperature-index="${to}"]`);
      assert.equal(
        temperatureControls(nodes)[to].props['aria-describedby'],
        chartTooltip(nodes).props.id,
      );
      assert.equal(
        selectionGuide(nodes),
        undefined,
        'Focus alone does not pin',
      );
    }
    const combined = temperatureControls(nodes)[1];
    combined.props.onKeyDown(keyEvent('Enter'));
    nodes = harness.render();
    assert.ok(
      nodeText(chartTooltip(nodes)).includes(
        catalog.temperatureCombinedSources,
      ),
    );
    assert.deepEqual(
      paths(nodes),
      Array.from(expected),
      'Selection must not change the series',
    );
    temperatureLegend(nodes).props.onClick();
    assert.equal(temperaturePaths(harness.render()).length, 0);
    temperatureLegend(nodes).props.onClick();
    assert.deepEqual(paths(harness.render()), Array.from(expected));
  }
});

test('different values, distinct days, unknown sources, nulls and single sources are not deduplicated', () => {
  const cases = [
    { points: [septemberWeek(15), septemberDaily(16)], count: 2 },
    { points: [septemberWeek(15.0001), septemberDaily(15.0002)], count: 2 },
    { points: [septemberWeek(), septemberDaily(15, '2026-09-25')], count: 2 },
    { points: [septemberDaily(), septemberDaily(15, '2026-09-25')], count: 2 },
    { points: [septemberWeek()], count: 1 },
    { points: [septemberDaily()], count: 1 },
    { points: [septemberWeek(), septemberDaily(null)], count: 1 },
    {
      points: [
        septemberWeek(),
        { ...septemberDaily(), source_kind: 'unknown' },
      ],
      count: 2,
    },
  ];
  const catalog = loadI18n().translations.fr;
  for (const { points, count } of cases) {
    const harness = mountTrendChart({
      measurements: [],
      temperatures: points,
      startDate: '2026-09-01',
      endDate: '2026-09-30',
      labels: { ...temperatureLabels(catalog), temperatureLocale: 'fr' },
    });
    let nodes = harness.render();
    assert.equal(temperatureControls(nodes).length, count);
    const values = points.filter(
      (point) => point.average_temperature_c != null,
    );
    const displayedValues = [];
    for (let index = 0; index < count; index++) {
      temperatureControls(nodes)[index].props.onMouseEnter();
      nodes = harness.render();
      const text = nodeText(chartTooltip(nodes));
      const valueNode = chartNodes(chartTooltip(nodes)).find(
        (node) => node.type === 'span' && hasClass(node, 'is-temperature'),
      );
      displayedValues.push(
        nodeText(chartNodes(valueNode).find((node) => node.type === 'strong')),
      );
      assert.ok(!text.includes(catalog.temperatureMultipleSources));
    }
    assert.deepEqual(
      displayedValues.sort(),
      values
        .map((point) =>
          point.week || point.source_kind
            ? `${point.average_temperature_c} °C`
            : `${point.average_temperature_c.toFixed(1).replace('.', ',')} °C`,
        )
        .sort(),
    );
  }
  // Clipping a weekly anchor to a daily point must not create a shared tooltip.
  const nodes = mountTrendChart({
    measurements: [],
    temperatures: [septemberWeek(), septemberDaily(15, '2026-09-25')],
    startDate: '2026-09-25',
    endDate: '2026-09-30',
    labels: temperatureLabels(catalog),
  }).render();
  assert.equal(temperatureControls(nodes).length, 2);
  assert.equal(temperatureChoices(nodes).length, 2);
});

test('the shared one-decimal formatter localizes numeric text without units', () => {
  for (const [locale, zero, rounded, negative] of [
    ['en', '0.0', '21.3', '-2.3'],
    ['fr', '0,0', '21,3', '-2,3'],
    ['ja', '0.0', '21.3', '-2.3'],
  ]) {
    const { format } = environmentFormat.createOneDecimalFormatter(locale);
    assert.deepEqual(
      [format(0), format(21.25), format(-2.25)],
      [zero, rounded, negative],
    );
  }
});

test('daily temperature and sorted complete bounds share one localized tooltip and accessible value', () => {
  for (const language of ['fr', 'en', 'ja']) {
    const catalog = loadI18n().translations[language];
    const decimal = language === 'fr' ? ',' : '.';
    const zero = `0${decimal}0 °C`;
    const daily = {
      date: '2026-01-08',
      average_temperature_c: 0,
      zone_id: 7,
      zone_name: 'Cold room',
    };
    const bounds = { min_temperature_c: 0, max_temperature_c: 2.25 };
    const cases = [
      [
        {
          ...daily,
          average_temperature_c: 21,
          min_temperature_c: 22.3,
          max_temperature_c: 19.5,
        },
        `21${decimal}0 °C (19${decimal}5 – 22${decimal}3 °C)`,
      ],
      [{ ...daily, ...bounds }, `${zero} (0${decimal}0 – 2${decimal}3 °C)`],
      [{ ...daily, max_temperature_c: 0, min_temperature_c: null }, zero],
      [{ ...daily, min_temperature_c: 0 }, zero],
      [{ ...daily, ...bounds, max_temperature_c: Infinity }, zero],
      [{ ...daily, ...bounds, source_kind: 'unknown' }, '0', false],
      [{ ...septemberWeek(15), ...bounds }, '15', false],
    ];
    for (const [point, value, isDaily = true] of cases) {
      const harness = mountTrendChart({
        temperatures: [point],
        startDate: '2026-01-01',
        endDate: '2026-09-30',
        labels: { ...temperatureLabels(catalog), temperatureLocale: language },
      });
      const [control] = temperatureControls(harness.render());
      const label = catalog.temperature;
      const accessibleValue = isDaily ? value : `${value} °C`;
      assert.ok(
        control.props['aria-label'].includes(`${label}: ${accessibleValue}`),
      );
      assert.equal(
        control.props['aria-label'].includes('('),
        value.includes('('),
      );
      control.props.onFocus();
      const tooltip = chartTooltip(harness.render());
      const valueRow = chartNodes(tooltip).find(
        (node) => node.type === 'span' && hasClass(node, 'is-temperature'),
      );
      assert.equal(nodeText(valueRow), accessibleValue);
      assert.deepEqual(
        chartNodes(valueRow)
          .filter((node) => node.type === 'strong')
          .map(nodeText),
        [accessibleValue.replace(/ \(.*\)$/, '')],
      );
    }
  }
});

test('coincident same-day same-value zones retain separate native temperature buttons and details', () => {
  const harness = mountTrendChart({
    temperatures: [
      {
        date: '2026-01-08',
        average_temperature_c: 22,
        zone_id: 7,
        zone_name: 'Cold room',
        min_temperature_c: 0,
        max_temperature_c: 23,
      },
      {
        date: '2026-01-08',
        average_temperature_c: 22,
        zone_id: 8,
        zone_name: 'Warm room',
        min_temperature_c: 21,
        max_temperature_c: 24,
      },
    ],
    labels: {
      ...temperatureLabels(loadI18n().translations.en),
      temperatureLocale: 'en',
    },
  });
  const choices = (nodes) =>
    nodes.filter(
      (node) =>
        node.type === 'button' &&
        hasClass(node, 'bio-trend-event-choice') &&
        hasClass(node, 'is-temperature'),
    );
  let nodes = harness.render();
  const points = temperatureControls(nodes);
  assert.equal(points.length, 2);
  assert.equal(new Set(points.map((node) => node.key)).size, 2);
  const dots = points.map(temperatureMarker);
  assert.equal(markerX(dots[0]), markerX(dots[1]));
  assert.equal(
    markerY(dots[0]),
    markerY(dots[1]),
    'Native alternatives must not jitter the scientific coordinates',
  );
  assert.equal(choices(nodes).length, 2);
  for (const [index, room] of ['Cold room', 'Warm room'].entries()) {
    let button = choices(nodes)[index];
    assert.equal(
      button.props.type,
      'button',
      'Enter/Space activation is provided by a native button',
    );
    assert.equal(button.key, points[index].key);
    assert.equal(button.props['aria-label'], points[index].props['aria-label']);
    const visibleValue = index
      ? '22.0 °C (21.0 – 24.0 °C)'
      : '22.0 °C (0.0 – 23.0 °C)';
    assert.ok(
      button.props['aria-label'].includes(visibleValue),
      'The accessible name carries the localized value',
    );
    assert.ok(
      nodeText(button).includes(visibleValue),
      'The button shows the same localized value as its accessible name',
    );
    assert.ok(nodeText(button).includes(room));
    button.props.onMouseEnter();
    assert.ok(
      nodeText(chartTooltip(harness.render())).includes(visibleValue),
      'Hover shows the value without a location line',
    );
    button.props.onMouseLeave();
    assert.equal(chartTooltip(harness.render()), undefined);
    button.props.onFocus();
    assert.ok(nodeText(chartTooltip(harness.render())).includes(visibleValue));
    button.props.onBlur();
    assert.equal(chartTooltip(harness.render()), undefined);
    button.props.onClick();
    nodes = harness.render();
    assert.ok(nodeText(chartTooltip(nodes)).includes(visibleValue));
    assert.ok(
      choices(nodes).every(
        (node) => !('aria-pressed' in node.props),
        'Choosing an overlapping reading never pins it',
      ),
    );
    assert.equal(selectionGuide(nodes), undefined);
    button = choices(nodes)[index];
    button.props.onKeyDown(keyEvent('Escape'));
    nodes = harness.render();
    assert.equal(chartTooltip(nodes), undefined);
    assert.equal(selectionGuide(nodes), undefined);
  }
  temperatureLegend(nodes).props.onClick();
  assert.equal(choices(harness.render()).length, 0);
});

test('location changes use the shared movement translation in every chart entry point', () => {
  const trackingSource = readFileSync(
    new URL('../src/components/BoxTrackingChart.tsx', import.meta.url),
    'utf8',
  );
  const exportSource = readFileSync(
    new URL('../src/components/ExportsView.tsx', import.meta.url),
    'utf8',
  );
  const overviewSource = readFileSync(
    new URL('../src/utils/overviewChartLabels.ts', import.meta.url),
    'utf8',
  );
  assert.match(
    trackingSource,
    /movement: createTranslator\(language\)\('movementEvent'\)/,
  );
  assert.match(exportSource, /events=\{historyProjection\.events\}/);
  assert.match(exportSource, /projectBoxHistory\(/);
  assert.match(
    exportSource,
    /movement: translations\[language\]\.movementEvent/,
  );
  assert.match(overviewSource, /movement: t\('movementEvent'\)/);
  for (const source of [chartSource, trackingSource, exportSource]) {
    assert.doesNotMatch(source, /['"](?:Transferts?|Transfers?)['"]/);
  }
  assert.match(chartSource, /movement: string;/);

  for (const [language, expected] of [
    ['fr', 'Déplacement'],
    ['en', 'Move'],
  ]) {
    const locale = loadI18n().translations[language];
    assert.equal(locale.movementEvent, expected);
    assert.match(
      locale.adminTransferTitle,
      language === 'fr' ? /Transfert/ : /Transfer/,
    );
    const jsx = (type, props) => ({ type, props });
    const renderedChart = compile(chartSource, {
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
      react: {
        useState: (initial) => [initial, () => {}],
        useMemo: (callback) => callback(),
        useRef: (current) => ({ current }),
        useId: () => 'movement-test',
        useEffect() {},
        useLayoutEffect() {},
      },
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
    }).default({
      startDate: '2026-01-01',
      endDate: '2026-06-30',
      measurements: readings,
      temperatures: [
        { date: '2026-01-01', average_temperature_c: 0 },
        { date: '2026-01-02', average_temperature_c: 22 },
      ],
      locations: [
        { id: 1, name: 'A', startsAt: '2026-01-01', endsAt: '2026-03-01' },
        { id: 2, name: 'B', startsAt: '2026-03-01', endsAt: null },
      ],
      events: [
        { id: 3, date: '2026-02-01', title: expected, kind: 'movement' },
      ],
      labels: {
        temperature: locale.temperature,
        temperatureLocale: language,
        chartTitle: 'Chart',
        empty: 'Empty',
        ephyrae: 'Ephyrae',
        location: 'Location',
        locationChange: locale.locationPeriodChange,
        missingReading: 'Missing',
        movement: locale.movementEvent,
        polyps: 'Polyps',
      },
    });
    const nodes = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      nodes.push(node);
      visit(node.props?.children);
    }
    visit(renderedChart);
    assert.equal(
      nodes.filter(
        (node) => node.props?.className === 'bio-trend-location-band',
      ).length,
      0,
    );
    const temperaturePoints = nodes.filter(
      (node) => node.props?.className === 'bio-trend-temperature-point',
    );
    assert.equal(temperaturePoints.length, 2);
    assert.ok(
      temperaturePoints[0].props['aria-label'].includes(
        `${locale.temperature}: ${language === 'fr' ? '0,0' : '0.0'} °C`,
      ),
    );
    assert.equal(temperaturePoints[0].props.tabIndex, 0);
    for (const handler of ['onFocus', 'onMouseEnter', 'onClick', 'onKeyDown'])
      assert.equal(typeof temperaturePoints[0].props[handler], 'function');
    assert.equal(temperaturePaths(nodes).length, 1);
    assert.ok(
      !hasClass(temperaturePaths(nodes)[0], 'is-uncertain'),
      'Unknown zones have no recorded move to step at, so the line holds flat',
    );
    const temperatureLegend = nodes.find(
      (node) =>
        node.type === 'button' && node.props.className === 'is-temperature',
    );
    assert.equal(temperatureLegend.props['aria-pressed'], true);
    const rightAxis = nodes.find(
      (node) => node.props?.className === 'bio-trend-temperature-axis',
    );
    assert.equal(rightAxis.props['aria-label'], `${locale.temperature} (°C)`);
    const valueLabels = nodes.filter(
      (node) =>
        node.type === 'text' &&
        node.props?.className?.includes('bio-trend-value-label'),
    );
    assert.ok(
      valueLabels.some((node) =>
        node.props.className.includes('bio-trend-y-label'),
      ),
    );
    assert.ok(
      valueLabels.some(
        (node) =>
          Array.isArray(node.props.children) &&
          node.props.children.includes(' °C'),
      ),
    );
    const expectedGeometry = chart.buildGeometry(
      readings,
      [],
      [],
      '2026-01-01',
      '2026-06-30',
      false,
    );
    assert.deepEqual(
      nodes
        .filter((node) => node.props?.className === 'bio-trend-grid')
        .map((node) => node.props.y1),
      [...expectedGeometry.countTicks]
        .filter((value) => value > 0 && value < expectedGeometry.maxCount)
        .map(expectedGeometry.yCount),
    );
    const markers = nodes.filter(
      (node) => node.props?.className === 'bio-trend-event is-movement',
    );
    assert.equal(
      markers.length,
      1,
      'only the persisted movement uses the movement style',
    );
    for (const marker of markers)
      assert.ok(marker.props['aria-label'].startsWith(`${expected} `));
    const derived = nodes.filter(
      (node) => node.props?.className === 'bio-trend-event is-location-change',
    );
    assert.equal(
      derived.length,
      0,
      'derived period boundaries do not add chart markers',
    );
    const markerLabels = nodes.filter(
      (node) => node.props?.className === 'bio-trend-event-label',
    );
    assert.deepEqual(
      [...markerLabels.map((label) => label.props.children)],
      [expected.toLocaleUpperCase('fr-FR')],
    );
    assert.match(chartSource, /fillReadingTemplate\(readingCopy\.movementOn/);
    assert.match(
      chartSource,
      /accessibleTitle = `\$\{eventTitle\} - \$\{formatEventDate\(event\)\}`/,
    );
  }
});

test('phone/tablet geometry fills the available padded card content, in both chart modes', () => {
  for (const viewport of [320, 375, 390, 768, 960, 1024, 1180]) {
    // Model page/card padding, not the full viewport as drawing space.
    const contentWidth = viewport - 64;
    for (const compact of [false, true]) {
      const result = geometry(contentWidth, compact);
      assert.equal(result.width, contentWidth);
      assert.equal(result.xPosition('2026-01-01'), 44);
      assert.equal(result.xPosition('2026-06-30'), contentWidth - 62);
      assert.equal(
        result.width - result.padding.left - result.padding.right,
        contentWidth - 106,
      );
      assert.ok(result.plotHeight > 160);
      assert.ok(result.xPosition('2026-06-30') + 5.2 + 1.3 < result.width);
      assert.ok(result.yCount(0) + 5.2 + 1.3 < result.countHeight);
      assert.ok(result.yCount(1000) - 5.2 - 1.3 >= 0);
      for (const tick of result.timeTicks) {
        assert.ok(tick.x >= result.padding.left + 116);
        assert.ok(tick.x <= result.width - result.padding.right - 116);
      }
      for (let index = 1; index < result.timeTicks.length; index++) {
        assert.ok(
          result.timeTicks[index].x - result.timeTicks[index - 1].x >= 88,
        );
      }
    }
  }
});

test('responsive geometry preserves dates, the data-driven count scale, zeros and gaps', () => {
  const phone = geometry(296);
  const desktop = chart.buildGeometry(
    readings,
    locations,
    [],
    '2026-01-01',
    '2026-06-30',
    false,
  );
  // 1200 polyps are drawn on the scale, never clamped to a fixed 1000 ceiling.
  assert.equal(phone.maxCount, desktop.maxCount);
  assert.equal(phone.maxCount, chart.countAxisMaximum([1200]));
  assert.ok(phone.yCount(1200) >= phone.plotTop);
  assert.ok(phone.yCount(1200) < phone.yCount(1000));
  assert.equal(phone.yCount(0), phone.countHeight - phone.padding.bottom);
  assert.deepEqual(
    JSON.parse(JSON.stringify(phone.plottedMeasurements)),
    readings,
  );
  assert.equal(
    phone.measurementSegments.length,
    desktop.measurementSegments.length,
  );
  const fraction = (result, date) =>
    (result.xPosition(date) - result.padding.left) /
    (result.width - result.padding.left - result.padding.right);
  assert.ok(
    Math.abs(fraction(phone, '2026-01-06') - fraction(desktop, '2026-01-06')) <
      1e-12,
  );
  assert.equal(readings[0].polypCount, 0);
});

test('desktop sizing and markers stay unchanged; responsive points are modestly larger', () => {
  for (const compact of [true, false]) {
    const desktop = chart.resolveChartLayout(compact, 296, false);
    assert.equal(desktop.width, compact ? 640 : 860);
    assert.equal(desktop.countHeight, compact ? 238 : 260);
    assert.equal(desktop.pointRadius, 2.15);
    assert.equal(desktop.zeroRadius, 2.8);
    const mobile = chart.resolveChartLayout(compact, 296, true);
    assert.equal(mobile.pointRadius, 3);
    assert.equal(mobile.zeroRadius, 3.4);
  }
  assert.equal(
    chart.buildDiamondPath(20, 30, 3),
    'M20 27 L23 30 L20 33 L17 30 Z',
  );
  assert.match(
    chartSource,
    /visibleSeries\.ephyrae\s*&&\s*measurement\.ephyraeCount != null\s*&&\s*layout\.responsive/,
  );
  assert.match(chartSource, /<circle\s+className=\{`bio-trend-dot is-polyps/);
});

test('dense series keep every reading and partition hit areas instead of covering earlier points', () => {
  const dense = Array.from({ length: 31 }, (_, index) =>
    reading(
      index,
      `2026-01-${String(index + 1).padStart(2, '0')}`,
      index,
      index,
    ),
  );
  const result = geometry(296, false, dense);
  assert.equal(result.plottedMeasurements.length, 31);
  result.hitAreas.forEach((area, index) => {
    const x = result.xPosition(dense[index].date);
    assert.ok(area.width > 0 && area.width <= 44);
    assert.ok(area.left <= x && area.left + area.width >= x);
    if (index)
      assert.ok(
        result.hitAreas[index - 1].left + result.hitAreas[index - 1].width <=
          area.left + 1e-9,
      );
  });
  const tied = chart.buildMeasurementHitAreas([44, 44, 50], 44, 284, true);
  assert.ok(tied.every((area) => area.width >= 0));
  assert.match(chartSource, /data-measurement-index=\{measurementIndex\}/);
  assert.match(
    chartSource,
    /handleMeasurementKey\(keyEvent, measurementIndex\)/,
  );
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(chart.buildMeasurementHitAreas([44, 50], 44, 284, false)),
    ),
    [
      { left: 31, width: 26 },
      { left: 37, width: 26 },
    ],
  );
});

test('responsive chart measures its canvas and uses unique IDs', () => {
  assert.match(
    css,
    /\.bio-trend\.is-responsive\s*\{[^}]*--chart-location-size: 0?\.75rem/,
  );
  assert.match(chartSource, /entry\.contentRect\.width/);
  assert.match(
    chartSource,
    /canvas\.clientWidth\s*-\s*parseFloat\(style\.paddingLeft\)\s*-\s*parseFloat\(style\.paddingRight\)/,
  );
  assert.doesNotMatch(chartSource, /className="bio-trend-location-band"/);
  assert.match(chartSource, /const chartId = useId\(\)/);
  assert.doesNotMatch(chartSource, /chartId\}-location-/);
});

test('generic derived period markers are not rendered, even when recorded markers are masked', () => {
  const view = mountTrendChart({
    events: [],
    temperatures: [],
    locations: [
      {
        id: 1,
        name: 'A',
        startsAt: '2026-01-01',
        endsAt: '2026-01-10T08:00:00Z',
      },
      { id: 2, name: 'B', startsAt: '2026-01-10T09:00:00Z', endsAt: null },
    ],
  });
  const nodes = view.render();
  assert.equal(
    nodes.filter((node) => hasClass(node, 'bio-trend-event')).length,
    0,
  );
  assert.equal(
    nodes.filter((node) => hasClass(node, 'bio-trend-event-choice')).length,
    0,
  );
  assert.equal(
    nodes.filter((node) => hasClass(node, 'bio-trend-event-line')).length,
    0,
  );
  const bands = chart.buildGeometry(
    readings,
    [
      {
        id: 1,
        name: 'A',
        startsAt: '2026-01-01',
        endsAt: '2026-01-10T08:00:00Z',
      },
      { id: 2, name: 'B', startsAt: '2026-01-10T09:00:00Z', endsAt: null },
    ],
    [],
    '2026-01-01',
    '2026-01-31',
    false,
  ).locationBands;
  assert.deepEqual(
    Array.from(bands, (band) => band.name),
    ['A', 'B'],
  );
});

test('persisted movements and derived period changes stay distinct, exact and deduplicated', () => {
  const periods = [
    {
      id: 1,
      name: 'A',
      startsAt: '2026-01-01T08:00:00Z',
      endsAt: '2026-03-01T10:00:00Z',
    },
    { id: 2, name: 'B', startsAt: '2026-03-01T10:00:00Z', endsAt: null },
  ];
  const movement = (id, date, instant) => ({
    id,
    date,
    instant,
    title: 'Move',
    detail: 'A -> B',
    kind: 'movement',
  });
  const points = (events, locationList = periods) =>
    chart.buildGeometry(
      readings,
      locationList,
      events,
      '2026-01-01',
      '2026-06-30',
      false,
    ).eventPoints;
  const kinds = (events, locationList) => [
    ...points(events, locationList).map(({ event }) => event.kind),
  ];

  // Period change without any BoxMovement: derived, never labelled as a recorded movement.
  assert.deepEqual(kinds([]), ['location_change']);
  assert.equal(points([])[0].event.title, '');
  assert.equal(points([])[0].coincidesWithBoundary, false);

  // Persisted movement away from every boundary keeps its own date, with no snapping.
  const isolated = points([movement(7, '2026-02-10', '2026-02-10T09:00:00Z')]);
  const geometry = chart.buildGeometry(
    readings,
    periods,
    [],
    '2026-01-01',
    '2026-06-30',
    false,
  );
  assert.deepEqual([...isolated.map(({ event }) => event.kind)].sort(), [
    'location_change',
    'movement',
  ]);
  assert.equal(
    isolated.find(({ event }) => event.kind === 'movement').x,
    geometry.xPosition('2026-02-10'),
  );

  // Same instant: a single persisted marker, flagged as coinciding with the boundary.
  const same = points([movement(8, '2026-03-01', '2026-03-01T10:00:00Z')]);
  assert.equal(same.length, 1);
  assert.equal(same[0].event.kind, 'movement');
  assert.equal(same[0].coincidesWithBoundary, true);
  assert.equal(same[0].x, geometry.xPosition('2026-03-01'));
  // Same instant written with another UTC offset is still the same instant.
  assert.equal(
    points([movement(9, '2026-03-01', '2026-03-01T11:00:00+01:00')]).length,
    1,
  );

  // Adjacent but different timestamps: two markers, movement not moved onto the boundary.
  for (const [date, instant] of [
    ['2026-02-28', '2026-02-28T10:00:00Z'],
    ['2026-03-02', '2026-03-02T10:00:00Z'],
    ['2026-03-01', '2026-03-01T10:00:01Z'],
  ]) {
    const adjacent = points([movement(10, date, instant)]);
    assert.deepEqual(
      [...adjacent.map(({ event }) => event.kind)].sort(),
      ['location_change', 'movement'],
      instant,
    );
    assert.equal(
      adjacent.find(({ event }) => event.kind === 'movement').x,
      geometry.xPosition(date),
    );
    assert.equal(
      adjacent.find(({ event }) => event.kind === 'movement')
        .coincidesWithBoundary,
      false,
    );
  }

  // A date-only movement cannot prove it matches a timestamped boundary.
  assert.equal(points([movement(11, '2026-03-01')]).length, 2);
  // Date-only on both sides is the same instant at that precision.
  const dateOnly = [
    { id: 1, name: 'A', startsAt: '2026-01-01', endsAt: '2026-03-01' },
    { id: 2, name: 'B', startsAt: '2026-03-01', endsAt: null },
  ];
  assert.deepEqual(kinds([movement(12, '2026-03-01')], dateOnly), ['movement']);
});

test('same-day events stay separate chart controls with exact details and no badge list in both languages', () => {
  const periods = [
    {
      id: 1,
      name: 'A',
      startsAt: '2026-01-01',
      endsAt: '2026-03-01T08:00:00Z',
    },
    { id: 2, name: 'B', startsAt: '2026-03-01T08:00:00Z', endsAt: null },
  ];
  for (const language of ['fr', 'en']) {
    const locale = loadI18n().translations[language];
    let stateIndex = 0;
    const states = [];
    const jsx = (type, props) => ({ type, props });
    const component = compile(chartSource, {
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'fragment' },
      react: {
        useState(initial) {
          const index = stateIndex++;
          if (!(index in states)) states[index] = initial;
          return [
            states[index],
            (value) => {
              states[index] =
                typeof value === 'function' ? value(states[index]) : value;
            },
          ];
        },
        useMemo: (callback) => callback(),
        useRef: (current) => ({ current }),
        useId: () => 'overlap-test',
        useEffect() {},
        useLayoutEffect() {},
      },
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
    }).default;
    const props = {
      startDate: '2026-01-01',
      endDate: '2026-06-30',
      measurements: readings,
      locations: periods,
      labels: {
        chartTitle: 'Chart',
        empty: 'Empty',
        ephyrae: 'Ephyrae',
        location: 'Location',
        locationChange: locale.locationPeriodChange,
        locationChangeNote: locale.locationPeriodChangeNote,
        missingReading: 'Missing',
        movement: locale.movementEvent,
        polyps: 'Polyps',
      },
      events: [
        {
          id: 7,
          date: '2026-03-01',
          instant: '2026-03-01T10:00:00Z',
          title: locale.movementEvent,
          detail: 'A -> B',
          kind: 'movement',
        },
      ],
    };
    function render() {
      stateIndex = 0;
      const nodes = [];
      function visit(node) {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) return node.forEach(visit);
        nodes.push(node);
        visit(node.props?.children);
      }
      visit(component(props));
      return nodes;
    }
    const choices = () =>
      render().filter((node) =>
        node.props?.className?.startsWith('bio-trend-event-choice '),
      );
    const markers = () =>
      render().filter((node) =>
        node.props?.className?.startsWith('bio-trend-event is-'),
      );
    const tooltip = () =>
      render().find((node) =>
        node.props?.className?.startsWith('bio-trend-tooltip'),
      );
    assert.equal(
      choices().length,
      0,
      'period boundaries no longer compete with persisted events',
    );
    assert.equal(markers().length, 1);
    assert.equal(markers()[0].props.tabIndex, 0);
    assert.equal(
      render().filter(
        (node) =>
          node.props?.className === 'bio-trend-event is-location-change',
      ).length,
      0,
    );
    props.events.push({
      ...props.events[0],
      id: 11,
      instant: '2026-03-01T11:00:00Z',
    });
    // No badge list below the chart: every marker remains its own keyboard control.
    assert.equal(choices().length, 0);
    assert.equal(markers().length, 2);
    for (const [index, expected, time] of [
      [0, locale.movementEvent, '10:00:00 UTC'],
      [1, locale.movementEvent, '11:00:00 UTC'],
    ]) {
      const marker = markers()[index];
      assert.equal(marker.props.role, 'button');
      assert.equal(marker.props.tabIndex, 0);
      assert.equal(marker.props['aria-hidden'], undefined);
      assert.ok(marker.props['aria-label'].startsWith(expected));
      assert.ok(marker.props['aria-label'].includes(time));
      marker.props.onMouseEnter();
      assert.ok(
        tooltip().props['aria-label'].includes(time),
        'independent hover handler selects this detail',
      );
      marker.props.onMouseLeave();
      marker.props.onFocus();
      assert.ok(
        tooltip().props['aria-label'].includes(time),
        'keyboard focus selects this detail',
      );
      marker.props.onBlur();
    }
    // Only one vertical label is drawn at a shared position, so labels never overprint.
    const labels = render().filter(
      (node) => node.props?.className === 'bio-trend-event-label',
    );
    assert.equal(labels.length, 1);
    // Arbitrarily many legacy movements, including date-only records, keep independent controls.
    props.events.push(
      ...[8, 9, 10].map((id) => ({
        id,
        date: '2026-03-01',
        title: locale.movementEvent,
        kind: 'movement',
        detail: `Legacy ${id}`,
      })),
    );
    assert.equal(choices().length, 0);
    assert.equal(markers().length, 5);
    // Date-only records never gain an invented time in their accessible name.
    assert.equal(
      markers().filter((node) => !/UTC|00:00/.test(node.props['aria-label']))
        .length,
      3,
    );
    // Exact coincidence removes only the derived transition, with no duplicate controls needed.
    props.events = [
      { ...props.events[0], instant: '2026-03-01T09:00:00+01:00' },
    ];
    assert.equal(choices().length, 0);
    assert.equal(
      render().filter(
        (node) => node.props?.className === 'bio-trend-event is-movement',
      ).length,
      1,
    );
  }
  assert.doesNotMatch(css, /data-overlapping/);
  assert.match(css, /min-height: 44px/);
});

test('coincident events keep independent controls; hover and focus reveal each without click cycling', () => {
  for (const language of ['fr', 'en']) {
    const locale = loadI18n().translations[language];
    const events = [
      {
        id: 7,
        date: '2026-01-08',
        instant: '2026-01-08T10:00:01.123Z',
        detail: 'A -> B',
      },
      {
        id: 11,
        date: '2026-01-08',
        instant: '2026-01-08T11:00:00Z',
        detail: 'B -> C',
      },
      ...[8, 9, 10].map((id) => ({
        id,
        date: '2026-01-08',
        detail: `Legacy ${id}`,
      })),
    ].map((event) => ({
      ...event,
      title: locale.movementEvent,
      kind: 'movement',
    }));
    const view = mountTrendChart({
      events,
      temperatures: [],
      labels: {
        chartTitle: 'Chart',
        empty: 'Empty',
        polyps: 'Polyps',
        ephyrae: 'Ephyrae',
        location: locale.location,
        movement: locale.movementEvent,
      },
    });
    let nodes,
      markers,
      activeId = null;
    function render() {
      nodes = view.render();
      markers = nodes.filter((node) => hasClass(node, 'bio-trend-event'));
      for (const marker of markers) {
        marker.props.ref({
          focus() {
            if (activeId === marker.key) return;
            markers.find((item) => item.key === activeId)?.props.onBlur();
            activeId = marker.key;
            marker.props.onFocus();
          },
        });
      }
    }
    render();
    const coordinates = markers.map((marker) => marker.props.transform);
    assert.equal(
      new Set(coordinates).size,
      1,
      'all events retain the same scientific x position',
    );
    const axes = axisFrame(nodes),
      biology = biologyGeometry(nodes);
    // Every coincident event stays its own focusable control with its own detail.
    for (const [index, event] of events.entries()) {
      const marker = markers[index];
      markers.find((item) => item.key === activeId)?.props.onBlur();
      marker.props.onMouseEnter();
      render();
      assert.equal(
        chartTooltip(nodes).props['aria-label'],
        marker.props['aria-label'],
        'hover reveals this event, not the topmost sibling',
      );
      assert.ok(
        nodeText(chartTooltip(nodes)).includes(
          event.detail.replace(/ -> /g, ' → '),
        ),
      );
      marker.props.onMouseLeave();
      assert.equal(chartTooltip(view.render()), undefined);
      markers.find((item) => item.key === activeId)?.props.onBlur();
      activeId = marker.key;
      marker.props.onFocus();
      render();
      assert.equal(marker.props.tabIndex, 0);
      assert.equal(
        chartTooltip(nodes).props['aria-label'],
        marker.props['aria-label'],
        'keyboard focus reveals this event',
      );
    }
    // A click on the shared target never cycles to another event's detail.
    const focused = markers.find((marker) => marker.key === activeId);
    const click = clickEvent();
    markers.at(-1).props.onClick(click);
    render();
    assert.equal(click.stopped, true);
    assert.equal(
      chartTooltip(nodes).props['aria-label'],
      focused.props['aria-label'],
      'click does not steal the focused event detail',
    );
    assert.ok(nodeText(chartTooltip(nodes)).includes(events[4].detail));
    assert.deepEqual(
      markers.map((marker) => marker.props.transform),
      coordinates,
    );
    assert.equal(axisFrame(nodes), axes);
    assert.equal(biologyGeometry(nodes), biology);
    assert.equal(
      nodes.filter((node) => hasClass(node, 'bio-trend-event-choice')).length,
      0,
    );
    const focusedBeforeEscape = activeId;
    const escapeEvent = keyEvent('Escape');
    markers
      .find((marker) => marker.key === activeId)
      .props.onKeyDown(escapeEvent);
    render();
    assert.equal(escapeEvent.prevented, true);
    assert.equal(
      chartTooltip(nodes),
      undefined,
      'Escape clears hover and focus detail',
    );
    assert.equal(
      activeId,
      focusedBeforeEscape,
      'Escape never blurs the focused SVG control',
    );
    // Enter and Space stay inert: they never pin a detail.
    for (const key of ['Enter', ' ']) {
      const activate = keyEvent(key);
      markers.at(-1).props.onKeyDown(activate);
      render();
      assert.equal(activate.prevented ?? false, false);
      assert.equal(chartTooltip(nodes), undefined);
    }
  }
});
test('event hit targets paint above same-day record rectangles without taking over the whole record area', () => {
  for (const kind of [
    'movement',
    'historical_reconstruction',
    'deactivation',
    'reactivation',
  ]) {
    const marker = {
      id: 'event-1',
      kind,
      date: '2026-01-08',
      title: 'Event detail',
      detail: 'Origin → Destination',
      ...(kind === 'historical_reconstruction'
        ? { intervalStart: '2026-01-05', intervalEnd: '2026-01-11' }
        : { instant: '2026-01-08T10:00:00Z' }),
    };
    const view = mountTrendChart({
      measurements: [reading(1, marker.date, 0, 0)],
      temperatures: [],
      events: [marker],
    });
    let nodes = view.render();
    const record = nodes.find((node) =>
      hasClass(node, 'bio-trend-measurement'),
    );
    const event = nodes.find((node) => hasClass(node, 'bio-trend-event'));
    const recordHit = chartNodes(record).find((node) =>
      hasClass(node, 'bio-trend-hit-area'),
    );
    const eventHit = chartNodes(event).find((node) =>
      hasClass(node, 'bio-trend-event-hit-area'),
    );
    const eventX = Number(event.props.transform.match(/translate\(([^ ]+)/)[1]);
    const eventY = Number(event.props.transform.match(/ ([^)]+)\)/)[1]);
    assert.ok(
      nodes.indexOf(recordHit) < nodes.indexOf(eventHit),
      'SVG paint order gives the marker the shared target',
    );
    assert.match(
      css,
      /\.bio-trend-event-hit-area\s*\{[^}]*stroke-width: 14;[^}]*pointer-events: stroke;/,
    );
    const recordTop = recordHit.props.y,
      recordBottom = recordTop + recordHit.props.height;
    assert.ok(
      eventHit.props.y1 + eventY <= recordTop &&
        eventHit.props.y2 + eventY >= recordBottom,
    );
    assert.ok(
      recordHit.props.x <= eventX &&
        recordHit.props.x + recordHit.props.width >= eventX,
    );
    assert.ok(
      recordHit.props.width > 14,
      'record retains a pointer target beside the event stroke',
    );
    const interval = chartNodes(event).find((node) =>
      hasClass(node, 'bio-trend-event-interval'),
    );
    if (interval)
      assert.equal(
        interval.props.pointerEvents,
        'none',
        'decorative week spans cannot intercept records',
      );
    for (const control of [record, event]) {
      assert.equal(control.props.role, 'button');
      assert.equal(control.props.tabIndex, 0);
      control.props.onFocus();
      nodes = view.render();
      assert.ok(chartTooltip(nodes));
      // Enter and Space never pin anything: focus alone keeps the detail open.
      control.props.onKeyDown(keyEvent('Enter'));
      nodes = view.render();
      assert.ok(chartTooltip(nodes));
      assert.ok(!hasClass(chartTooltip(nodes), 'is-pinned'));
      control.props.onKeyDown(keyEvent('Escape'));
      assert.equal(chartTooltip(view.render()), undefined);
      control.props.onBlur();
      assert.equal(chartTooltip(view.render()), undefined);
    }
    assert.equal(
      view.render().filter((node) => hasClass(node, 'bio-trend-event-choice'))
        .length,
      0,
    );
  }
  // This checks SVG paint order and target extents, not native browser hit testing.
});

test('recorded temperature steps stay at their owner before or after weekly anchors without backtracking', () => {
  const temperatures = [
    {
      date: '2026-02-12',
      average_temperature_c: 0,
      week: {
        id: 7,
        year: 2026,
        number: 7,
        start: '2026-02-09',
        end: '2026-02-15',
        valueText: '0',
      },
    },
    {
      date: '2026-02-19',
      average_temperature_c: 10,
      week: {
        id: 8,
        year: 2026,
        number: 8,
        start: '2026-02-16',
        end: '2026-02-22',
        valueText: '10',
      },
    },
  ];
  for (const date of [
    '2026-02-10',
    '2026-02-12',
    '2026-02-16',
    '2026-02-19',
    '2026-02-20',
  ]) {
    const event = {
      id: 'movement:7',
      kind: 'movement',
      title: 'Movement',
      date,
      instant: `${date}T09:12:34Z`,
      temperatureStep: { fromReadingId: 7, toReadingId: 8 },
    };
    const before = JSON.stringify([event, temperatures]);
    const props = {
      measurements: [],
      temperatures,
      events: [event],
      startDate: '2026-02-01',
      endDate: '2026-02-28',
    };
    const geometry = chart.buildGeometry(
      [],
      [],
      [event],
      props.startDate,
      props.endDate,
      false,
      undefined,
      [],
      temperatures,
    );
    const stepX = geometry.eventPoints.find(
      (point) => point.event.id === event.id,
    ).x;
    const [fromX, toX] = geometry.plottedTemperatures.map((point) =>
      geometry.xPosition(point.date),
    );
    const view = mountTrendChart(props);
    const nodes = view.render();
    const [path] = temperaturePaths(nodes);
    assert.equal(
      path.props.d,
      `M${Math.min(fromX, stepX)},${geometry.yTemperature(0)}H${stepX}V${geometry.yTemperature(10)}H${Math.max(toX, stepX)}`,
    );
    const xs = [Math.min(fromX, stepX), stepX, Math.max(toX, stepX)];
    assert.ok(
      xs[0] <= xs[1] && xs[1] <= xs[2],
      'connector never returns to an earlier sample anchor',
    );
    const vertical = Number(path.props.d.match(/H([^V]+)V/)[1]);
    assert.equal(
      vertical,
      stepX,
      'the vertical transition matches the owning exact marker, not Thursday',
    );
    const sampleNodes = nodes.filter(
      (node) =>
        node.type === 'circle' &&
        hasClass(node, 'bio-trend-temperature-marker'),
    );
    assert.equal(sampleNodes.length, 2);
    assert.equal(geometry.plottedTemperatures[0].date, temperatures[0].date);
    assert.equal(geometry.plottedTemperatures[1].date, temperatures[1].date);
    assert.equal(geometry.plottedTemperatures[0].average_temperature_c, 0);
    assert.equal(JSON.stringify([event, temperatures]), before);
    const extended = [
      {
        date: '2026-02-05',
        average_temperature_c: 5,
        week: {
          id: 6,
          year: 2026,
          number: 6,
          start: '2026-02-02',
          end: '2026-02-08',
          valueText: '5',
        },
      },
      ...temperatures,
      {
        date: '2026-02-26',
        average_temperature_c: 15,
        week: {
          id: 9,
          year: 2026,
          number: 9,
          start: '2026-02-23',
          end: '2026-03-01',
          valueText: '15',
        },
      },
    ];
    const extendedPaths = temperaturePaths(
      view.render({ temperatures: extended }),
    );
    assert.equal(extendedPaths.length, 3);
    const previousEnd = Number(extendedPaths[0].props.d.match(/H([0-9.]+)/)[1]);
    const followingStart = Number(
      extendedPaths[2].props.d.match(/^M([^,]+),/)[1],
    );
    assert.ok(
      previousEnd <= stepX,
      'earlier connector ends no later than the exact step',
    );
    assert.ok(
      followingStart >= stepX,
      'later connector cannot start before the exact step',
    );
  }
});

test('temperature connectors never bridge unassigned periods, including short same-zone gaps and supported steps', () => {
  const daily = (date, value) => ({
    date,
    average_temperature_c: value,
    zone_id: 7,
  });
  // Consecutive days: only the location gap inside 2026-01-08 can break them.
  const points = [
    daily('2026-01-08', 0),
    daily('2026-01-09', 10),
    daily('2026-01-10', 12),
  ];
  const periods = [
    {
      id: 1,
      name: 'Same zone',
      startsAt: '2026-01-01',
      endsAt: '2026-01-08T10:00:00Z',
    },
    {
      id: 2,
      name: 'Same zone',
      startsAt: '2026-01-08T10:00:01Z',
      endsAt: null,
    },
  ];
  const before = JSON.stringify([points, periods]);
  const connections = chart.buildTemperatureConnections(
    points,
    new Map(),
    periods,
  );
  assert.equal(connections.length, 1);
  assert.equal(connections[0].from, points[1]);
  assert.equal(connections[0].to, points[2]);
  const olderUnknown = {
    id: 0,
    name: 'Legacy',
    startsAt: '2025-01-01',
    endsAt: null,
    endDateUnknown: true,
  };
  assert.equal(
    chart.buildTemperatureConnections(points, new Map(), [
      olderUnknown,
      ...periods,
    ]).length,
    1,
    'an older unknown end cannot conceal a later known gap',
  );
  const weekly = points.slice(0, 2).map((point, index) => ({
    ...point,
    week: { id: index + 1, start: point.date, end: point.date },
  }));
  assert.equal(
    chart.buildTemperatureConnections(weekly, new Map([['1:2', 100]]), periods)
      .length,
    0,
    'a supported reconstructed step cannot fill an actual unassigned gap',
  );
  const step = chart.buildTemperatureConnections(
    weekly,
    new Map([['1:2', 100]]),
  );
  assert.equal(
    step[0].stepX,
    100,
    'supported historical steps survive without lifecycle gaps',
  );
  assert.equal(
    chart.buildTemperatureConnections(points, new Map(), [periods[0]]).length,
    0,
    'a closed final period does not imply continued location temperature',
  );
  const contiguous = [
    { ...periods[0], endsAt: periods[1].startsAt },
    periods[1],
  ];
  assert.equal(
    chart.buildTemperatureConnections(points, new Map(), contiguous).length,
    2,
  );
  assert.equal(
    chart.buildTemperatureConnections(
      [daily('2026-01-07', 0), ...points.slice(1)],
      new Map(),
      contiguous,
    ).length,
    1,
    'contiguous periods still never bridge a day without data',
  );
  const lifecycle = [
    {
      id: 'stop',
      kind: 'deactivation',
      date: '2026-01-08',
      instant: periods[0].endsAt,
    },
    {
      id: 'resume',
      kind: 'reactivation',
      date: '2026-01-08',
      instant: periods[1].startsAt,
    },
  ];
  assert.equal(
    chart.buildTemperatureConnections(points, new Map(), [], lifecycle).length,
    1,
  );
  const view = mountTrendChart({
    measurements: [],
    temperatures: points,
    locations: periods,
    events: lifecycle,
  });
  const nodes = view.render();
  assert.equal(
    nodes.filter((node) => hasClass(node, 'bio-trend-temperature-point'))
      .length,
    3,
  );
  assert.equal(
    nodes.filter(
      (node) => node.type === 'path' && hasClass(node, 'is-temperature'),
    ).length,
    1,
  );
  assert.equal(
    JSON.stringify([points, periods]),
    before,
    'zero and every source sample remain intact',
  );
});

test('deactivation gaps preserve only the interrupted count and temperature connections', () => {
  const dates = ['2026-01-07', '2026-01-08', '2026-01-09', '2026-01-10'];
  const measurements = dates.map((date, index) =>
    reading(index + 1, date, index, 0),
  );
  const temperatures = dates.map((date) => ({
    date,
    average_temperature_c: 20,
    zone_id: 7,
  }));
  const stopped = {
    id: 'stop',
    kind: 'deactivation',
    date: dates[1],
    instant: `${dates[1]}T10:00:00Z`,
  };
  const resumed = {
    id: 'resume',
    kind: 'reactivation',
    date: dates[1],
    instant: `${dates[1]}T12:00:00Z`,
  };
  const previous = {
    id: 1,
    name: 'Synthetic zone',
    startsAt: '2026-01-01',
    endsAt: stopped.instant,
  };
  const next = { ...previous, id: 2, startsAt: resumed.instant, endsAt: null };
  const cases = [
    {
      name: 'next stay alone is not reactivation evidence',
      stays: [previous, next],
      events: [stopped],
      open: true,
    },
    {
      name: 'dated audit bounds gap at the earlier next stay',
      stays: [previous, next],
      events: [
        stopped,
        { ...resumed, date: dates[3], instant: `${dates[3]}T12:00:00Z` },
      ],
    },
    {
      name: 'reported unpaired reactivation plus next stay reconnects',
      stays: [previous, next],
      events: [stopped, resumed],
    },
    { name: 'dated reactivation alone', stays: [], events: [stopped, resumed] },
    {
      name: 'dated reactivation precedes next stay',
      stays: [{ ...next, startsAt: '2026-01-12T12:00:00Z' }],
      events: [stopped, resumed],
    },
    {
      name: 'no resumption evidence',
      stays: [previous],
      events: [stopped],
      open: true,
    },
  ];
  for (const { name, stays, events, open } of cases) {
    const geometry = chart.buildGeometry(
      measurements,
      stays,
      events,
      '2026-01-01',
      '2026-01-31',
      false,
      chart.resolveChartLayout(false),
    );
    assert.deepEqual(
      Array.from(geometry.polypSegments, (segment) =>
        Array.from(segment, (point) => point.date),
      ),
      open
        ? [[dates[0], dates[1]], [dates[2]], [dates[3]]]
        : [dates.slice(0, 2), dates.slice(2)],
      name,
    );
    assert.deepEqual(
      Array.from(
        chart.buildTemperatureConnections(
          temperatures,
          new Map(),
          stays,
          events,
        ),
        ({ from, to }) => [from.date, to.date],
      ),
      open ? [] : [dates.slice(2)],
      name,
    );
  }
});

test('event dates preserve exact seconds and offsets without inventing historical times', () => {
  const event = (instant) => ({
    id: 1,
    title: 'Move',
    date: '2026-03-01',
    instant,
  });
  assert.match(
    chart.formatEventDate(event('2026-03-01T08:00:01.123Z')),
    /08:00:01\.123 UTC$/,
  );
  assert.equal(
    chart.formatEventDate(event('2026-03-01T09:00:00+01:00')),
    chart.formatEventDate(event('2026-03-01T08:00:00Z')),
  );
  assert.doesNotMatch(chart.formatEventDate(event(undefined)), /UTC|00:00/);
});

test('period change and movement notes are translated but not shown in the movement tooltip', () => {
  for (const language of ['fr', 'en']) {
    const locale = loadI18n().translations[language];
    for (const key of [
      'locationPeriodChange',
      'locationPeriodChangeNote',
      'movementAtPeriodBoundaryNote',
    ])
      assert.ok(locale[key], `${language}.${key}`);
    assert.notEqual(locale.locationPeriodChange, locale.movementEvent);
  }
  assert.doesNotMatch(chartSource, /labels\.locationChangeNote/);
  assert.doesNotMatch(chartSource, /labels\.movementAtBoundaryNote/);
  assert.doesNotMatch(chartSource, /closestBoundary/);
  assert.match(
    css,
    /\.bio-trend-event\.is-location-change \.bio-trend-event-line/,
  );
});

const tracking = compile(
  `${readFileSync(new URL('../src/components/BoxTrackingChart.tsx', import.meta.url), 'utf8')}\nexport { prepareSharedChartData };`,
  {
    react: {},
    'react/jsx-runtime': {},
    '../i18n': {},
    '../utils/chartWindow': utility('chartWindow'),
    '../utils/biologicalTimeline': utility('biologicalTimeline'),
    '../utils/chartBiology': utility('chartBiology', {
      './environmentFormat': environmentFormat,
    }),
    './BiologicalTrendChart': chart,
    './ChartWindowControls': {},
    '../hooks/useTemperatureHistory': {},
    './TemperatureHistoryStatus': {},
    '../hooks/useHistoricalTemperatures': {},
    './HistoricalTemperatureStatus': {},
    '../utils/historicalTemperature': {},
    '../hooks/useTemperatureSetpoints': {},
    '../utils/setpointTemperature': {},
    '../hooks/useBoxHistory': {},
    '../utils/boxHistory': utility('boxHistory'),
    './BoxHistoryStatus': {},
    './BoxTrackingChart.module.css': { default: { root: 'tracking' } },
  },
);

function withParisCalendar(callback) {
  const previous = process.env.TZ;
  try {
    process.env.TZ = 'Europe/Paris';
    assert.equal(new Date('2026-10-03T22:00:00Z').getDate(), 4);
    callback();
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

const rangeEvent = (date) => ({
  id: date,
  date,
  instant: date.length > 10 ? date : undefined,
  title: 'Move',
  kind: 'movement',
});
const prepareRange = (events, start, end) =>
  tracking.prepareSharedChartData(
    { measurements: [], polypStates: [] },
    [],
    events,
    start,
    end,
  ).events;

test('tracking zoom retains offscreen step owners and clips each edge without an early diagonal or marker', () => {
  const temperatures = [
    {
      date: '2026-02-12',
      average_temperature_c: 15,
      week: {
        id: 7,
        year: 2026,
        number: 7,
        start: '2026-02-09',
        end: '2026-02-15',
        valueText: '15',
      },
    },
    {
      date: '2026-02-19',
      average_temperature_c: 10,
      week: {
        id: 8,
        year: 2026,
        number: 8,
        start: '2026-02-16',
        end: '2026-02-22',
        valueText: '10',
      },
    },
  ];
  for (const [date, startDate, endDate, side, plateau] of [
    ['2026-02-20', '2026-02-09', '2026-02-19', 'right', 15],
    ['2026-02-10', '2026-02-11', '2026-02-22', 'left', 10],
  ]) {
    const owner = {
      id: 'movement:7',
      kind: 'movement',
      title: 'Movement',
      date,
      instant: `${date}T09:12:34Z`,
      temperatureStep: { fromReadingId: 7, toReadingId: 8 },
    };
    const before = JSON.stringify([owner, temperatures]);
    const full = tracking.prepareSharedChartData(
      { measurements: [], polypStates: [] },
      [],
      [owner],
      '2026-02-01',
      '2026-02-28',
    );
    const view = mountTrendChart({ ...full, temperatures });
    const fullNodes = view.render();
    const marker = fullNodes.find((node) => hasClass(node, 'bio-trend-event'));
    assert.ok(marker);
    marker.props.onMouseEnter();
    assert.ok(chartTooltip(view.render()));
    const narrowed = tracking.prepareSharedChartData(
      { measurements: [], polypStates: [] },
      [],
      [owner],
      startDate,
      endDate,
    );
    assert.equal(
      narrowed.events.length,
      1,
      'preparation preserves semantic metadata even though the owner is offscreen',
    );
    assert.equal(narrowed.events[0], owner);
    const geometry = chart.buildGeometry(
      [],
      [],
      narrowed.events,
      startDate,
      endDate,
      false,
      undefined,
      [],
      temperatures,
    );
    assert.equal(
      geometry.eventPoints.length,
      0,
      'geometry still filters offscreen markers',
    );
    const nodes = view.render(narrowed);
    assert.equal(
      chartTooltip(nodes),
      undefined,
      'hidden owner cannot retain a hovered detail',
    );
    assert.equal(
      nodes.filter((node) => hasClass(node, 'bio-trend-event')).length,
      0,
    );
    assert.equal(
      nodes.filter((node) => hasClass(node, 'bio-trend-event-choice')).length,
      0,
    );
    assert.equal(
      temperatureControls(nodes).length,
      2,
      'both real weekly observations remain visible',
    );
    const [path] = temperaturePaths(nodes);
    assert.ok(path);
    const stepX = geometry.xPosition(owner.instant);
    const [fromX, toX] = geometry.plottedTemperatures.map((point) =>
      geometry.xPosition(point.date),
    );
    assert.equal(
      path.props.d,
      `M${Math.min(fromX, stepX)},${geometry.yTemperature(15)}H${stepX}V${geometry.yTemperature(10)}H${Math.max(toX, stepX)}`,
    );
    assert.doesNotMatch(
      path.props.d,
      /L/,
      'zoom cannot replace the known step with a diagonal',
    );
    const clip = nodes.find((node) => node.type === 'clipPath');
    assert.equal(path.props.clipPath, `url(#${clip.props.id})`);
    const bounds = chartNodes(clip).find((node) => node.type === 'rect').props;
    assert.equal(bounds.x, geometry.padding.left);
    // Only time is clipped; a reading on an axis bound keeps its full stroke.
    assert.equal(bounds.y, geometry.plotTop - chart.TEMPERATURE_CLIP_BLEED);
    assert.equal(
      bounds.width,
      geometry.width - geometry.padding.right - geometry.padding.left,
    );
    assert.equal(
      bounds.height,
      geometry.plotHeight + 2 * chart.TEMPERATURE_CLIP_BLEED,
    );
    const [pathStart, originY, pivot, destinationY, pathEnd] = path.props.d
      .match(/^M([^,]+),([^H]+)H([^V]+)V([^H]+)H(.+)$/)
      .slice(1)
      .map(Number);
    const visiblePlateaus = [
      { start: pathStart, end: pivot, y: originY },
      { start: pivot, end: pathEnd, y: destinationY },
    ]
      .filter(
        (segment) =>
          segment.start < bounds.x + bounds.width && segment.end > bounds.x,
      )
      .map((segment) => segment.y);
    assert.deepEqual(
      visiblePlateaus,
      [geometry.yTemperature(plateau)],
      'only the correct plateau survives the viewport clip',
    );
    if (side === 'right') {
      assert.ok(stepX > bounds.x + bounds.width);
      assert.ok(fromX >= bounds.x && fromX < bounds.x + bounds.width);
    } else {
      assert.ok(stepX < bounds.x);
      assert.ok(toX > bounds.x && toX <= bounds.x + bounds.width);
    }
    const restored = view.render(full);
    assert.equal(
      restored.filter((node) => hasClass(node, 'bio-trend-event')).length,
      1,
    );
    assert.equal(
      temperaturePaths(restored)[0].props.d,
      temperaturePaths(fullNodes)[0].props.d,
    );
    assert.equal(
      JSON.stringify([owner, temperatures]),
      before,
      'zoom changes neither samples nor owner evidence',
    );
  }
});

test('tracking zoom preserves lifecycle gap metadata with both markers outside the window', () => {
  const events = [
    {
      id: 'stop',
      kind: 'deactivation',
      date: '2026-02-08',
      instant: '2026-02-08T10:00:00Z',
      title: 'Deactivation',
    },
    {
      id: 'resume',
      kind: 'reactivation',
      date: '2026-02-23',
      instant: '2026-02-23T10:00:00Z',
      title: 'Reactivation',
    },
  ];
  const temperatures = [
    { date: '2026-02-12', average_temperature_c: 0, zone_id: 7 },
    { date: '2026-02-19', average_temperature_c: 10, zone_id: 7 },
    { date: '2026-02-26', average_temperature_c: 10, zone_id: 7 },
    { date: '2026-02-27', average_temperature_c: 12, zone_id: 7 },
  ];
  const before = JSON.stringify([events, temperatures]);
  const prepare = (start, end) =>
    tracking.prepareSharedChartData(
      { measurements: [], polypStates: [] },
      [],
      events,
      start,
      end,
    );
  const narrowed = prepare('2026-02-09', '2026-02-20');
  assert.deepEqual(
    Array.from(narrowed.events, (event) => event.id),
    ['stop', 'resume'],
  );
  const view = mountTrendChart({ ...narrowed, temperatures });
  let nodes = view.render();
  assert.equal(
    nodes.filter((node) => hasClass(node, 'bio-trend-event')).length,
    0,
  );
  assert.equal(temperatureControls(nodes).length, 2);
  assert.equal(
    temperaturePaths(nodes).length,
    0,
    'offscreen lifecycle evidence still prevents a false temperature connection',
  );
  nodes = view.render(prepare('2026-02-24', '2026-02-28'));
  assert.equal(
    nodes.filter((node) => hasClass(node, 'bio-trend-event')).length,
    0,
  );
  assert.equal(
    temperaturePaths(nodes).length,
    1,
    'the offscreen reactivation ends the gap rather than hiding later connections',
  );
  assert.equal(JSON.stringify([events, temperatures]), before);
});

for (const [label, date, included] of [
  ['selected end date', '2026-10-03T12:00:00Z', true],
  ['last millisecond of end date', '2026-10-03T23:59:59.999+02:00', true],
  ['midnight after end date', '2026-10-04T00:00:00+02:00', false],
  ['after end date', '2026-10-04T12:00:00Z', false],
  ['before start date', '2026-10-01T23:59:59.999+02:00', false],
  ['midnight on start date', '2026-10-02T00:00:00+02:00', true],
  ['another explicit UTC offset', '2026-10-04T00:59:59.999+03:00', true],
  ['UTC previous date but Paris start date', '2026-10-01T22:30:00Z', true],
  ['UTC end date but Paris following date', '2026-10-03T22:30:00Z', false],
  ['date-only end date', '2026-10-03', true],
  ['date-only before start', '2026-10-01', false],
  ['date-only after end', '2026-10-04', false],
]) {
  test(`inclusive chart range: ${label}`, () =>
    withParisCalendar(() => {
      const event = rangeEvent(date);
      const prepared = prepareRange([event], '2026-10-02', '2026-10-03');
      const geometry = chart.buildGeometry(
        [],
        [],
        [event],
        '2026-10-02',
        '2026-10-03',
        false,
      );
      assert.equal(prepared.length, Number(included), 'tracking preparation');
      assert.equal(
        geometry.eventPoints.length,
        Number(included),
        'shared export/overview geometry',
      );
      if (included) {
        assert.equal(prepared[0], event);
        assert.equal(geometry.eventPoints[0].event, event);
        assert.equal(
          geometry.eventPoints[0].event.date,
          date,
          'full timestamp retained',
        );
        assert.equal(geometry.eventPoints[0].event.instant, event.instant);
        assert.equal(
          geometry.eventPoints[0].x,
          geometry.xPosition(date),
          'existing positioning unchanged',
        );
      }
    }));
}

test('inclusive range uses the next local midnight across DST rather than a fixed 24 hours', () =>
  withParisCalendar(() => {
    for (const [start, end, last, next] of [
      [
        '2026-10-24',
        '2026-10-25',
        '2026-10-25T22:59:59.999Z',
        '2026-10-25T23:00:00Z',
      ],
      [
        '2026-03-28',
        '2026-03-29',
        '2026-03-29T21:59:59.999Z',
        '2026-03-29T22:00:00Z',
      ],
    ]) {
      const events = [rangeEvent(last), rangeEvent(next)];
      assert.deepEqual(
        Array.from(prepareRange(events, start, end), (event) => event.date),
        [last],
      );
      assert.deepEqual(
        Array.from(
          chart.buildGeometry([], [], events, start, end, false).eventPoints,
          ({ event }) => event.date,
        ),
        [last],
      );
    }
  }));

test('end-date filtering retains exact-instant deduplication and date-only derived transitions', () =>
  withParisCalendar(() => {
    const periods = [
      {
        id: 1,
        name: 'A',
        startsAt: '2026-10-01',
        endsAt: '2026-10-03T12:00:00Z',
      },
      { id: 2, name: 'B', startsAt: '2026-10-03T12:00:00Z', endsAt: null },
    ];
    const points = (events, locations = periods) =>
      chart.buildGeometry(
        [],
        locations,
        events,
        '2026-10-02',
        '2026-10-03',
        false,
      ).eventPoints;
    const movement = rangeEvent('2026-10-03T15:00:00+03:00');
    const exact = points(prepareRange([movement], '2026-10-02', '2026-10-03'));
    assert.equal(exact.length, 1);
    assert.equal(exact[0].event, movement);
    assert.equal(exact[0].coincidesWithBoundary, true);
    assert.equal(
      points([rangeEvent('2026-10-03T12:00:00.001Z')]).length,
      2,
      'one millisecond apart is not deduplicated',
    );
    assert.equal(
      points([rangeEvent('2026-10-03')]).length,
      2,
      'date-only does not prove an exact timestamp match',
    );
    const historical = points(
      [],
      periods.map((period) => ({
        ...period,
        startsAt: period.startsAt.slice(0, 10),
        endsAt: period.endsAt?.slice(0, 10) ?? null,
      })),
    );
    assert.equal(historical.length, 1);
    assert.equal(historical[0].event.kind, 'location_change');
    assert.equal(historical[0].event.date, '2026-10-03');
    assert.equal(
      historical[0].event.instant,
      undefined,
      'no historical time invented',
    );
  }));

test('the count axis adapts to the plotted counts with 0 as the real baseline and whole-number ticks', () => {
  assert.equal(chart.countAxisMaximum([]), chart.MIN_COUNT_AXIS_MAX);
  assert.equal(
    chart.countAxisMaximum([0, 0, 0]),
    chart.MIN_COUNT_AXIS_MAX,
    'all zeros stay on a readable 0 baseline',
  );
  assert.equal(
    chart.countAxisMaximum([null, undefined, NaN, 3]),
    4,
    'missing counts are ignored, never read as 0',
  );
  assert.equal(chart.countAxisMaximum([7]), 8);
  assert.equal(chart.countAxisMaximum([250, 500]), 500);
  assert.ok(chart.countAxisMaximum([1200]) >= 1200);
  for (const [values, top] of [
    [[reading(1, '2026-01-02', 0, 0)], 4],
    [[reading(1, '2026-01-02', 0, 0), reading(2, '2026-01-03', 3, null)], 4],
    [[reading(1, '2026-01-02', 12, 40)], 40],
    [[reading(1, '2026-01-02', 1200, 1000)], chart.countAxisMaximum([1200])],
  ]) {
    for (const compact of [false, true]) {
      const result = chart.buildGeometry(
        values,
        [],
        [],
        '2026-01-01',
        '2026-01-31',
        compact,
      );
      assert.equal(result.maxCount, top);
      assert.equal(
        result.yCount(0),
        result.countHeight - result.padding.bottom,
        '0 sits on the baseline',
      );
      assert.equal(result.yCount(top), result.plotTop);
      assert.ok([...result.countTicks].every(Number.isInteger));
      assert.equal(result.countTicks[0], 0);
      assert.equal(result.countTicks.at(-1), top);
    }
  }
  // Counts outside the window do not shape the axis.
  const windowed = chart.buildGeometry(
    readings,
    [],
    [],
    '2026-01-01',
    '2026-01-31',
    false,
  );
  assert.equal(windowed.maxCount, 500);
  // Hiding a series does not rescale the axis.
  const view = mountTrendChart({ temperatures: [] });
  const labels = (nodes) =>
    nodes.filter((node) => hasClass(node, 'bio-trend-y-label')).map(nodeText);
  const nodes = view.render();
  const before = labels(nodes);
  nodes
    .find((node) => node.type === 'button' && hasClass(node, 'is-ephyrae'))
    .props.onClick();
  assert.deepEqual(labels(view.render()), before);
});

test('the light min/max band joins only comparable consecutive days with known extremes, including zero', () => {
  const day = (date, average, min, max, zone_id = 7) => ({
    date,
    zone_id,
    average_temperature_c: average,
    min_temperature_c: min,
    max_temperature_c: max,
  });
  const x = (date) => Number(date.slice(8));
  const y = (value) => value;
  const band = (points) =>
    chart.buildTemperatureBand(chart.buildTemperatureConnections(points), x, y);
  assert.equal(
    band([day('2026-01-01', 1, 0, 2), day('2026-01-02', 3, 2, 4)]),
    'M1,2L2,4L2,2L1,0Z',
  );
  assert.equal(
    band([day('2026-01-01', 1, 0, 2)]),
    '',
    'a single day has no band',
  );
  assert.equal(
    band([day('2026-01-01', 1, null, 2), day('2026-01-02', 3, 2, 4)]),
    '',
    'an unknown minimum is not zero',
  );
  assert.equal(
    band([day('2026-01-01', 1, 0, 2), day('2026-01-02', 3)]),
    '',
    'absent extremes leave no band',
  );
  assert.equal(
    band([day('2026-01-01', 1, 0, 2), day('2026-01-02', 3, 2, 4, 8)]),
    '',
    'a zone move does not join bands',
  );
  assert.equal(
    band([day('2026-01-01', 1, 0, 2), day('2026-01-03', 3, 2, 4)]),
    '',
    'a day without data breaks the band',
  );

  const temperatures = [
    day('2026-01-01', 20, 19.5, 20.5),
    day('2026-01-02', 21, 20, 22),
  ];
  const view = mountTrendChart({ temperatures, measurements: [] });
  let nodes = view.render();
  const bands = nodes.filter(
    (node) =>
      hasClass(node, 'probe-series-band') &&
      hasClass(node, 'bio-trend-temperature-band'),
  );
  assert.equal(bands.length, 1);
  assert.match(bands[0].props.clipPath, /^url\(#/);
  temperatureLegend(nodes).props.onClick();
  nodes = view.render();
  assert.equal(
    nodes.filter((node) => hasClass(node, 'bio-trend-temperature-band')).length,
    0,
    'the band follows the temperature toggle',
  );
});
