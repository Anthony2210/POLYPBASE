import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {
  appHarness,
  functionNode,
  tick,
} from './app-operation-test-harness.mjs';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

const read = (path) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const text = (node) =>
  Array.isArray(node)
    ? node.map(text).join('')
    : node == null || typeof node === 'boolean'
      ? ''
      : typeof node === 'object'
        ? text(node.props?.children)
        : String(node);
const plain = (value) => JSON.parse(JSON.stringify(value));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

// A local hook harness exercises the real safe modal hook without editing shared tests.
function harness(overrides = {}) {
  const slots = [],
    effects = [],
    cleanups = [],
    listeners = new Set();
  let cursor = 0,
    dirty = false,
    tree,
    nodes = [],
    props,
    mounted = true;
  const document = {
    activeElement: null,
    querySelectorAll: () =>
      nodes.filter((node) => node.props.role === 'dialog'),
  };
  const opener = {
    isConnected: true,
    focus() {
      document.activeElement = this;
    },
  };
  opener.focus();
  const hooks = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots))
        slots[i] = typeof initial === 'function' ? initial() : initial;
      return [
        slots[i],
        (next) => {
          slots[i] = typeof next === 'function' ? next(slots[i]) : next;
          dirty = true;
        },
      ];
    },
    useRef(initial) {
      const i = cursor++;
      slots[i] ??= { current: initial };
      return slots[i];
    },
    useMemo(fn) {
      return fn();
    },
    useEffect: effect,
    useLayoutEffect: effect,
  };
  function effect(fn, deps) {
    const i = cursor++;
    if (!deps || !slots[i] || deps.some((dep, j) => dep !== slots[i][j])) {
      slots[i] = deps;
      effects.push(() => {
        cleanups[i]?.();
        cleanups[i] = fn();
      });
    }
  }
  const jsx = (type, props) =>
    typeof type === 'function' ? type(props) : { type, props };
  function load(path, imports = {}) {
    const exports = {};
    const code = ts.transpileModule(read(path), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;
    vm.runInNewContext(code, {
      exports,
      document,
      HTMLElement: Object,
      window: {
        addEventListener(_name, fn) {
          listeners.add(fn);
        },
        removeEventListener(_name, fn) {
          listeners.delete(fn);
        },
      },
      require(name) {
        if (name === 'react') return hooks;
        if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
        assert.ok(name in imports, `Unexpected import ${name}`);
        return imports[name];
      },
    });
    return exports;
  }
  const i18n = loadI18n();

  const useMutationDialog = load('hooks/useMutationDialog.ts').default;
  const BoxDialogIdentity = load('components/BoxDialogIdentity.tsx', {
    './BoxDialogIdentity.module.css': {
      default: { summary: 'summary', identity: 'identity', fact: 'fact' },
    },
  }).default;
  const Modal = load('components/MoveBoxModal.tsx', {
    './BoxDialogIdentity': { default: BoxDialogIdentity },
    '../i18n': i18n,
    '../hooks/useMutationDialog': { default: useMutationDialog },
    './ModalPortal': { default: 'portal' },
    './PolypbaseIcon': { default: 'icon' },
    './box-utility-dialogs.css': {},
    './DialogSurface.module.css': { default: { root: 'dialog-surface' } },
    './MoveDialogLayout.module.css': { default: { root: 'move-layout' } },
    './MoveBoxModal.module.css': {
      default: {
        dialog: 'dialog',
        locationFlow: 'locationFlow',
        destination: 'destination',
        fields: 'fields',
      },
    },
  }).default;
  const organization = { id: 1, name: 'Lab' };
  props = {
    box: {
      id: 17,
      global_code: 'BOX-17',
      local_code: 'LAB-17',
      species: { scientific_name: 'Aurelia aurita' },
      organization,
      thermal_zone: { id: 1, name: 'Current' },
      locations: [],
    },
    zones: [{ id: 2, name: 'Destination', organization, is_active: true }],
    language: 'en',
    isSaving: false,
    error: null,
    onClose() {},
    onSubmit: async () => {},
    ...overrides,
  };
  function render() {
    assert.ok(mounted);
    cursor = 0;
    dirty = false;
    tree = Modal(props);
    nodes = [];
    function visit(node, parent = null) {
      if (Array.isArray(node))
        return node.forEach((child) => {
          visit(child, parent);
        });
      if (!node || typeof node !== 'object') return;
      node.parent = parent;
      node.isConnected = true;
      node.focus = () => {
        document.activeElement = node;
      };
      node.contains = (other) => {
        while (other) {
          if (other === node) return true;
          other = other.parent;
        }
        return false;
      };
      node.querySelectorAll = () =>
        nodes.filter(
          (other) =>
            other !== node &&
            node.contains(other) &&
            ((!other.props.disabled &&
              ['button', 'select', 'input', 'textarea'].includes(other.type)) ||
              other.props.tabIndex === 0),
        );
      nodes.push(node);
      if (node.props.ref) node.props.ref.current = node;
      visit(node.props.children, node);
    }
    visit(tree);
    while (effects.length) effects.shift()();
  }
  function flush() {
    if (dirty) render();
  }
  render();
  return {
    document,
    opener,
    t: i18n.createTranslator(props.language),
    get nodes() {
      return nodes;
    },
    get props() {
      return props;
    },
    find: (predicate) => nodes.find(predicate),
    byClass: (name) =>
      nodes.find((node) => node.props.className?.split(/\s+/).includes(name)),
    field: (name) => nodes.find((node) => node.props.name === name),
    change(name, value) {
      this.field(name).props.onChange({ target: { value } });
      flush();
    },
    submit() {
      const pending = nodes
        .find((node) => node.type === 'form')
        .props.onSubmit({ preventDefault() {} });
      flush();
      return pending;
    },
    setProps(next) {
      props = { ...props, ...next };
      render();
    },
    flush,
    key(key, shiftKey = false) {
      const event = {
        key,
        shiftKey,
        prevented: false,
        preventDefault() {
          this.prevented = true;
        },
      };
      listeners.forEach((fn) => {
        fn(event);
      });
      return event;
    },
    unmount() {
      cleanups.forEach((cleanup) => {
        cleanup?.();
      });
      mounted = false;
    },
  };
}

const labelKeys = [
  'moveDialogTitle',
  'commonCurrentLocation',
  'moveDialogNewZone',
  'moveDialogNote',
  'moveDialogNotePlaceholder',
  'cancel',
  'moveAction',
  'saving',
  'noZone',
];
const originalLabels = {
  fr: [
    'Déplacer la boîte',
    'Emplacement actuel',
    'Nouvel emplacement',
    'Date du déplacement',
    'Note',
    'Ex. changement de température, rangement, manipulation',
    'Annuler',
    'Déplacer',
    'Enregistrement...',
    'Sans emplacement',
  ],
  en: [
    'Move box',
    'Current location',
    'New location',
    'Movement date',
    'Note',
    'For example, temperature change, storage, handling',
    'Cancel',
    'Move',
    'Saving...',
    'No location',
  ],
};

for (const language of ['fr', 'en']) {
  test(`Move ${language}: real central translator preserves supported labels and rendered state`, () => {
    const h = harness({ language, zones: [] });
    const expected = originalLabels[language];
    assert.deepEqual(
      labelKeys.map((key) => h.t(key)),
      expected.filter((_, index) => index !== 3),
    );
    assert.equal(text(h.find((node) => node.type === 'h2')), expected[0]);
    assert.equal(text(h.find((node) => node.type === 'dt')), expected[1]);
    assert.equal(
      text(h.field('thermal_zone_id').parent.props.children[0]),
      expected[2],
    );
    assert.equal(h.field('moved_at'), undefined);
    assert.equal(
      h.nodes.some((node) =>
        ['date', 'datetime-local'].includes(node.props.type),
      ),
      false,
    );
    assert.equal(
      text(h.find((node) => node.type === 'form')).includes(expected[3]),
      false,
    );
    assert.equal(text(h.field('notes').parent.props.children[0]), expected[4]);
    assert.equal(h.field('notes').props.placeholder, expected[5]);
    assert.equal(
      h.byClass('box-dialog-close').props['aria-label'],
      expected[6],
    );
    assert.equal(h.byClass('box-dialog-close').props.title, expected[6]);
    assert.equal(
      text(h.find((node) => node.props.type === 'submit')),
      expected[7],
    );
    assert.equal(text(h.find((node) => node.type === 'option')), expected[9]);
    h.setProps({ box: { ...h.props.box, thermal_zone: null } });
    assert.equal(text(h.find((node) => node.type === 'dd')), expected[9]);
    h.setProps({ isSaving: true });
    assert.equal(
      text(h.find((node) => node.props.type === 'submit')),
      expected[8],
    );
    h.unmount();
  });

  test(`Move ${language}: body identity, current-location fact and arrow-free native select`, () => {
    const h = harness({ language, error: 'Retry the move' });
    const identity = h.byClass('identity');
    assert.equal(text(identity), 'LAB-17Aurelia aurita');
    assert.equal(
      h.find((node) => node.type === 'header').contains(identity),
      false,
    );
    assert.ok(h.byClass('box-dialog-body').contains(identity));
    assert.equal(h.field('notes').type, 'textarea');
    assert.equal(h.field('notes').props.rows, 2);
    assert.equal(
      h.nodes.filter(
        (node) => node.type === 'strong' && text(node) === 'LAB-17',
      ).length,
      1,
    );
    const flow = h.byClass('box-dialog-location-flow');
    assert.equal(h.field('thermal_zone_id').type, 'select');
    assert.equal(h.field('thermal_zone_id').parent.parent, flow);
    const current = h.byClass('fact');
    assert.equal(current.type, 'dl');
    assert.equal(current.parent, identity.parent);
    assert.doesNotMatch(text(h.byClass('box-dialog-body')), /BOX-17/);
    assert.equal(flow.contains(current), false);
    assert.equal(text(current), `${h.t('commonCurrentLocation')}Current`);
    assert.equal(
      h.nodes.some(
        (node) =>
          current.contains(node) &&
          ['input', 'select', 'textarea'].includes(node.type),
      ),
      false,
    );
    assert.equal(h.byClass('move-direction'), undefined);
    assert.equal(h.byClass('current-zone-card'), undefined);
    assert.ok(!h.find((node) => node.type === 'details'));
    const alert = h.find((node) => node.props.role === 'alert');
    assert.ok(h.byClass('box-dialog-body').contains(alert));
    assert.equal(text(alert), 'Retry the move');
    h.unmount();
  });
}

test('Move filters inactive and foreign zones, hides supplied history and sends the exact payload', async () => {
  const organization = { id: 1, name: 'Lab' },
    submitted = [];
  const locations = Array.from({ length: 8 }, (_, id) => ({
    id,
    thermal_zone: { name: `Historic ${id}` },
    starts_at: '2026-01-01T10:00:00Z',
    ends_at: null,
    end_date_unknown: id === 0,
    notes: `Note ${id}`,
  }));
  const h = harness({
    box: {
      id: 17,
      global_code: 'BOX-17',
      local_code: 'LAB-17',
      species: { scientific_name: 'Aurelia' },
      organization,
      thermal_zone: null,
      locations,
    },
    zones: [
      { id: 2, name: 'Inactive', organization, is_active: false },
      { id: 3, name: 'Foreign', organization: { id: 2 }, is_active: true },
      { id: 4, name: 'Allowed A', organization, is_active: true },
      { id: 5, name: 'Allowed B', organization, is_active: true },
    ],
    onSubmit: async (payload) => submitted.push(plain(payload)),
  });
  assert.deepEqual(h.nodes.filter((node) => node.type === 'option').map(text), [
    'Allowed A',
    'Allowed B',
  ]);
  assert.ok(
    !h.find((node) => ['details', 'summary', 'time'].includes(node.type)),
    'the Move modal must not render location history',
  );
  const body = text(h.byClass('box-dialog-body'));
  assert.ok(!body.includes(h.t('movementHistoryTitle')));
  for (const location of locations) {
    assert.ok(!body.includes(location.thermal_zone.name));
    assert.ok(!body.includes(location.notes));
  }
  h.change('thermal_zone_id', '5');
  h.change('notes', '  Kept note  ');
  await h.submit();
  h.flush();
  assert.deepEqual(submitted, [
    { expected_thermal_zone_id: null, thermal_zone_id: 5, notes: 'Kept note' },
  ]);
  assert.equal(Object.hasOwn(submitted[0], 'moved_at'), false);
  h.setProps({
    zones: [{ id: 4, name: 'Allowed A', organization, is_active: true }],
  });
  assert.equal(
    h.field('thermal_zone_id').props.value,
    '4',
    'a stale draft cannot submit an unavailable destination',
  );
  h.unmount();
});

test('Move retains draft through pending confirmation, blocks duplicate/dismissal, restores keyboard focus and retry', async () => {
  const attempt = deferred(),
    payloads = [];
  let closed = 0;
  const h = harness({
    onClose: () => closed++,
    onSubmit: (payload) => {
      payloads.push(plain(payload));
      return attempt.promise;
    },
  });
  assert.equal(h.document.activeElement, h.field('thermal_zone_id'));
  const first = h.nodes.find((node) => node.type === 'button');
  const last = h.nodes.filter((node) => node.type === 'button').at(-1);
  first.focus();
  assert.equal(h.key('Tab', true).prevented, true);
  assert.equal(h.document.activeElement, last);
  assert.equal(h.key('Tab').prevented, true);
  assert.equal(h.document.activeElement, first);
  h.change('notes', 'Draft');
  const staleClose = first.props.onClick,
    staleBackdrop = h.byClass('box-dialog-backdrop').props.onClick;
  const pending = h.submit();
  await h.submit();
  assert.deepEqual(payloads, [
    { expected_thermal_zone_id: 1, thermal_zone_id: 2, notes: 'Draft' },
  ]);
  assert.equal(
    h.find((node) => node.props.role === 'dialog').props['aria-busy'],
    true,
  );
  assert.ok(
    h.nodes
      .filter((node) =>
        ['button', 'select', 'input', 'textarea'].includes(node.type),
      )
      .every((node) => node.props.disabled),
  );
  staleClose();
  staleBackdrop();
  h.key('Escape');
  assert.equal(closed, 0);
  attempt.reject(new Error('Rejected'));
  await assert.rejects(pending, /Rejected/);
  h.flush();
  h.setProps({ error: 'Retry the move' });
  assert.equal(h.field('notes').props.value, 'Draft');
  assert.equal(h.field('moved_at'), undefined);
  assert.equal(h.document.activeElement, h.field('thermal_zone_id'));
  h.setProps({ onSubmit: async (payload) => payloads.push(plain(payload)) });
  await h.submit();
  h.flush();
  assert.deepEqual(
    payloads[1],
    payloads[0],
    'retry preserves the full draft payload',
  );
  h.key('Escape');
  assert.equal(closed, 1);
  h.unmount();
  assert.equal(h.document.activeElement, h.opener);
});

test('Move excludes its current zone from destination choices', () => {
  const organization = { id: 1, name: 'Lab' };
  const h = harness({
    zones: [
      { id: 1, name: 'Current', organization, is_active: true },
      { id: 2, name: 'Destination', organization, is_active: true },
    ],
  });
  assert.deepEqual(h.nodes.filter((node) => node.type === 'option').map(text), [
    'Destination',
  ]);
  h.unmount();
});

test('Move with no allowed zone cannot submit and keeps cancel available', async () => {
  let calls = 0;
  const h = harness({ zones: [], onSubmit: async () => calls++ });
  assert.equal(
    h.nodes.find((node) => node.props.type === 'submit').props.disabled,
    true,
  );
  await h.submit();
  assert.equal(calls, 0);
  assert.equal(
    h.nodes.find((node) => node.props['aria-label']).props.disabled,
    false,
  );
  h.unmount();
});

test('Move sends the exact date-free modal payload to the API only after confirmation', async () => {
  const app = appHarness();
  const confirmation = deferred();
  const h = harness();
  Object.assign(app.context, {
    box: h.props.box,
    zones: h.props.zones,
    currentZone: h.props.box.thermal_zone,
    isSavingMove: false,
    t: h.t,
    operationLifetimeRef: { current: true },
    isOperationCurrent: () => true,
    confirmAction: () => confirmation.promise,
    setIsSavingMove() {},
    setMoveError() {},
    setIsMoveOpen() {},
    onMoveBox: app.context.moveBox,
  });
  app.evaluate(functionNode('handleMove').getText());
  h.setProps({ onSubmit: app.context.handleMove });
  h.change('notes', '  Confirmed note  ');
  const pending = h.submit();
  await tick();
  assert.equal(
    app.requests.length,
    0,
    'waiting for confirmation must not write',
  );
  confirmation.resolve(true);
  await tick();
  const request = app.requests[0];
  assert.equal(request.method, 'apiPost');
  assert.equal(request.url, '/api/boxes/17/move/');
  assert.deepEqual(plain(request.payload), {
    expected_thermal_zone_id: 1,
    thermal_zone_id: 2,
    notes: 'Confirmed note',
  });
  assert.equal(Object.hasOwn(request.payload, 'moved_at'), false);
  request.resolve({
    ...h.props.box,
    thermal_zone: { id: 2, name: 'Destination' },
  });
  await tick();
  assert.equal(app.requests[1].url, '/api/thermal-zones/?limit=80');
  app.requests[1].resolve({ results: h.props.zones, next: null });
  await pending;
  h.unmount();
});

test('Move shared utility styles remain screen-only and scoped to both utility dialogs', () => {
  const source = read('components/box-utility-dialogs.css');
  assert.match(source, /@layer components\s*\{\s*@media screen/);
  assert.match(source, /@layer responsive\s*\{\s*@media screen/);
  assert.match(source, /\.box-dialog--move/);
  assert.match(source, /\.box-dialog--qr/);
  assert.doesNotMatch(
    source,
    /utility-dialog-identity|utility-qr-|qr-label-selection/,
  );
});
