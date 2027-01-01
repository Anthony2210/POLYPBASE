import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import ts from 'typescript';

import { loadI18n } from './i18n-runtime-test-helper.mjs';
import { zoneChartReadings } from './zone-chart-test-harness.mjs';

function loadModule(path, imports = {}, globals = {}, extra = '') {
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
    URLSearchParams,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `Unexpected import: ${name}`);
      return imports[name];
    },
    ...globals,
  });
  return exports;
}

const thermalZoneOrdering = loadModule('../src/utils/thermalZoneOrdering.ts');

// Explicit render/commit phases exercise the frame before passive effects.
// Browser focus, touch and screen-reader behavior still require browser QA.
function harness(
  path,
  imports = {},
  globals = {},
  extra = '',
  exportName = 'default',
) {
  const slots = [];
  let cursor = 0;
  let effects = new Map();
  const sameDeps = (a, b) =>
    a &&
    b &&
    a.length === b.length &&
    a.every((value, i) => Object.is(value, b[i]));
  const scheduleEffect = (effect, deps) => {
    const index = cursor++;
    if (!sameDeps(slots[index]?.deps, deps))
      effects.set(index, { effect, deps });
  };
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots))
        slots[index] = {
          value: typeof initial === 'function' ? initial() : initial,
        };
      return [
        slots[index].value,
        (next) => {
          slots[index].value =
            typeof next === 'function' ? next(slots[index].value) : next;
        },
      ];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useId() {
      return `probe-test-${cursor++}`;
    },
    useMemo(factory, deps) {
      const index = cursor++;
      if (!sameDeps(slots[index]?.deps, deps))
        slots[index] = { deps, value: factory() };
      return slots[index].value;
    },
    useCallback(callback, deps) {
      return hooks.useMemo(() => callback, deps);
    },
    useEffect: scheduleEffect,
    useLayoutEffect: scheduleEffect,
  };
  const component = loadModule(
    path,
    { react: hooks, 'react/jsx-runtime': jsxRuntime, ...imports },
    globals,
    extra,
  )[exportName];
  let props;
  let tree;
  return {
    get tree() {
      return tree;
    },
    render(next = props) {
      props = next;
      cursor = 0;
      effects = new Map();
      tree = component(props);
      return tree;
    },
    commit() {
      for (const [index, { effect, deps }] of effects) {
        slots[index]?.cleanup?.();
        slots[index] = { deps, cleanup: effect() };
      }
      effects = new Map();
    },
    unmount() {
      slots.forEach((slot) => {
        slot?.cleanup?.();
      });
    },
    find(predicate) {
      function visit(node) {
        if (Array.isArray(node)) return node.flatMap(visit);
        if (!React.isValidElement(node)) return [];
        if (stateStubFns.has(node.type)) return visit(node.type(node.props));
        // Include the slots passed from the panel to the probe chart.
        return [
          ...(predicate(node) ? [node] : []),
          ...visit(node.props.children),
          ...visit(node.props.lastReading),
          ...visit(node.props.manualFallback),
          ...visit(node.props.monitoringStatus),
        ];
      }
      return visit(tree);
    },
  };
}

const stateStubs = {
  EmptyState: ({ title, action, canAct = true }) =>
    React.createElement(
      'div',
      { role: 'status' },
      React.createElement('strong', null, title),
      action && canAct
        ? React.createElement(
            'button',
            { ref: action.buttonRef, type: 'button', onClick: action.onClick },
            action.label,
          )
        : null,
    ),
  InlineError: ({ title, message, retryLabel, onRetry }) =>
    React.createElement(
      'section',
      { role: 'alert' },
      React.createElement('h3', null, title),
      React.createElement('p', null, message),
      onRetry && retryLabel
        ? React.createElement(
            'button',
            { type: 'button', onClick: onRetry },
            retryLabel,
          )
        : null,
    ),
  LoadingState: ({ label }) =>
    React.createElement('div', { role: 'status', 'aria-busy': true }, label),
};
const SheetDialogStub = ({ title, onClose, t, children }) =>
  React.createElement(
    'section',
    { role: 'dialog', 'aria-modal': true },
    React.createElement(
      'header',
      null,
      React.createElement('h2', null, title),
      React.createElement(
        'button',
        { type: 'button', 'aria-label': t('close'), onClick: onClose },
        t('close'),
      ),
    ),
    children({
      initialFocusRef: { current: null },
      isBusy: false,
      close: onClose,
      submit: async (operation) => operation(),
    }),
  );
const stateStubFns = new Set([...Object.values(stateStubs), SheetDialogStub]);

const chartUtils = loadModule('../src/utils/probeChart.ts');
const PROBE_TEST_NOW = Date.parse('2026-11-30T12:00:00Z');
class FixedDate extends Date {
  static now() {
    return PROBE_TEST_NOW;
  }
}
const dateFormat = loadModule(
  '../src/utils/dateFormat.ts',
  {},
  { Date: FixedDate },
);
class ApiResourceCancelledError extends Error {}
class ApiError extends Error {
  status = 409;
}
const errors = { getErrorMessage: (error) => error.message };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const noop = () => null;
const ZoneProbeChart = () => null;

const pendingApi = () => {
  const requests = [];
  return {
    requests,
    ApiResourceCancelledError,
    apiGet(path, options) {
      return new Promise((resolve, reject) =>
        requests.push({ path, options, resolve, reject }),
      );
    },
  };
};
test('monitoring revalidates at the boundary, retains server decisions on failure and aborts late reads', async () => {
  const api = pendingApi();
  const timers = new Map();
  const events = {};
  let timerId = 0;
  const globals = {
    AbortController,
    setTimeout(fn, delay) {
      const id = ++timerId;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    document: {
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    addEventListener(name, fn) {
      events[name] = fn;
    },
    removeEventListener(name) {
      delete events[name];
    },
  };
  const view = harness(
    '../src/hooks/useProbeMonitoring.ts',
    {
      '../api/client': api,
      '../utils/errors': errors,
      '../utils/probeChart': chartUtils,
    },
    globals,
  );
  const fresh = {
    has_collected_probes: true,
    manual_entry_available: false,
    last_reading_at: new Date(Date.now() - 6 * 3600000 + 10000).toISOString(),
    fallback_after_hours: 6,
  };
  const zone = {
    id: 7,
    probes: [{ is_collected: true }],
    probe_monitoring: fresh,
  };
  view.render(zone);
  view.commit();
  api.requests[0].resolve({ monitoring: fresh });
  await tick();
  view.render();
  assert.equal(view.tree.monitoring.manual_entry_available, false);
  const timer = [...timers.values()][0];
  assert.ok(timer.delay > 0 && timer.delay <= 11000);
  timer.fn();
  assert.equal(
    view.tree.monitoring.manual_entry_available,
    false,
    'A timer cannot grant manual access',
  );
  const stale = { ...fresh, manual_entry_available: true };
  api.requests[1].resolve({ monitoring: stale });
  await tick();
  view.render();
  assert.equal(view.tree.monitoring.manual_entry_available, true);
  events.focus();
  api.requests[2].reject(new Error('Offline'));
  await tick();
  view.render();
  assert.equal(view.tree.error, 'Offline');
  assert.equal(view.tree.monitoring.manual_entry_available, true);
  view.tree.revalidate();
  view.render();
  view.commit();
  view.render();
  assert.equal(
    view.tree.monitoring.manual_entry_available,
    true,
    'Retry retains the last server status',
  );
  const late = api.requests[3];
  view.unmount();
  assert.equal(late.options.signal.aborted, true);
  late.resolve({ monitoring: fresh });
  await tick();
  view.render();
  assert.equal(view.tree.monitoring.manual_entry_available, true);
});

function manualEntry({
  connected = true,
  writable = true,
  granted = true,
  lastReading = null,
  omitMonitoring = false,
  onRecordManualTemperature,
} = {}) {
  const capability = {
    monitoring: {
      has_collected_probes: connected,
      manual_entry_available: granted,
      last_reading_at: lastReading,
    },
    error: null,
    isLoading: false,
    revalidate() {
      capability.isLoading = true;
    },
  };
  const chart = zoneChartReadings({});
  const chartEnabled = [];
  const now = PROBE_TEST_NOW;
  class TestDate extends Date {
    static now() {
      return now;
    }
  }
  const globals = { Date: TestDate };

  const imports = {
    '../api/client': { ApiError, ApiResourceCancelledError },
    '../hooks/useProbeMonitoring': { default: () => capability },
    '../hooks/useIsDesktopApp': {},
    '../hooks/useIsPhoneLayout': {},
    './SheetHeader': {},
    './ZoneBoxesTable': {},
    '../hooks/useLocationSheetResource': {},
    './LocationSheetHeader': {},
    './LocationSheetDialogs': { SheetDialog: SheetDialogStub },
    './LocationPage.module.css': { default: { root: 'location-page-root' } },
    './ZonesView.module.css': { default: { root: 'zones-view-root' } },
    './LocationSheetDialogs.module.css': {
      default: {
        actions: 'actions',
        form: 'form',
        measurementFields: 'measurement-fields',
      },
    },
    './LocationSalinityDialog': {},
    '../utils/dateFormat': {
      ...dateFormat,
      getDocumentLocale: () => 'fr-FR',
      formatDisplayDateTime: (value) => value,
    },
    '../utils/errors': errors,
    '../utils/thermalZoneOrdering': thermalZoneOrdering,
    './ZoneProbeCharts': {
      ZoneProbeChart,
      useZoneChartReadings: (_zone, enabled) => {
        chartEnabled.push(enabled);
        return chart;
      },
    },
    './ZoneMovementHistory': { ZoneRecentMovements: noop },
    './BoxTrackingPreview': { default: noop },
    './DetailBackButton': { default: noop },
    './ModalPortal': { default: noop },
    './PageLoader': { default: noop },
    './PolypbaseIcon': { default: noop },
    './states': stateStubs,
  };
  const path = '../src/components/ZonesView.tsx';
  const panel = harness(
    path,
    imports,
    globals,
    '\nexport { TemperatureControlPanel };',
    'TemperatureControlPanel',
  );
  const listeners = new Map();
  const modal = harness(
    path,
    imports,
    {
      window: {
        addEventListener: (name, handler) => listeners.set(name, handler),
        removeEventListener: (name) => listeners.delete(name),
      },
    },
    '\nexport { TemperatureEntryModal };',
    'TemperatureEntryModal',
  );
  const { translations } = loadI18n();
  const copy = translations.fr;
  const zone = {
    id: 7,
    target_temperature_c: '22.50',
    probes: connected
      ? [
          {
            id: 11,
            code: 'QA-P11',
            probe_type: 'temperature',
            location: 'North',
            is_active: true,
            is_collected: true,
          },
        ]
      : [],
  };
  if (!omitMonitoring) zone.probe_monitoring = { ...capability.monitoring };
  panel.render({
    zone,
    // The panel reads the current assignments; model them as the zone's probes.
    assignedProbes: zone.probes ?? [],
    assignmentsLoading: false,
    assignmentRevision: 0,
    renderHeader: (action) => action,
    canRecordManualTemperature: writable,
    onRecordManualTemperature,
    t: (key) => copy[key],
  });
  panel.commit();
  const action = () =>
    panel.find(
      (node) =>
        node.type === 'button' &&
        node.props.children === 'Saisir une température',
    )[0];
  const editor = () =>
    panel.find((node) => node.type.name === 'TemperatureEntryModal')[0];
  return {
    panel,
    modal,
    listeners,
    action,
    editor,
    capability,
    chartEnabled,
    ZoneProbeChart,
  };
}

test('only scoped monitoring supplies the latest reading and its elapsed age', () => {
  const timestamp = '2026-11-30T11:41:00Z';
  const { panel, capability } = manualEntry({ granted: false });
  const times = () => panel.find((node) => node.type === 'time');
  assert.equal(times().length, 0);
  for (const last_reading_at of ['invalid', timestamp]) {
    capability.monitoring = { ...capability.monitoring, last_reading_at };
    panel.render();
    assert.equal(times().length, last_reading_at === timestamp ? 1 : 0);
  }
  assert.equal(times()[0].props.dateTime, timestamp);
  assert.match(times()[0].props.children, /lundi 30 novembre/);
  const lastReading = panel.find(
    (node) => node.props.className === 'zone-probe-last-reading',
  )[0].props.children;
  assert.equal(lastReading[0], 'Dernière mesure reçue : ');
  assert.equal(lastReading.at(-1), ' (il y a 19 min)');
  capability.error = 'Offline';
  panel.render();
  assert.equal(times()[0].props.dateTime, timestamp);
  capability.monitoring = { ...capability.monitoring, last_reading_at: null };
  panel.render();
  assert.equal(times().length, 0);
});

test('disconnected zones show the empty state without a chart or setpoint', () => {
  for (const [writable, granted] of [
    [true, true],
    [false, true],
    [true, false],
  ]) {
    const { panel, action, chartEnabled } = manualEntry({
      connected: false,
      writable,
      granted,
      lastReading: '2026-11-30T11:41:00Z',
    });
    const [section] = panel.find((node) => node.type === 'section');
    const sectionChildren = section.props.children;
    assert.equal(sectionChildren[0].props.children.type, 'h2');
    assert.equal(sectionChildren[1].props.title, 'Aucune sonde connectée.');
    assert.equal(Boolean(action()), writable);
    if (writable) assert.equal(action().props.disabled, !granted);
    assert.deepEqual(chartEnabled, [false]);
    assert.equal(
      panel.find(
        (node) =>
          node.type === ZoneProbeChart ||
          node.type === 'time' ||
          (typeof node.props.children === 'string' &&
            /22[.,]50|Consigne/.test(node.props.children)),
      ).length,
      0,
    );
  }
});

test('connected fallback requires write permission and a current server grant', () => {
  const staleReading = '2026-11-29T12:00:00Z';
  for (const [writable, granted] of [
    [true, true],
    [false, true],
    [true, false],
  ]) {
    const { panel, action, capability } = manualEntry({
      writable,
      granted,
      lastReading: staleReading,
    });
    const fallback = () =>
      panel.find(
        (node) =>
          node.props.children === 'Les sondes ne transmettent plus de données.',
      );
    assert.equal(Boolean(action()), writable);
    if (writable) assert.equal(action().props.disabled, !granted);
    assert.equal(fallback().length, Number(writable && granted));
    capability.error = 'Offline';
    panel.render();
    if (writable) {
      assert.equal(
        action().props.disabled,
        true,
        'A failed refresh blocks writes but keeps the fallback mounted',
      );
    } else {
      assert.equal(action(), undefined);
    }
    assert.equal(fallback().length, Number(writable && granted));
    assert.equal(panel.find((node) => node.props.role === 'alert').length, 1);
  }
});

test('a zone payload without probe_monitoring is unknown, not "no connected probe"', () => {
  const { panel, action, chartEnabled } = manualEntry({ omitMonitoring: true });
  const headings = panel.find((node) => node.type === 'h2');
  assert.equal(headings.length, 1);
  assert.equal(headings[0].props.children, 'Mesures des sondes');
  const texts = [];
  const collect = (node) => {
    if (Array.isArray(node)) return node.forEach(collect);
    if (node == null || typeof node === 'boolean') return;
    if (typeof node === 'string') return texts.push(node);
    if (React.isValidElement(node)) collect(node.props.children);
  };
  collect(panel.tree);
  assert.ok(
    !texts.includes('Aucune sonde connectée.'),
    'An unknown status must not claim that no probe is connected',
  );
  assert.equal(action().props.disabled, true);
  assert.deepEqual(chartEnabled, [false]);
});

test('manual entry renders through the shared dialog and returns focus on cancel', () => {
  const { panel, modal, action, editor } = manualEntry({
    connected: false,
  });
  action().props.onClick();
  panel.render();
  panel.commit();
  assert.equal(action().props.disabled, true);
  modal.render(editor().props);
  const [dialog] = modal.find((node) => node.props.role === 'dialog');
  assert.equal(dialog.props['aria-modal'], true);
  assert.equal(
    dialog.props.children[0].props.children[0].props.children,
    'Saisir une température',
  );
  assert.ok(modal.find((node) => node.props.type === 'date')[0].props.value);
  assert.ok(modal.find((node) => node.props.type === 'number')[0].ref);
  assert.equal(
    modal.find((node) => node.props.type === 'number')[0].props.value,
    '',
  );
  const cancel = modal.find(
    (node) => node.type === 'button' && node.props.children === 'Annuler',
  )[0];
  cancel.props.onClick();
  panel.render();
  assert.equal(editor(), undefined);
  let restored = false;
  action().ref.current = {
    focus: ({ preventScroll }) => {
      restored = preventScroll;
    },
  };
  panel.commit();
  assert.equal(restored, true);
  modal.unmount();
});

test('manual entry submits zero, preserves the exact 409, and blocks another write while revalidating', async () => {
  const detail =
    'La température de cet emplacement provient de ses sondes, qui transmettent encore des mesures récentes.';
  const writes = [];
  const { panel, modal, action, editor, capability, ZoneProbeChart } =
    manualEntry({
      onRecordManualTemperature(zoneId, payload) {
        writes.push({ zoneId, payload });
        throw new ApiError(detail);
      },
    });
  action().props.onClick();
  panel.render();
  panel.commit();
  editor().props.onValueChange('0');
  panel.render();
  await editor().props.onSubmit({ preventDefault() {} });
  panel.render();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].zoneId, 7);
  assert.equal(writes[0].payload.temperature_c, '0');
  assert.equal(editor().props.value, '0');
  assert.equal(capability.isLoading, true);
  modal.render(editor().props);
  assert.equal(
    modal.find((node) => node.props.role === 'alert')[0].props.children,
    detail,
  );
  assert.equal(
    modal.find((node) => node.props.type === 'submit')[0].props.disabled,
    true,
  );
  await editor().props.onSubmit({ preventDefault() {} });
  assert.equal(writes.length, 1);
  editor().props.onCancel();
  panel.render();
  assert.equal(
    action().props.disabled,
    true,
    'The action stays mounted but disabled while the status is revalidated',
  );
  let headingFocused = false;
  panel.find(
    (node) => node.type === ZoneProbeChart,
  )[0].props.headingRef.current = {
    focus: () => {
      headingFocused = true;
    },
  };
  panel.commit();
  assert.equal(headingFocused, true);
});

test('probe empty states have distinct FR, EN and JA copy', () => {
  const { translations } = loadI18n();
  for (const language of ['fr', 'en', 'ja']) {
    const copy = translations[language];
    assert.ok(copy.probeNoConnectedProbe);
    assert.ok(copy.probeNoRecentReading);
    assert.notEqual(copy.probeNoConnectedProbe, copy.probeNoRecentReading);
    assert.notEqual(copy.probeNoConnectedProbe, copy.probeNoReadings);
  }
  assert.equal(
    new Set(
      ['fr', 'en', 'ja'].map(
        (language) => translations[language].probeNoConnectedProbe,
      ),
    ).size,
    3,
  );
  assert.equal(
    new Set(
      ['fr', 'en', 'ja'].map(
        (language) => translations[language].probeNoRecentReading,
      ),
    ).size,
    3,
  );
});

function seededMonitoring({ visibilityState = 'visible', initialRead } = {}) {
  const api = pendingApi();
  const timers = new Map();
  const events = {};
  const documentEvents = {};
  let timerId = 0;
  const documentStub = {
    visibilityState,
    addEventListener(name, fn) {
      documentEvents[name] = fn;
    },
    removeEventListener(name) {
      delete documentEvents[name];
    },
  };
  const globals = {
    AbortController,
    document: documentStub,
    setTimeout(fn, delay) {
      const id = ++timerId;
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    addEventListener(name, fn) {
      events[name] = fn;
    },
    removeEventListener(name) {
      delete events[name];
    },
  };
  const view = harness(
    '../src/hooks/useProbeMonitoring.ts',
    {
      '../api/client': api,
      '../utils/errors': errors,
      '../utils/probeChart': chartUtils,
    },
    globals,
    '\nexport function probe(args) { return useProbeMonitoring(args.zone, args.initialRead); }',
    'probe',
  );
  const zone = {
    id: 7,
    probes: [{ is_collected: true }],
    probe_monitoring: {
      has_collected_probes: true,
      manual_entry_available: false,
      last_reading_at: null,
      fallback_after_hours: 6,
    },
  };
  const props = { zone, initialRead };
  view.render(props);
  view.commit();
  return {
    api,
    view,
    timers,
    events,
    documentEvents,
    documentStub,
    zone,
    props,
    update(next) {
      Object.assign(props, next);
      view.render(props);
      view.commit();
      view.render(props);
    },
  };
}
const served = {
  has_collected_probes: true,
  manual_entry_available: false,
  last_reading_at: new Date().toISOString(),
  fallback_after_hours: 6,
};

test('monitoring waits for the first chart read instead of adding its own request', () => {
  const m = seededMonitoring({ initialRead: { settled: false, data: null } });
  assert.equal(m.api.requests.length, 0);
  assert.equal(m.timers.size, 0);
  m.view.unmount();
});

test('monitoring reuses the first chart status once, then keeps polling on its own schedule', async () => {
  const m = seededMonitoring({ initialRead: { settled: false, data: null } });
  m.update({ initialRead: { settled: true, data: { monitoring: served } } });
  assert.equal(
    m.api.requests.length,
    0,
    'The chart response already carried this status',
  );
  assert.equal(m.view.tree.monitoring, served);
  assert.equal(m.timers.size, 1);
  const [timer] = m.timers.values();
  assert.equal(timer.delay, 60000);
  timer.fn();
  assert.equal(
    m.api.requests.length,
    1,
    'Monitoring stays independent after opening',
  );
  assert.match(m.api.requests[0].path, /probe-readings/);
  const url = new URL(m.api.requests[0].path, 'https://qa.invalid');
  assert.equal(
    Date.parse(url.searchParams.get('end')) -
      Date.parse(url.searchParams.get('start')),
    60000,
  );
  m.view.tree.revalidate();
  m.view.render(m.props);
  m.view.commit();
  assert.equal(
    m.api.requests.length,
    2,
    'An explicit retry reads the server again instead of reusing the seed',
  );
  m.view.unmount();
});

test('monitoring reads for itself when the first chart read fails', () => {
  const m = seededMonitoring({ initialRead: { settled: false, data: null } });
  m.update({ initialRead: { settled: true, data: null } });
  assert.equal(m.api.requests.length, 1);
  m.view.unmount();
});

test('a hidden page does not poll monitoring, and returning refreshes it', () => {
  const m = seededMonitoring({
    visibilityState: 'hidden',
    initialRead: { settled: true, data: { monitoring: served } },
  });
  const [timer] = m.timers.values();
  timer.fn();
  assert.equal(m.api.requests.length, 0);
  assert.equal(m.timers.size, 0, 'Nothing is rescheduled while hidden');
  m.documentStub.visibilityState = 'visible';
  m.documentEvents.visibilitychange();
  assert.equal(m.api.requests.length, 1);
  m.view.unmount();
});

test('unmounting cancels the pending monitoring timer and in-flight read', () => {
  const m = seededMonitoring();
  assert.equal(
    m.api.requests.length,
    1,
    'Without a shared chart read the hook still reads immediately',
  );
  m.view.unmount();
  assert.equal(m.api.requests[0].options.signal.aborted, true);
  assert.equal(m.events.focus, undefined);
  assert.equal(m.documentEvents.visibilitychange, undefined);
});
