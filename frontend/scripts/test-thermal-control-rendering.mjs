import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import ts from 'typescript';
import { loadI18n } from './i18n-runtime-test-helper.mjs';
import { zoneChartReadings } from './zone-chart-test-harness.mjs';

function load(path, imports = {}, globals = {}, extra = '') {
  const { outputText } = ts.transpileModule(
    readFileSync(new URL(path, import.meta.url), 'utf8') + extra,
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  );
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    Intl,
    Date,
    ...globals,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `Unexpected import: ${name}`);
      return imports[name];
    },
  });
  return exports;
}

const catalogs = loadI18n().translations;
const probeStatus = load('../src/utils/probeStatus.ts');
const environment = load('../src/utils/environmentFormat.ts');
const start = Date.parse('2026-11-04T22:17:00Z');
const end = start + 4 * 3_600_000;
const metrics = (mean, deviation, min, max) => ({
  mean_temperature_c: mean,
  target_deviation_c: deviation,
  min_temperature_c: min,
  max_temperature_c: max,
  contributing_probe_count: mean == null ? 0 : 1,
  measurement_count: mean == null ? 0 : 2,
});
const payload = (overrides = {}) => ({
  zone_id: 17,
  start: new Date(start).toISOString(),
  end: new Date(end).toISOString(),
  resolution_minutes: 1,
  target_temperature_c: 20,
  probes: [
    {
      id: 2,
      code: 'P2',
      location: 'Shelf 2',
      is_active: true,
      sampling_interval_seconds: 60,
      points: [
        [start, 12, null, null],
        [start + 60_000, 35, null, null],
      ],
    },
  ],
  probe_average: [
    [start, 12, 1],
    [start + 60_000, 35, 1],
  ],
  summary: metrics(23.4, 3.4, 0, 40),
  ...overrides,
});
const zone = (overrides = {}) => ({
  id: 17,
  organization: { id: 1 },
  target_temperature_c: '99',
  probes: [
    { id: 1, is_collected: false },
    { id: 2, is_collected: true },
  ],
  latest_temperature: {
    date: '2026-11-03',
    average_temperature_c: 91,
    min_temperature_c: 89,
    max_temperature_c: 93,
    measurement_count: 12,
  },
  ...overrides,
});

function text(node) {
  if (Array.isArray(node)) return node.map(text).join('');
  if (React.isValidElement(node)) return text(node.props.children);
  return node == null || typeof node === 'boolean' ? '' : String(node);
}
function find(node, predicate) {
  if (Array.isArray(node))
    return node.flatMap((child) => find(child, predicate));
  if (!React.isValidElement(node)) return [];
  return [
    ...(predicate(node) ? [node] : []),
    ...find(node.props.children, predicate),
  ];
}
const noop = () => null;

// Commit effects only after the fixture attaches refs, as React does for DOM nodes.
function loadView(path, imports, globals = {}, exportName = 'default') {
  const slots = [];
  const effects = [];
  let cursor = 0;
  let props;
  let tree;
  const effect = (run, deps) => {
    const index = cursor++;
    const previous = slots[index];
    if (
      previous?.deps.length !== deps.length ||
      !deps.every((value, i) => Object.is(value, previous.deps[i]))
    ) {
      effects.push(() => {
        previous?.cleanup?.();
        slots[index] = { deps, cleanup: run() };
      });
    }
  };
  const hooks = {
    useId: () => `test-id-${cursor++}`,
    useState(initial) {
      const index = cursor++;
      if (!(index in slots))
        slots[index] = typeof initial === 'function' ? initial() : initial;
      return [
        slots[index],
        (next) => {
          slots[index] = typeof next === 'function' ? next(slots[index]) : next;
        },
      ];
    },
    useRef(initial) {
      const index = cursor++;
      slots[index] ??= { current: initial };
      return slots[index];
    },
    useEffect: effect,
    useLayoutEffect: effect,
  };
  const extra = exportName === 'default' ? '' : `\nexport { ${exportName} };`;
  const component = load(
    path,
    { react: hooks, 'react/jsx-runtime': jsxRuntime, ...imports },
    globals,
    extra,
  )[exportName];
  return {
    get tree() {
      return tree;
    },
    render(next = props) {
      props = next;
      cursor = 0;
      effects.length = 0;
      tree = component(props);
      return this;
    },
    commit() {
      effects.forEach((run) => {
        run();
      });
    },
    nodes(predicate) {
      return find(tree, predicate);
    },
  };
}

function translator(language) {
  return (key) => {
    const value = catalogs[language][key];
    assert.equal(typeof value, 'string', `Missing ${language} copy: ${key}`);
    return value;
  };
}

function summaryView(language, currentZone = zone()) {
  let retries = 0;
  const state = {
    data: payload(),
    error: null,
    isLoading: false,
    retry() {
      retries++;
    },
  };
  const t = translator(language);
  const view = loadView('../src/components/ZoneThermalSummary.tsx', {
    '../hooks/useThermalMonitoring': {
      default(received) {
        assert.equal(received, currentZone);
        return state;
      },
    },
    '../utils/environmentFormat': environment,
  }).render({ zone: currentZone, t });
  return Object.assign(view, {
    state,
    t,
    values: () => view.nodes((node) => node.type === 'dd').map(text),
    statuses: () => view.nodes((node) => node.props.role === 'status'),
    getRetries: () => retries,
  });
}

const ThermalSummary = () => null;
const ProbeChart = () => null;
const ModalPortal = () => null;
const Icon = () => null;
const zonesPath = '../src/components/ZonesView.tsx';

function panel({
  language,
  currentZone = zone(),
  canRecord = true,
  available = true,
  error = null,
} = {}) {
  const document = { documentElement: { lang: language } };
  const chart = zoneChartReadings({ data: payload() });
  const chartCalls = [];
  const hasCollectedProbe = currentZone.probes.some(
    (probe) => probe.is_collected,
  );
  let retries = 0;
  const imports = {
    '../api/client': {},
    '../utils/errors': {},
    '../utils/dateFormat': load('../src/utils/dateFormat.ts', {}, { document }),
    '../utils/probeStatus': probeStatus,
    '../hooks/useProbeMonitoring': {
      default(received, initial) {
        assert.equal(received, currentZone);
        assert.equal(initial, chart.initial);
        return {
          monitoring: {
            has_collected_probes: hasCollectedProbe,
            manual_entry_available: available,
            last_reading_at: null,
          },
          error,
          revalidate() {
            retries++;
          },
        };
      },
    },
    './ZoneThermalSummary': { default: ThermalSummary },
    './ZoneProbeCharts': {
      ZoneProbeChart: ProbeChart,
      useZoneChartReadings(received, enabled) {
        chartCalls.push({ zone: received, enabled });
        return chart;
      },
    },
    './ZoneMovementHistory': { ZoneRecentMovements: noop },
    './BoxTrackingPreview': { default: noop },
    './DetailBackButton': { default: noop },
    './PageLoader': { default: noop },
    './ModalPortal': { default: ModalPortal },
    './PolypbaseIcon': { default: Icon },
  };
  const t = translator(language);
  const view = loadView(
    zonesPath,
    imports,
    { document },
    'TemperatureControlPanel',
  ).render({
    zone: currentZone,
    canRecordManualTemperature: canRecord,
    onRecordManualTemperature() {
      assert.fail('The temperature test must not write');
    },
    t,
  });
  return Object.assign(view, {
    t,
    chart,
    chartCalls,
    chartNodes: () => view.nodes((node) => node.type === ProbeChart),
    chartProps: () => view.nodes((node) => node.type === ProbeChart)[0].props,
    modals: () =>
      view.nodes((node) => node.type.name === 'TemperatureEntryModal'),
    loadModal: (window) =>
      loadView(
        zonesPath,
        imports,
        { document, window },
        'TemperatureEntryModal',
      ),
    getRetries: () => retries,
  });
}

for (const language of ['fr', 'en', 'ja']) {
  test(`${language}: thermal facts use the backend snapshot, not chart curves or zone aggregates`, () => {
    const view = summaryView(language);
    const [window] = view.nodes((node) => node.props.role === 'group');
    const [label] = find(
      window,
      (node) => node.props.id === window.props['aria-labelledby'],
    );
    assert.equal(text(label), view.t('thermalMonitoringPeriod'));
    assert.deepEqual(
      view.nodes((node) => node.type === 'dt').map(text),
      [
        'targetTemperature',
        'temperatureAverage',
        'thermalMonitoringDeviation',
        'thermalMonitoringExtrema',
      ].map(view.t),
    );
    assert.deepEqual(find(window, (node) => node.type === 'dd').map(text), [
      '23.4°C',
      '+3.4°C',
      '0.0°C / 40.0°C',
    ]);
    assert.deepEqual(view.values(), [
      '20.0°C',
      '23.4°C',
      '+3.4°C',
      '0.0°C / 40.0°C',
    ]);
    for (const fallback of [
      '12.0°C',
      '35.0°C',
      '99.0°C',
      '91.0°C',
      '89.0°C',
      '93.0°C',
    ]) {
      assert.ok(
        !text(view.tree).includes(fallback),
        `Unexpected fallback: ${fallback}`,
      );
    }
    assert.deepEqual(view.statuses(), []);
  });

  test(`${language}: zeros are measurements, and null or missing facts do not fall back`, () => {
    const view = summaryView(language);
    view.state.data = payload({
      target_temperature_c: 0,
      summary: metrics(0, 0, 0, 0),
    });
    view.render();
    assert.deepEqual(view.values(), [
      '0.0°C',
      '0.0°C',
      '0.0°C',
      '0.0°C / 0.0°C',
    ]);
    for (const summary of [metrics(null, null, null, null), undefined]) {
      view.state.data = payload({ target_temperature_c: null, summary });
      view.render();
      assert.deepEqual(view.values(), ['-', '-', '-', '- / -']);
    }
  });

  test(`${language}: negative deviation comes from the summary and an absent target is not inferred`, () => {
    const view = summaryView(language);
    view.state.data = payload({
      target_temperature_c: 22,
      summary: metrics(18.6, -1.4, 0, 40),
    });
    view.render();
    assert.deepEqual(view.values(), [
      '22.0°C',
      '18.6°C',
      '−1.4°C',
      '0.0°C / 40.0°C',
    ]);
    view.state.data = payload({
      target_temperature_c: null,
      summary: metrics(18.6, null, 0, 40),
    });
    view.render();
    assert.deepEqual(view.values(), ['-', '18.6°C', '-', '0.0°C / 40.0°C']);
  });

  test(`${language}: loading, empty and error differ; retry has no stale facts`, () => {
    const view = summaryView(language);
    const missing = ['-', '-', '-', '- / -'];
    assert.deepEqual(view.values(), [
      '20.0°C',
      '23.4°C',
      '+3.4°C',
      '0.0°C / 40.0°C',
    ]);
    const loading = () => {
      Object.assign(view.state, { data: null, error: null, isLoading: true });
      view.render();
      assert.equal(view.tree.props['aria-busy'], true);
      assert.deepEqual(view.values(), missing);
      assert.deepEqual(view.statuses(), []);
      assert.deepEqual(
        view.nodes((node) => node.type === 'button'),
        [],
      );
    };
    loading();
    Object.assign(view.state, {
      data: payload({
        target_temperature_c: null,
        summary: metrics(null, null, null, null),
      }),
      isLoading: false,
    });
    view.render();
    assert.equal(view.tree.props['aria-busy'], false);
    assert.deepEqual(view.values(), missing);
    assert.deepEqual(view.statuses(), []);
    Object.assign(view.state, {
      data: null,
      error: 'Private transport details',
    });
    view.render();
    assert.equal(view.tree.props['aria-busy'], false);
    assert.deepEqual(view.values(), missing);
    const statuses = view.statuses();
    assert.equal(statuses.length, 1);
    assert.equal(
      text(statuses[0]),
      view.t('temperatureRecentError') + view.t('probeRetry'),
    );
    assert.ok(!text(view.tree).includes(view.state.error));
    const [retry] = find(
      statuses[0],
      (node) => node.type === 'button' && text(node) === view.t('probeRetry'),
    );
    retry.props.onClick();
    assert.equal(view.getRetries(), 1);
    loading();
    Object.assign(view.state, {
      data: payload({
        target_temperature_c: 19,
        summary: metrics(18, -1, 15, 21),
      }),
      isLoading: false,
    });
    view.render();
    assert.equal(view.tree.props['aria-busy'], false);
    assert.deepEqual(view.values(), [
      '19.0°C',
      '18.0°C',
      '−1.0°C',
      '15.0°C / 21.0°C',
    ]);
    assert.deepEqual(view.statuses(), []);
  });

  test(`${language}: collected probes put the manual action and thermal summary in the chart slots`, () => {
    const currentZone = zone();
    const view = panel({ language, currentZone });
    assert.equal(view.chartNodes().length, 1);
    const { action, chart, summary, zone: chartZone, t } = view.chartProps();
    assert.equal(chart, view.chart);
    assert.equal(chartZone, currentZone);
    assert.equal(t, view.t);
    assert.deepEqual(view.chartCalls, [{ zone: currentZone, enabled: true }]);
    assert.equal(action.type, 'button');
    assert.equal(action.props.type, 'button');
    assert.equal(action.props['aria-label'], t('manualTemperatureAction'));
    assert.equal(action.props.title, t('probeManualFallbackAction'));
    assert.equal(action.props.children.type, Icon);
    assert.equal(action.props.children.props.name, 'plus');
    const summaries = find(summary, (node) => node.type === ThermalSummary);
    assert.equal(summaries.length, 1);
    assert.equal(summaries[0].props.zone, currentZone);
    assert.equal(summaries[0].props.t, t);
    assert.equal(summaries[0].props.lastReading, t('probeNoReadingYet'));
    assert.deepEqual(
      view.nodes(
        (node) => node.type === 'section' || node.type === ThermalSummary,
      ),
      [],
    );
  });

  test(`${language}: manual entry opens a focused dialog and restores focus on cancel`, () => {
    const view = panel({ language });
    view.commit();
    assert.deepEqual(view.modals(), []);
    const { action } = view.chartProps();
    action.props.onClick();
    view.render().commit();
    assert.equal(view.chartProps().action, null);
    const [modal] = view.modals();
    const listeners = new Map();
    const dialogView = view
      .loadModal({
        addEventListener: (event, handler) => listeners.set(event, handler),
        removeEventListener: (event) => listeners.delete(event),
      })
      .render(modal.props);
    assert.equal(dialogView.tree.type, ModalPortal);
    const [dialog] = dialogView.nodes((node) => node.props.role === 'dialog');
    assert.equal(dialog.props['aria-modal'], 'true');
    assert.equal(dialog.props.tabIndex, -1);
    const [title] = find(
      dialog,
      (node) => node.props.id === dialog.props['aria-labelledby'],
    );
    assert.equal(text(title), view.t('manualTemperatureTitle'));
    let dialogFocused = 0;
    dialog.ref.current = {
      focus(options) {
        assert.equal(options.preventScroll, true);
        dialogFocused++;
      },
    };
    dialogView.commit();
    assert.equal(dialogFocused, 1);
    assert.equal(typeof listeners.get('keydown'), 'function');
    const [date] = dialogView.nodes(
      (node) => node.type === 'input' && node.props.type === 'date',
    );
    assert.ok(date.props.value);
    assert.ok(!date.props.autoFocus);
    const temperatureInput = () =>
      dialogView.nodes(
        (node) => node.type === 'input' && node.props.type === 'number',
      )[0];
    assert.equal(temperatureInput().props.value, '');
    temperatureInput().props.onChange({ target: { value: '0' } });
    view.render();
    dialogView.render(view.modals()[0].props);
    assert.equal(temperatureInput().props.value, '0');
    const [cancel] = dialogView.nodes(
      (node) => node.type === 'button' && text(node) === view.t('cancel'),
    );
    cancel.props.onClick();
    view.render();
    assert.deepEqual(view.modals(), []);
    let restored = 0;
    const restoredAction = view.chartProps().action;
    const trigger = {
      focus() {
        restored++;
      },
    };
    restoredAction.ref.current = trigger;
    view.commit();
    assert.equal(restored, 1);
    assert.equal(view.chartNodes().length, 1);
    restoredAction.props.onClick();
    restoredAction.ref.current = null;
    view.render().commit();
    assert.equal(view.modals()[0].props.value, '');
    dialogView.render(view.modals()[0].props).commit();
    listeners.get('keydown')({ key: 'Escape' });
    view.render();
    view.chartProps().action.ref.current = trigger;
    view.commit();
    assert.deepEqual(view.modals(), []);
    assert.equal(restored, 2);
  });

  test(`${language}: manual action for collected probes requires capability and permission`, () => {
    for (const canRecord of [false, true]) {
      for (const available of [false, true]) {
        const view = panel({ language, canRecord, available });
        const { action } = view.chartProps();
        if (canRecord && available)
          assert.equal(
            action.props['aria-label'],
            view.t('manualTemperatureAction'),
          );
        else assert.equal(action, null);
      }
    }
  });

  test(`${language}: a probe monitoring error offers its own retry without replacing the summary`, () => {
    const error = 'Private transport details';
    const view = panel({ language, error });
    const { summary } = view.chartProps();
    const statuses = find(summary, (node) => node.props.role === 'status');
    assert.equal(statuses.length, 1);
    assert.equal(
      text(statuses[0]),
      view.t('probeMonitoringError') + view.t('probeRetry'),
    );
    assert.ok(!text(summary).includes(error));
    assert.equal(
      find(summary, (node) => node.type === ThermalSummary).length,
      1,
    );
    const [retry] = find(
      statuses[0],
      (node) => node.type === 'button' && text(node) === view.t('probeRetry'),
    );
    retry.props.onClick();
    assert.equal(view.getRetries(), 1);
  });

  test(`${language}: manual-only and uninstrumented zones use a compact section without a chart`, () => {
    for (const probes of [[], [{ id: 1, is_collected: false }]]) {
      const currentZone = zone({ probes });
      const view = panel({ language, currentZone });
      assert.deepEqual(view.chartNodes(), []);
      assert.deepEqual(view.chartCalls, [
        { zone: currentZone, enabled: false },
      ]);
      const sections = view.nodes((node) => node.type === 'section');
      assert.equal(sections.length, 1);
      const [section] = sections;
      assert.ok(
        section.props.className.split(' ').includes('zone-temperature-section'),
      );
      assert.deepEqual(find(section, (node) => node.type === 'h2').map(text), [
        view.t('temperatureControl'),
      ]);
      const [action] = find(section, (node) => node.type === 'button');
      assert.equal(
        action.props['aria-label'],
        view.t('manualTemperatureAction'),
      );
      assert.equal(action.props.title, view.t('manualTemperatureAction'));
      const summaries = find(section, (node) => node.type === ThermalSummary);
      assert.equal(summaries.length, 1);
      assert.equal(summaries[0].props.zone, currentZone);
      assert.equal(summaries[0].props.lastReading, undefined);
    }
  });
}
