import { resolveControlSizes } from './resolve-style-values.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {
  appHarness,
  ast,
  boxSource,
  deferred,
  functionNode,
  source as appSource,
  tick,
} from './app-operation-test-harness.mjs';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

const read = (path) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const plain = (value) => JSON.parse(JSON.stringify(value));
const text = (node) =>
  Array.isArray(node)
    ? node.map(text).join('')
    : node == null || typeof node === 'boolean'
      ? ''
      : typeof node === 'object'
        ? text(
            typeof node.type === 'function'
              ? node.type(node.props)
              : node.props?.children,
          )
        : String(node);

function load(path, imports = {}, globals = {}) {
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
    ...globals,
    require(name) {
      assert.ok(name in imports, `Unexpected import ${name} in ${path}`);
      return imports[name];
    },
  });
  return exports;
}

// Use the actual ApiError class so instanceof checks exercise the real error contract.
const { ApiError } = load('api/client.ts');
const helpers = load('utils/boxMovementCorrection.ts', {
  '../api/client': { ApiError },
});
const i18n = loadI18n();
const catalogues = i18n.translations;
const organization = { id: 1, name: 'Test laboratory' };
const zone = (id, name, extra = {}) => ({
  id,
  name,
  organization,
  is_active: true,
  ...extra,
});
const origin = zone(1, 'Origin zone'),
  destination = zone(2, 'Destination zone'),
  alternative = zone(3, 'Alternative zone');
const movement = (extra = {}) => ({
  id: 12,
  revision: 0,
  kind: 'ordinary',
  moved_at: '2026-07-06T10:12:13.123456Z',
  has_origin_link: true,
  has_destination_link: true,
  from_thermal_zone: origin,
  to_thermal_zone: destination,
  notes: 'Recorded comment',
  ...extra,
});
const box = (extra = {}) => ({
  id: 17,
  organization,
  status: 'active',
  thermal_zone: destination,
  movements: [movement()],
  locations: [
    {
      id: 22,
      thermal_zone: destination,
      ends_at: null,
      end_date_unknown: false,
    },
  ],
  ...extra,
});
const failure = (code, status = 409) =>
  new ApiError(status, 'Test refusal', { code });

// This deliberately models only hook slots, keyed remounts, JSX and layout effects.
// It tests component state/handlers, not browser layout, native focus or DOM semantics.
function editorHarness(overrides = {}) {
  let slots = [],
    cleanups = [],
    effects = [],
    cursor = 0,
    dirty = false,
    nodes = [],
    tree,
    key,
    alive = true;
  const frames = [],
    calls = [],
    refreshes = [];
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots))
        slots[index] = typeof initial === 'function' ? initial() : initial;
      const ownedSlots = slots;
      return [
        slots[index],
        (next) => {
          ownedSlots[index] =
            typeof next === 'function' ? next(ownedSlots[index]) : next;
          if (ownedSlots === slots && alive) dirty = true;
        },
      ];
    },
    useRef(initial) {
      const index = cursor++;
      slots[index] ??= { current: initial };
      return slots[index];
    },
    useEffect(effect, dependencies) {
      return hooks.useLayoutEffect(effect, dependencies);
    },
    useLayoutEffect(effect, dependencies) {
      const index = cursor++;
      if (
        !slots[index] ||
        dependencies.some((value, offset) => value !== slots[index][offset])
      ) {
        slots[index] = dependencies;
        effects.push(() => {
          cleanups[index]?.();
          cleanups[index] = effect();
        });
      }
    },
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const Editor = load(
    'components/MovementCorrectionEditor.tsx',
    {
      react: hooks,
      'react/jsx-runtime': { jsx, jsxs: jsx },
      '../utils/boxMovementCorrection': helpers,
      '../utils/dateFormat': { formatDisplayDate: (value) => `day:${value}` },
      './MovementCorrectionEditor.module.css': {
        default: {
          dateTime: 'dateTime',
          hidden: 'hidden',
          preview: 'preview',
          summary: 'summary',
        },
      },
      './StatusTimeline': {
        default: (props) =>
          jsx('figure', {
            'data-caption': props.caption,
            'data-timeline': JSON.stringify(props.timeline),
          }),
      },
      './MeasurementSaveButton': {
        default: (props) =>
          jsx('button', {
            className: 'measurement-save-button',
            type: props.isDesktop ? 'submit' : 'button',
            disabled: props.isDisabled || props.isSaving,
            onClick: () => props.onSave(),
            'aria-label': props.isDesktop ? undefined : props.labels.hold,
            children: props.isSaving ? props.labels.saving : props.labels.save,
          }),
      },
    },
    {
      requestAnimationFrame(callback) {
        frames.push(callback);
      },
    },
  ).default;
  let props = {
    box: box(),
    zones: [
      origin,
      destination,
      alternative,
      zone(4, 'Inactive', { is_active: false }),
      zone(5, 'Other organization', { organization: { id: 2 } }),
    ],
    language: 'en',
    canEdit: true,
    isDesktop: true,
    isOperationCurrent: () => true,
    onCorrect: async (...args) => {
      calls.push(args);
    },
    onRefresh: async (id) => {
      refreshes.push(id);
      return props.box;
    },
    ...overrides,
  };
  props.t = i18n.createTranslator(props.language);
  function render() {
    assert.ok(alive);
    const wrapper = Editor(props);
    if (key !== wrapper.key) {
      cleanups.forEach((cleanup) => {
        cleanup?.();
      });
      slots = [];
      cleanups = [];
      effects = [];
      key = wrapper.key;
    }
    cursor = 0;
    dirty = false;
    tree = wrapper.type(wrapper.props);
    nodes = [];
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node || typeof node !== 'object') return;
      if (typeof node.type === 'function') return visit(node.type(node.props));
      nodes.push(node);
      node.focus = () => {
        h.focused = node;
      };
      if (node.props.ref) node.props.ref.current = node;
      visit(node.props.children);
    }
    visit(tree);
    while (effects.length) effects.shift()();
  }
  const h = {
    calls,
    refreshes,
    get nodes() {
      return nodes;
    },
    get props() {
      return props;
    },
    get tree() {
      return tree;
    },
    t: (name) => props.t(name),
    find: (predicate) => nodes.find(predicate),
    field: (name) =>
      nodes.find(
        (node) =>
          node.props.id?.endsWith(`-${name}`) &&
          ['input', 'select', 'textarea'].includes(node.type),
      ),
    button: (label) =>
      nodes.find(
        (node) =>
          node.type === 'button' &&
          (text(node) === props.t(label) ||
            node.props['aria-label'] === props.t(label)),
      ),
    flush() {
      if (dirty) render();
      while (frames.length) frames.shift()();
    },
    async settle() {
      await tick();
      this.flush();
    },
    trigger: {
      focus() {
        h.focused = h.trigger;
      },
    },
    openMovement(movementId = movement().id) {
      this.setProps({
        correctionRequest: { movementId, returnFocus: this.trigger },
      });
      this.flush();
      this.setProps({ correctionRequest: null });
    },
    click(name) {
      const button = this.button(name);
      assert.ok(button, `Missing button ${name}`);
      button.props.onClick();
      this.flush();
    },
    change(name, value) {
      const field = this.field(name);
      assert.ok(field?.props.onChange);
      field.props.onChange({ target: { value } });
      this.flush();
    },
    submit() {
      this.find((node) => node.type === 'form').props.onSubmit({
        preventDefault() {},
      });
      this.flush();
    },
    setProps(next) {
      props = { ...props, ...next };
      props.t = i18n.createTranslator(props.language);
      render();
    },
    unmount() {
      cleanups.forEach((cleanup) => {
        cleanup?.();
      });
      alive = false;
    },
  };
  render();
  return h;
}

for (const language of ['fr', 'en']) {
  test(`editor ${language}: route precedes date and note, with visible labels and linked help`, () => {
    const h = editorHarness({ language });
    h.openMovement();
    const content = text(h.tree);
    const labels = [
      'movementOrigin',
      'movementDestination',
      'movementDate',
      'moveDialogNote',
    ];
    for (let index = 1; index < labels.length; index++) {
      assert.ok(
        content.indexOf(h.t(labels[index - 1])) <
          content.indexOf(h.t(labels[index])),
      );
    }
    for (const removed of [
      'movementCorrectionHelp',
      'movementDateReadOnly',
      'movementDestinationReadOnly',
      'movementTimeHelp',
    ]) {
      for (const language of ['fr', 'en'])
        assert.equal(
          catalogues[language][removed],
          undefined,
          `${removed} was removed`,
        );
    }
    assert.equal(
      h.find((node) => node.type === 'small'),
      undefined,
      'no helper paragraph in the editor',
    );
    for (const [name, key] of [
      ['origin', 'movementOrigin'],
      ['destination', 'movementDestination'],
      ['date', 'movementDate'],
      ['notes', 'moveDialogNote'],
    ]) {
      const field = h.field(name);
      const label = h.find(
        (node) =>
          node.type === 'label' && node.props.htmlFor === field.props.id,
      );
      assert.ok(
        text(label).includes(h.t(key)),
        `${name} has a visible translated label`,
      );
    }
    assert.equal(
      h.focused?.props.id,
      h.field('date').props.id,
      'date field receives focus on open',
    );
    assert.equal(h.field('date').props.min, '2026-07-06T00:00:00');
    assert.equal(h.field('date').props.max, '2026-07-12T23:59:59');
    assert.equal(
      h.button('movementSave'),
      undefined,
      'unchanged form has no save action',
    );
    h.click('cancel');
    assert.equal(h.tree, null);
    h.setProps({
      box: box({
        movements: [
          movement({
            kind: 'unclassified',
            has_origin_link: false,
            has_destination_link: false,
          }),
        ],
      }),
    });
    h.openMovement();
    assert.equal(
      h.tree,
      null,
      'no notes-only editor for an unlinked legacy movement',
    );
  });
}

test('the correction editor renders nothing until requested by movement history', () => {
  const h = editorHarness();
  assert.equal(h.tree, null);
  h.openMovement();
  assert.ok(h.field('date'));
});

test('a redacted destination does not open a correction', () => {
  const h = editorHarness({
    box: box({ movements: [movement({ to_thermal_zone: null })] }),
  });
  h.openMovement();
  assert.equal(h.tree, null);
});

test('a redacted origin is never inferred in a destination correction', () => {
  const latest = movement({ from_thermal_zone: null });
  const h = editorHarness({ box: box({ movements: [latest] }) });
  h.openMovement();
  assert.equal(h.field('origin').props.value, h.t('movementNoOrigin'));
  assert.equal(h.field('date').props.readOnly, true);
  assert.equal(h.field('destination').props.value, destination.id);
});

test('movement history opens a prefilled inline editor with immutable origin and scoped active destinations; cancel discards changes', () => {
  const h = editorHarness();
  h.openMovement();
  assert.equal(h.field('date').props.value, '2026-07-06T12:12:13');
  assert.equal(h.field('date').props.type, 'datetime-local');
  assert.equal(h.field('date').props.step, '1');
  assert.equal(h.field('origin').props.value, origin.name);
  assert.equal(h.field('origin').props.readOnly, true);
  assert.equal(h.field('origin').props.onChange, undefined);
  assert.equal(h.field('destination').props.value, destination.id);
  assert.equal(h.field('notes').props.value, 'Recorded comment');
  assert.deepEqual(
    h.nodes
      .filter((node) => node.type === 'option')
      .map((node) => node.props.value),
    [2, 3],
  );
  h.change('notes', 'Unsaved');
  h.click('cancel');
  assert.equal(
    h.find((node) => node.type === 'form'),
    undefined,
  );
  assert.equal(h.calls.length, 0);
  assert.equal(h.focused, h.trigger);
  h.openMovement();
  assert.equal(h.field('notes').props.value, 'Recorded comment');
});

for (const language of ['fr', 'en']) {
  test(`editor ${language}: visibly labelled date with help and normalized dirty actions`, () => {
    const h = editorHarness({ language });
    h.openMovement();
    const label = h.find(
      (node) =>
        node.type === 'label' &&
        node.props.htmlFor === h.field('date').props.id,
    );
    assert.ok(text(label).includes(h.t('movementDate')));
    assert.equal(h.button('movementSave'), undefined);
    assert.ok(h.button('cancel'), 'clean draft can still be closed');
    h.change('notes', '  Recorded comment  ');
    assert.equal(
      h.button('movementSave'),
      undefined,
      'compare trimmed API content',
    );
    for (const [field, changed, original] of [
      ['notes', 'Correction', 'Recorded comment'],
      ['destination', 3, 2],
      ['date', '2026-07-06T12:13:13', '2026-07-06T12:12:13'],
    ]) {
      h.change(field, changed);
      assert.ok(h.button('movementSave'));
      const row = h.find(
        (node) => node.props.className === 'measurement-actions-row',
      );
      assert.equal(text(row.props.children[0]), h.t('movementSave'));
      assert.equal(text(row.props.children[1]), h.t('cancel'));
      h.change(field, original);
      assert.equal(
        h.button('movementSave'),
        undefined,
        'reset hides save again',
      );
    }
    h.click('cancel');
    h.openMovement();
    assert.equal(h.button('movementSave'), undefined, 'reopen starts clean');
    assert.equal(h.calls.length, 0);
  });
}

test('tablet uses the shared hold-save control and ignores direct form submission', async () => {
  const h = editorHarness({ isDesktop: false });
  h.openMovement();
  h.change('notes', 'Tablet correction');
  const save = h.button('movementSave');
  assert.equal(save.props.type, 'button');
  assert.equal(save.props['aria-label'], h.t('holdToUpdate'));
  h.submit();
  assert.equal(h.calls.length, 0);
  h.click('movementSave');
  await h.settle();
  assert.equal(h.calls.length, 1);
  assert.equal(
    h.find((node) => node.type === 'form'),
    undefined,
  );
});

test('notes-only save preserves fractional timestamp/revision zero, locks pending actions, refreshes before closing', async () => {
  const save = deferred(),
    refresh = deferred(),
    calls = [],
    refreshes = [];
  const h = editorHarness({
    onCorrect(...args) {
      calls.push(args);
      return save.promise;
    },
    onRefresh(id) {
      refreshes.push(id);
      return refresh.promise;
    },
  });
  h.openMovement();
  h.change('notes', '  Corrected comment  ');
  h.submit();
  assert.deepEqual(plain(calls), [
    [17, 12, { expected_revision: 0, notes: 'Corrected comment' }],
  ]);
  assert.equal(h.find((node) => node.type === 'fieldset').props.disabled, true);
  assert.equal(h.button('cancel').props.disabled, true);
  assert.equal(h.tree.props['aria-busy'], true);
  h.submit();
  h.click('cancel');
  assert.equal(calls.length, 1);
  assert.ok(h.find((node) => node.type === 'form'));
  save.resolve();
  await h.settle();
  assert.deepEqual(refreshes, [17]);
  assert.ok(text(h.tree).includes(h.t('movementSaved')));
  assert.ok(
    h.find((node) => node.type === 'form'),
    'wait for authoritative refresh',
  );
  refresh.resolve(
    box({ movements: [movement({ revision: 1, notes: 'Corrected comment' })] }),
  );
  await h.settle();
  assert.equal(
    h.find((node) => node.type === 'form'),
    undefined,
  );
  assert.equal(h.tree, null);
  h.openMovement();
  assert.equal(h.field('notes').props.value, 'Corrected comment');
  h.click('cancel');
  assert.equal(h.focused, h.trigger);
});

test('no-change submit and invalid Paris DST input are rejected locally without a save', () => {
  const h = editorHarness();
  h.openMovement();
  h.submit();
  assert.equal(h.button('movementSave'), undefined);
  assert.ok(!text(h.tree).includes(h.t('movementErrorNoChange')));
  h.change('date', '2026-03-29T02:30:00');
  h.submit();
  assert.ok(text(h.tree).includes(h.t('movementTimeGap')));
  h.change('date', '2026-10-25T02:30:00');
  h.submit();
  assert.ok(text(h.tree).includes(h.t('movementTimeAmbiguous')));
  assert.equal(h.calls.length, 0);
});

test('stale revision refresh freezes the submitted draft until review/reopen; never silently rebases or retries', async () => {
  const save = deferred(),
    refresh = deferred(),
    calls = [];
  const h = editorHarness({
    onCorrect(...args) {
      calls.push(args);
      return save.promise;
    },
    onRefresh: () => refresh.promise,
  });
  h.openMovement();
  h.change('notes', 'My draft');
  h.submit();
  save.reject(failure('box_movement_changed'));
  await h.settle();
  assert.ok(text(h.tree).includes(h.t('movementErrorChanged')));
  refresh.resolve(
    box({ movements: [movement({ revision: 8, notes: 'Other editor' })] }),
  );
  await h.settle();
  assert.equal(h.field('notes').props.value, 'My draft');
  assert.equal(h.find((node) => node.type === 'fieldset').props.disabled, true);
  assert.ok(text(h.tree).includes(h.t('movementReviewReopen')));
  h.submit();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2].expected_revision, 0);
  h.click('movementReview');
  assert.equal(h.tree, null);
  h.setProps({
    onCorrect: async (...args) => {
      calls.push(args);
    },
  });
  h.openMovement();
  assert.equal(h.field('notes').props.value, 'Other editor');
  h.change('notes', 'Reviewed draft');
  h.submit();
  await h.settle();
  assert.equal(calls[1][2].expected_revision, 8);
});

test('week conflict keeps the editable draft and reports the translated server refusal without refresh', async () => {
  const h = editorHarness({
    onCorrect: async () => {
      throw failure('box_movement_week_conflict');
    },
  });
  h.openMovement();
  h.change('notes', 'Keep this');
  h.submit();
  await h.settle();
  assert.ok(text(h.tree).includes(h.t('movementErrorWeekConflict')));
  assert.equal(h.field('notes').props.value, 'Keep this');
  assert.equal(
    h.find((node) => node.type === 'fieldset').props.disabled,
    false,
  );
  assert.equal(h.refreshes.length, 0);
  assert.ok(!text(h.tree).includes(h.t('movementSaved')));
});

test('saved correction with failed refresh stays locked; retry refresh closes without submitting twice', async () => {
  let attempts = 0;
  const h = editorHarness({
    onRefresh: async () => {
      if (++attempts === 1) throw new Error('Offline');
      return box({
        movements: [movement({ revision: 1, notes: 'Saved notes' })],
      });
    },
  });
  h.openMovement();
  h.change('notes', 'Saved notes');
  h.submit();
  await h.settle();
  assert.ok(text(h.tree).includes(h.t('movementSaved')));
  assert.ok(text(h.tree).includes(h.t('movementErrorRefresh')));
  assert.equal(h.find((node) => node.type === 'fieldset').props.disabled, true);
  h.submit();
  assert.equal(h.calls.length, 1);
  h.click('movementRefresh');
  await h.settle();
  assert.equal(attempts, 2);
  assert.equal(h.calls.length, 1);
  assert.equal(
    h.find((node) => node.type === 'form'),
    undefined,
  );
});

for (const invalidation of ['organization', 'box', 'guard', 'unmount']) {
  test(`pending save ignores continuations after ${invalidation} invalidation`, async () => {
    const save = deferred();
    const h = editorHarness({ onCorrect: () => save.promise });
    h.openMovement();
    h.change('notes', 'Old scope');
    h.submit();
    if (invalidation === 'organization')
      h.setProps({ box: box({ organization: { id: 2 } }) });
    if (invalidation === 'box') h.setProps({ box: box({ id: 18 }) });
    if (invalidation === 'guard')
      h.setProps({ isOperationCurrent: () => false });
    if (invalidation === 'unmount') h.unmount();
    save.resolve();
    await tick();
    if (invalidation !== 'unmount') h.flush();
    assert.equal(h.refreshes.length, 0);
    assert.ok(!text(h.tree).includes(h.t('movementSaved')));
    if (['box', 'organization'].includes(invalidation))
      assert.equal(
        h.find((node) => node.type === 'form'),
        undefined,
      );
  });
}

test('new prop revision locks an existing draft and readOnly removes editing capability', () => {
  const h = editorHarness();
  h.openMovement();
  h.change('notes', 'Frozen');
  h.setProps({ box: box({ movements: [movement({ revision: 1 })] }) });
  assert.equal(h.field('notes').props.value, 'Frozen');
  assert.equal(h.find((node) => node.type === 'fieldset').props.disabled, true);
  h.click('movementReview');
  h.setProps({ canEdit: false });
  h.openMovement();
  assert.equal(h.tree, null);
  const missingRevision = editorHarness({
    box: box({ movements: [movement({ revision: undefined })] }),
  });
  missingRevision.openMovement();
  assert.equal(missingRevision.tree, null);
});

test('Paris helper handles winter/summer, DST gaps/folds, invalid dates and unchanged precision', () => {
  const original = movement().moved_at;
  assert.equal(helpers.toParisMovementInput(original), '2026-07-06T12:12:13');
  assert.equal(
    helpers.toParisMovementInput('2026-01-06T10:12:13Z'),
    '2026-01-06T11:12:13',
  );
  assert.equal(
    helpers.resolveParisMovementTime(
      helpers.toParisMovementInput(original),
      original,
    ).timestamp,
    original,
  );
  const fold = '2026-10-25T02:30:00.654321+02:00';
  assert.equal(
    helpers.resolveParisMovementTime(helpers.toParisMovementInput(fold), fold)
      .timestamp,
    fold,
  );
  assert.equal(
    helpers.resolveParisMovementTime('2026-07-08T11:00', original).timestamp,
    '2026-07-08T09:00:00.000Z',
  );
  assert.equal(
    helpers.resolveParisMovementTime('2026-07-06T12:00:00', original).timestamp,
    '2026-07-06T10:00:00.000Z',
  );
  for (const [input, error] of [
    ['2026-03-29T02:30:00', 'movementTimeGap'],
    ['2026-10-25T02:30:00', 'movementTimeAmbiguous'],
    ['2026-07-13T00:00:00', 'movementTimeOutsideWeek'],
    ['2026-07-05T23:59:59', 'movementTimeOutsideWeek'],
    ['2026-01-06T11:00:00', 'movementTimeOutsideWeek'],
    ['2026-02-30T12:00:00', 'movementTimeInvalid'],
    ['', 'movementTimeInvalid'],
    ['2026-01-01T25:00:00', 'movementTimeInvalid'],
  ]) {
    assert.equal(
      helpers.resolveParisMovementTime(input, original).error,
      error,
    );
  }
  for (const [input, last] of [
    ['2026-07-06T10:12:13Z', '2026-07-12'],
    ['2026-07-12T21:30:00Z', '2026-07-12'],
    ['2026-07-12T22:30:00Z', '2026-07-19'],
    ['2026-12-31T10:00:00Z', '2027-01-03'],
    ['2027-01-04T10:00:00Z', '2027-01-10'],
  ]) {
    assert.equal(
      helpers.parisMovementWeekBounds(input).max,
      `${last}T23:59:59`,
      input,
    );
  }
  assert.deepEqual(
    plain(helpers.parisMovementWeekBounds('2026-10-22T10:00:00Z')),
    { min: '2026-10-19T00:00:00', max: '2026-10-25T23:59:59' },
    'week of the autumn DST change',
  );
  assert.equal(
    helpers.resolveParisMovementTime(
      '2026-10-25T23:59:59',
      '2026-10-22T10:00:00Z',
    ).timestamp,
    '2026-10-25T22:59:59.000Z',
  );
  assert.equal(
    helpers.resolveParisMovementTime(
      '2026-10-26T00:00:00',
      '2026-10-22T10:00:00Z',
    ).error,
    'movementTimeOutsideWeek',
  );
  assert.equal(helpers.parisMovementWeekBounds('2026-01-01'), null);
  assert.equal(helpers.toParisMovementInput('2026-01-01'), null);
  assert.equal(helpers.toParisMovementInput('invalid'), null);
  for (const language of ['fr', 'en']) {
    assert.ok(
      helpers.formatMovementTimestamp(original, language).includes('12:12'),
    );
    assert.ok(
      !helpers
        .formatMovementTimestamp('2026-01-01', language)
        .includes('01:00'),
    );
    assert.equal(
      helpers.formatMovementTimestamp('unknown', language),
      'unknown',
    );
  }
});

test('normalized zero seconds retain the exact original fractional timestamp and notes-only payload', async () => {
  for (const original of [
    '2026-07-06T10:12:00.123456Z',
    '2026-01-06T11:12:00.654321+01:00',
    '2026-10-25T02:30:00.123456+02:00',
  ]) {
    const input = helpers.toParisMovementInput(original);
    assert.ok(input.endsWith(':00'));
    const normalizedByControl = input.slice(0, -3);
    assert.equal(
      helpers.resolveParisMovementTime(normalizedByControl, original).timestamp,
      original,
      'a datetime-local control omitting zero seconds must not drop fractional precision or reinterpret a DST fold',
    );
    const h = editorHarness({
      box: box({ movements: [movement({ moved_at: original })] }),
    });
    h.openMovement();
    h.change('date', normalizedByControl);
    h.change('notes', 'Notes correction only');
    h.submit();
    await h.settle();
    assert.deepEqual(plain(h.calls), [
      [17, 12, { expected_revision: 0, notes: 'Notes correction only' }],
    ]);
    assert.ok(!text(h.tree).includes(h.t('movementTimeAmbiguous')));
  }
});

for (const kind of ['initial_location', 'qualification', 'reactivation']) {
  test(`${kind}: no banner, but the correction stays reachable from the movement history`, async () => {
    const lifecycle = movement({ id: 99, kind, from_thermal_zone: null });
    const detail = box({ movements: [lifecycle] });
    // Visibility rule: a lifecycle entry never produces the last-movement banner.
    const h = editorHarness({ box: detail });
    assert.equal(h.tree, null);
    assert.equal(helpers.correctableLifecycleMovement(detail).id, 99);
    // Accessibility rule: a history request opens the same editor with the destination correction.
    let handled = 0;
    h.setProps({
      correctionRequest: { movementId: 99 },
      onCorrectionRequestHandled: () => {
        handled += 1;
      },
    });
    h.flush();
    assert.equal(handled, 1);
    assert.equal(h.field('destination').type, 'select');
    assert.equal(h.field('date').props.readOnly, true);
    h.change('destination', '3');
    h.change('notes', 'Corrected');
    h.submit();
    await h.settle();
    assert.deepEqual(plain(h.calls[0]), [
      17,
      99,
      { expected_revision: 0, notes: 'Corrected', to_thermal_zone_id: 3 },
    ]);
    assert.equal(h.refreshes.length, 1);
    assert.equal(
      h.tree,
      null,
      'editor closes and no banner appears for the lifecycle entry',
    );
  });
}

test('lifecycle correction: failed refresh stays recoverable after the editor closes, with no second write and no banner', async () => {
  const lifecycle = movement({
    id: 99,
    kind: 'initial_location',
    from_thermal_zone: null,
  });
  const detail = box({ movements: [lifecycle] });
  let refreshAttempts = 0;
  const h = editorHarness({
    box: detail,
    onRefresh: async () => {
      refreshAttempts += 1;
      if (refreshAttempts === 1) throw new Error('offline');
      return detail;
    },
  });
  const request = () =>
    h.setProps({
      correctionRequest: { movementId: 99 },
      onCorrectionRequestHandled() {},
    });
  const hasBannerContent = () =>
    Boolean(h.find((node) => node.type === 'h2' || node.type === 'time'));
  request();
  h.flush();
  h.change('notes', 'Corrected');
  h.submit();
  await h.settle();
  assert.equal(h.calls.length, 1, 'the correction is written once');
  assert.ok(
    h.button('movementRefresh'),
    'retry is offered inside the open editor',
  );
  // Dismiss the editor with the review action: the recovery must remain reachable.
  h.click('movementReview');
  assert.equal(
    h.find((node) => node.type === 'form'),
    undefined,
  );
  assert.ok(
    h.button('movementRefresh'),
    'retry stays reachable after the editor is closed',
  );
  assert.equal(hasBannerContent(), false, 'no lifecycle banner appears');
  // Reopening from the history recovers the data instead of being blocked or writing again.
  request();
  await h.settle();
  assert.equal(refreshAttempts, 2);
  assert.equal(h.calls.length, 1, 'no duplicate POST');
  assert.equal(
    h.tree,
    null,
    'recovery finished and the lifecycle banner stays hidden',
  );
  request();
  h.flush();
  assert.ok(
    h.find((node) => node.type === 'form'),
    'the editor opens again once refresh has recovered',
  );
  assert.equal(h.calls.length, 1);
});

test('lifecycle correction: the visible retry button also recovers after dismissal, and a plain cancel leaves nothing behind', async () => {
  const lifecycle = movement({
    id: 99,
    kind: 'reactivation',
    from_thermal_zone: null,
  });
  const detail = box({ movements: [lifecycle] });
  let refreshAttempts = 0;
  const h = editorHarness({
    box: detail,
    onRefresh: async () => {
      refreshAttempts += 1;
      if (refreshAttempts === 1) throw new Error('offline');
      return detail;
    },
  });
  h.setProps({
    correctionRequest: { movementId: 99 },
    onCorrectionRequestHandled() {},
  });
  h.flush();
  h.click('cancel');
  assert.equal(h.tree, null, 'cancelling without saving leaves no recovery UI');
  h.setProps({
    correctionRequest: { movementId: 99 },
    onCorrectionRequestHandled() {},
  });
  h.flush();
  h.change('notes', 'Corrected');
  h.submit();
  await h.settle();
  h.click('movementReview');
  h.click('movementRefresh');
  await h.settle();
  assert.equal(refreshAttempts, 2);
  assert.equal(h.calls.length, 1, 'retry never resubmits the correction');
  assert.equal(h.tree, null);
});

test('history correction requests honour the unchanged eligibility rules', () => {
  const lifecycle = movement({
    id: 99,
    kind: 'initial_location',
    from_thermal_zone: null,
  });
  const request = {
    correctionRequest: { movementId: 99 },
    onCorrectionRequestHandled() {},
  };
  // Read-only role, stale id, ordinary latest movement and an older lifecycle entry are not offered.
  assert.equal(
    editorHarness({
      box: box({ movements: [lifecycle] }),
      canEdit: false,
      ...request,
    }).tree,
    null,
  );
  assert.equal(
    editorHarness({
      box: box({ movements: [lifecycle] }),
      correctionRequest: { movementId: 5 },
      onCorrectionRequestHandled() {},
    }).tree,
    null,
  );
  assert.equal(helpers.correctableLifecycleMovement(box()), null);
  const older = box({
    movements: [
      lifecycle,
      movement({ id: 100, moved_at: '2026-07-08T10:00:00Z' }),
    ],
  });
  assert.equal(helpers.correctableLifecycleMovement(older), null);
  assert.equal(
    helpers.correctableLifecycleMovement(
      box({
        movements: [
          movement({ id: 99, kind: 'unclassified', revision: undefined }),
        ],
      }),
    ),
    null,
  );
  assert.deepEqual(
    plain(helpers.correctableHistoryMovements(box()).map((entry) => entry.id)),
    [movement().id],
  );
  assert.deepEqual(
    plain(
      helpers
        .correctableHistoryMovements(
          box({
            movements: [
              movement(),
              { ...lifecycle, moved_at: '2026-07-07T10:00:00Z' },
            ],
          }),
        )
        .map((entry) => entry.id),
    ),
    [lifecycle.id],
  );
});

test('capabilities separate ordinary, lifecycle and unclassified data and conservatively restrict destination', () => {
  const capabilities = (detail, recorded = detail.movements[0]) =>
    plain(helpers.movementCorrectionCapabilities(detail, recorded));
  assert.deepEqual(capabilities(box()), {
    notes: true,
    date: true,
    destination: true,
  });
  for (const kind of ['initial_location', 'qualification', 'reactivation']) {
    assert.deepEqual(capabilities(box({ movements: [movement({ kind })] })), {
      notes: true,
      date: false,
      destination: true,
    });
  }
  // Without recorded period links (legacy rows) only the notes are editable; links alone never unlock the date of an unclassified row.
  assert.deepEqual(
    capabilities(box({ movements: [movement({ kind: 'unclassified' })] })),
    { notes: true, date: false, destination: true },
  );
  const unlinked = { has_origin_link: false, has_destination_link: false };
  for (const kind of ['ordinary', 'unclassified', 'initial_location']) {
    assert.deepEqual(
      capabilities(box({ movements: [movement({ kind, ...unlinked })] })),
      { notes: true, date: false, destination: false },
    );
  }
  assert.deepEqual(
    capabilities(box({ movements: [movement({ has_origin_link: false })] })),
    { notes: true, date: false, destination: true },
  );
  assert.deepEqual(
    capabilities(
      box({ movements: [movement({ has_destination_link: undefined })] }),
    ),
    { notes: true, date: false, destination: false },
  );
  for (const revision of [undefined, null, -1, 0.5]) {
    assert.deepEqual(
      capabilities(box({ movements: [movement({ revision })] })),
      { notes: false, date: false, destination: false },
    );
  }
  for (const extra of [
    { status: 'inactive' },
    { thermal_zone: null },
    { locations: [] },
    { locations: [box().locations[0], { ...box().locations[0], id: 23 }] },
    { locations: [{ ...box().locations[0], end_date_unknown: true }] },
    { movements: [movement(), movement({ id: 13 })] },
  ])
    assert.equal(capabilities(box(extra)).destination, false);
  assert.equal(
    capabilities(box({ movements: [movement({ moved_at: '2026-07-06' })] }))
      .date,
    false,
  );
  const tied = box({ movements: [movement(), movement({ id: 13 })] });
  assert.equal(helpers.latestPersistedMovement(tied).id, 13);
  assert.equal(
    helpers.movementKindKey(movement({ kind: 'future_kind' })),
    'movementKindUnclassified',
  );
});

test('error helper maps codes/statuses and does not interpret arbitrary objects as trusted API errors', () => {
  for (const [code, key] of [
    ['box_movement_changed', 'movementErrorChanged'],
    ['box_movement_week_conflict', 'movementErrorWeekConflict'],
    ['movement_provenance_unresolved', 'movementErrorProvenance'],
    ['movement_period_link_missing', 'movementErrorMissingLink'],
    ['movement_not_terminal', 'movementErrorNotTerminal'],
    ['movement_date_outside_week', 'movementErrorOutsideWeek'],
  ])
    assert.equal(helpers.movementCorrectionErrorKey(failure(code)), key);
  for (const [status, key] of [
    [400, 'movementErrorValidation'],
    [401, 'movementErrorForbidden'],
    [403, 'movementErrorForbidden'],
    [404, 'movementErrorNotFound'],
    [409, 'movementErrorConflict'],
    [500, 'movementErrorSave'],
  ]) {
    assert.equal(
      helpers.movementCorrectionErrorKey(failure('unknown', status)),
      key,
    );
  }
  assert.equal(
    helpers.movementCorrectionErrorKey({
      data: { code: 'box_movement_changed' },
    }),
    'movementErrorSave',
  );
});

function movementAppHarness() {
  const h = appHarness();
  for (const name of ['correctMovement', 'refreshMovementState'])
    h.evaluate(functionNode(name).getText(ast));
  return h;
}

test('App correctMovement PATCH uses the revision payload and propagates server failures', async () => {
  const h = movementAppHarness(),
    payload = { expected_revision: 0, notes: 'Corrected' };
  const pending = h.context.correctMovement(17, 12, payload);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].method, 'apiPatch');
  assert.equal(h.requests[0].url, '/api/boxes/17/movements/12/');
  assert.equal(h.requests[0].payload, payload);
  const saved = box();
  saved.movements[0] = {
    ...saved.movements[0],
    revision: 1,
    notes: 'Corrected',
  };
  h.requests[0].resolve(saved);
  await pending;
  assert.equal(
    h.state.data.boxDetails[17],
    saved,
    'retain the committed correction before the refresh',
  );
  assert.equal(
    h.requests.length,
    1,
    'component owns refresh, not the PATCH handler',
  );
  const error = failure('box_movement_week_conflict');
  const refused = h.context.correctMovement(17, 12, payload);
  h.requests[1].reject(error);
  await assert.rejects(refused, (received) => received === error);
});

test('App refresh fetches box and all zone pages, merges detail and invalidates dependent summaries', async () => {
  const h = movementAppHarness();
  h.state.data.boxes = [{ id: 99 }];
  const pending = h.context.refreshMovementState(17);
  // Observe rejection immediately so a pagination regression is a test failure,
  // not an unhandled rejection after the test has already finished.
  const outcome = pending.then(
    (detail) => ({ detail }),
    (error) => ({ error }),
  );
  assert.deepEqual(
    h.requests.map((request) => [request.method, request.url]),
    [
      ['apiGet', '/api/boxes/17/'],
      ['apiGet', '/api/thermal-zones/'],
    ],
  );
  const detail = box();
  h.requests[0].resolve(detail);
  h.requests[1].resolve({
    results: [destination],
    next: '/api/thermal-zones/?page=2',
  });
  await tick();
  if (!h.requests[2]) {
    const result = await outcome;
    assert.fail(
      `Zone pagination stopped before page 2: ${result.error?.stack ?? 'no next request'}`,
    );
  }
  assert.equal(h.requests[2].url, '/api/thermal-zones/?page=2');
  h.requests[2].resolve({ results: [alternative], next: null });
  assert.equal(await pending, detail);
  assert.equal(h.state.data.boxDetails[17], detail);
  assert.deepEqual(
    h.state.data.boxes.map((item) => item.id),
    [99, 17],
  );
  assert.deepEqual(plain(h.state.data.zones), [destination, alternative]);
  assert.equal(h.state.data.overview, null);
  assert.equal(h.state.data.exportOptions, null);
});

for (const operation of ['correctMovement', 'refreshMovementState']) {
  test(`App ${operation} rejects stale organization requests without state updates`, async () => {
    const h = movementAppHarness();
    const before = h.state.data;
    const pending =
      operation === 'correctMovement'
        ? h.context.correctMovement(17, 12, {
            expected_revision: 0,
            notes: 'Old',
          })
        : h.context.refreshMovementState(17);
    h.switchOrganization();
    h.requests.forEach((request) => {
      request.resolve(
        request.url.includes('thermal-zones')
          ? { results: [], next: null }
          : box(),
      );
    });
    await assert.rejects(
      pending,
      (error) => error instanceof h.context.ApiResourceCancelledError,
    );
    assert.equal(h.state.data, before);
  });
}

test('source contracts: movement editor wiring stays independent of measurement editor and responsive CSS permits narrow fields/actions', () => {
  assert.match(appSource, /onCorrectMovement=\{correctMovement\}/);
  assert.match(appSource, /onRefreshMovementState=\{refreshMovementState\}/);
  assert.doesNotMatch(appSource, /<MovementCorrectionEditor\b/);
  assert.match(
    boxSource,
    /<MovementCorrectionEditor[\s\S]*?canEdit=\{canWriteLabData\}[\s\S]*?onCorrect=\{onCorrectMovement\}[\s\S]*?onRefresh=\{onRefreshMovementState\}/,
  );
  const css = read('styles/pages/box-detail.css');
  assert.match(css, /\.box-history-stack \{[^}]*grid-area: insights/);
  for (const selector of ['movement-correction-fields']) {
    const block = css.match(new RegExp(`\\.${selector}\\s*\\{([^}]+)\\}`))?.[1];
    assert.ok(block, `Missing ${selector}`);
    assert.match(
      block,
      /repeat\(auto-fit,\s*minmax\(min\(100%,\s*\d+px\),\s*1fr\)\)/,
    );
  }
  assert.match(
    read('components/MovementCorrectionEditor.tsx'),
    /className="measurement-actions-row"/,
  );
  assert.match(
    resolveControlSizes(css),
    /\.measurement-cancel-button\s*\{[^}]*min-height:\s*44px/,
  );
  assert.match(
    css,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.movement-correction-editor[^}]*animation:\s*none/,
  );
});

test('editor refuses a date outside the original Paris week locally and saves one inside it', async () => {
  const h = editorHarness();
  h.openMovement();
  h.change('date', '2026-07-13T00:00:00'); // Monday after the original Monday week
  h.submit();
  await h.settle();
  assert.equal(h.calls.length, 0);
  assert.equal(
    text(h.find((node) => node.props.role === 'alert')),
    h.t('movementTimeOutsideWeek'),
  );
  h.change('date', '2026-07-12T23:59:59');
  h.submit();
  await h.settle();
  assert.deepEqual(plain(h.calls), [
    [17, 12, { expected_revision: 0, moved_at: '2026-07-12T21:59:59.000Z' }],
  ]);
});

test('movements without a safe date or destination correction expose no editor, in either language', () => {
  const unlinked = { has_origin_link: false, has_destination_link: false };
  const cases = [
    movement({ kind: 'unclassified', ...unlinked }),
    movement({ kind: 'ordinary', ...unlinked }),
    movement({ kind: 'initial_location', ...unlinked }),
    movement({ kind: 'unclassified', has_destination_link: undefined }),
  ];
  for (const language of ['fr', 'en'])
    for (const recorded of cases) {
      const h = editorHarness({
        language,
        box: box({ movements: [recorded] }),
      });
      h.openMovement();
      assert.equal(h.tree, null);
    }
  const nonTerminal = box({
    movements: [
      movement(),
      movement({ id: 13, moved_at: '2026-07-20T10:00:00Z' }),
    ],
  });
  // The older ordinary movement keeps its date correction even when its destination is locked.
  assert.deepEqual(
    plain(
      helpers.movementCorrectionCapabilities(
        nonTerminal,
        nonTerminal.movements[0],
      ),
    ),
    { notes: true, date: true, destination: false },
  );
  assert.equal(
    helpers.canCorrectMovement({
      notes: true,
      date: false,
      destination: false,
    }),
    false,
  );
  assert.equal(
    helpers.canCorrectMovement({ notes: false, date: true, destination: true }),
    false,
  );
  const readOnly = editorHarness({ canEdit: false });
  readOnly.openMovement();
  assert.equal(readOnly.tree, null);
});

const adminDesktop = () => editorHarness({ allowAnotherWeek: true });
const feedbackText = (h) =>
  h.nodes
    .filter((node) => node.type === 'p' && node.props.role === 'alert')
    .map(text)
    .join(' ');

test('an Admin on desktop edits the day and time apart; the same week keeps the time', async () => {
  const h = adminDesktop();
  h.openMovement();
  assert.equal(h.field('date').props.type, 'date');
  assert.equal(h.field('date').props.value, '2026-07-06');
  assert.equal(h.field('time').props.type, 'time');
  assert.equal(h.field('time').props.value, '12:12:13');
  assert.equal(h.focused.props.id, h.field('date').props.id);
  h.change('date', '2026-07-08');
  const timeLabel = h.find(
    (node) => node.type === 'label' && node.props.htmlFor?.endsWith('-time'),
  );
  assert.equal(timeLabel.props.className, undefined);
  assert.equal(h.field('time').props.disabled, false);
  h.submit();
  await h.settle();
  assert.deepEqual(plain(h.calls[0][2]), {
    expected_revision: 0,
    moved_at: '2026-07-08T10:12:13.000Z',
  });
});

test('a day in another week hides the time in place and sends the day alone', async () => {
  const h = adminDesktop();
  h.openMovement();
  h.change('date', '2026-06-22');
  const timeLabel = h.find(
    (node) => node.type === 'label' && node.props.htmlFor?.endsWith('-time'),
  );
  // Hidden, not removed: the label keeps its place and leaves the tab order.
  assert.equal(timeLabel.props.className, 'hidden');
  assert.equal(timeLabel.props['aria-hidden'], true);
  assert.equal(h.field('time').props.disabled, true);
  const [before, after] = h.nodes.filter((node) => node.type === 'figure');
  assert.deepEqual(JSON.parse(before.props['data-timeline']).changes, [
    { date: '2026-07-06', removed: true },
  ]);
  assert.deepEqual(JSON.parse(after.props['data-timeline']).changes, [
    '2026-06-22',
  ]);
  assert.equal(
    text(h.find((node) => node.props.className === 'summary')),
    h
      .t('movementCorrectionDaySummary')
      .replace('{location}', 'Destination zone')
      .replace('{date}', 'day:2026-06-22'),
  );
  h.submit();
  await h.settle();
  assert.deepEqual(plain(h.calls[0][2]), {
    expected_revision: 0,
    date: '2026-06-22',
  });
});

test('the bars appear only once the day changes', () => {
  const h = adminDesktop();
  h.openMovement();
  assert.equal(h.nodes.filter((node) => node.type === 'figure').length, 0);
  h.change('time', '08:00');
  assert.equal(h.nodes.filter((node) => node.type === 'figure').length, 0);
  assert.equal(h.field('time').props.value, '08:00:00');
});

for (const [label, overrides] of [
  ['a technician on desktop', { allowAnotherWeek: false }],
  ['an Admin on tablet', { allowAnotherWeek: true, isDesktop: false }],
]) {
  test(`${label} keeps the in-week date and time field`, () => {
    const h = editorHarness(overrides);
    h.openMovement();
    assert.equal(h.field('date').props.type, 'datetime-local');
    assert.equal(h.field('time'), undefined);
    assert.equal(h.field('date').props.min, '2026-07-06T00:00:00');
    assert.equal(h.field('date').props.max, '2026-07-12T23:59:59');
  });
}

test('an Admin on desktop can open an older movement and only its date changes', async () => {
  const older = movement({
    id: 11,
    revision: 3,
    moved_at: '2026-05-04T10:00:00Z',
    from_thermal_zone: alternative,
    to_thermal_zone: origin,
  });
  const latest = movement({ from_thermal_zone: origin });
  const withHistory = box({ movements: [older, latest] });
  assert.deepEqual(
    plain(
      helpers.correctableHistoryMovements(withHistory).map((row) => row.id),
    ),
    [12],
  );
  assert.deepEqual(
    plain(
      helpers
        .correctableHistoryMovements(withHistory, { anotherWeek: true })
        .map((row) => row.id),
    ),
    [12, 11],
  );
  const technician = editorHarness({ box: withHistory });
  technician.openMovement(11);
  assert.equal(technician.tree, null);

  const h = editorHarness({ box: withHistory, allowAnotherWeek: true });
  h.openMovement(11);
  assert.equal(h.field('date').props.value, '2026-05-04');
  // Not the terminal movement: the destination stays read only.
  assert.equal(h.field('destination').type, 'input');
  assert.equal(h.field('destination').props.readOnly, true);
  // The draft is not locked by the newer movement: it is checked by its own ID.
  assert.equal(
    h.find((node) => node.type === 'fieldset').props.disabled,
    false,
  );
  h.change('date', '2026-05-18');
  h.submit();
  await h.settle();
  assert.equal(h.calls[0][1], 11);
  assert.deepEqual(plain(h.calls[0][2]), {
    expected_revision: 3,
    date: '2026-05-18',
  });
});

for (const [code, status, facts, key, date] of [
  ['movement_week_correction_forbidden', 403, {}, 'movementWeekForbiddenError'],
  ['movement_date_same_week', 400, {}, 'movementSameWeekError'],
  ['movement_date_in_future', 400, {}, 'movementErrorFuture'],
  ['movement_before_creation', 409, {}, 'movementBeforeCreationError'],
  ['movement_box_inactive', 409, {}, 'movementBoxInactiveError'],
  ['movement_lifecycle_barrier', 409, {}, 'movementLifecycleBarrierError'],
  ['movement_lifecycle_unproven', 409, {}, 'movementLifecycleUnprovenError'],
  ['movement_historical_evidence', 409, {}, 'movementHistoricalEvidenceError'],
  ['movement_period_link_missing', 409, {}, 'movementErrorMissingLink'],
  ['box_transferred', 409, {}, 'boxInfoTransferred'],
  [
    'box_movement_week_conflict',
    409,
    { conflicting_movement_id: 30, iso_week_start: '2026-06-22' },
    'movementWeekConflictDatedError',
    '2026-06-22',
  ],
  ['box_movement_week_conflict', 409, {}, 'movementErrorWeekConflict'],
  [
    'movement_chronology_conflict',
    409,
    {
      movement_id: 12,
      blocking_movement: { id: 9, kind: 'ordinary', date: '2026-06-01' },
    },
    'movementChronologyDatedError',
    '2026-06-01',
  ],
  ['movement_chronology_conflict', 409, {}, 'movementErrorChronology'],
]) {
  test(`another week refusal ${code}${date ? ' with its date' : ''} is one plain sentence`, async () => {
    const h = editorHarness({
      allowAnotherWeek: true,
      onCorrect: async () => {
        throw new ApiError(status, 'Test refusal', { code, ...facts });
      },
    });
    h.openMovement();
    h.change('date', '2026-06-22');
    h.submit();
    await h.settle();
    const expected = date
      ? h.t(key).replace('{date}', `day:${date}`)
      : h.t(key);
    assert.equal(feedbackText(h), expected);
    assert.doesNotMatch(expected, /\{/);
    // A refusal never forces: the draft stays open for another day.
    assert.equal(h.field('date').props.value, '2026-06-22');
  });
}

test('a network failure keeps the draft and saves once on retry', async () => {
  let fail = true;
  const h = editorHarness({
    allowAnotherWeek: true,
    onCorrect: async (...args) => {
      if (fail) {
        fail = false;
        throw new TypeError('Failed to fetch');
      }
      h.calls.push(args);
    },
  });
  h.openMovement();
  h.change('date', '2026-06-22');
  h.submit();
  h.submit();
  await h.settle();
  assert.equal(feedbackText(h), h.t('movementErrorSave'));
  h.submit();
  await h.settle();
  assert.equal(h.calls.length, 1);
  assert.equal(h.focused, h.trigger);
});

const saveButton = (h) =>
  h.find((node) => node.props.className === 'measurement-save-button');
const nodeTexts = (h) => h.nodes.map(text).join(' ');

for (const [label, day] of [
  ['an empty day', ''],
  ['an impossible day', '2026-02-30'],
  ['a malformed day', '2026-7-6'],
]) {
  test(`${label} never reaches the timeline and keeps the time apart`, async () => {
    const h = adminDesktop();
    h.openMovement();
    h.change('date', '2026-06-22');
    h.change('date', day);
    assert.equal(h.field('date').props.value, day);
    // The time is its own value: clearing the day never shifts it.
    assert.equal(h.field('time').props.value, '12:12:13');
    assert.equal(h.field('time').props.disabled, false);
    assert.equal(h.nodes.filter((node) => node.type === 'figure').length, 0);
    assert.equal(
      h.find((node) => node.props.className === 'summary'),
      undefined,
    );
    assert.doesNotMatch(nodeTexts(h), /day:/);
    assert.match(nodeTexts(h), new RegExp(h.t('speciesStrainEditInvalidDate')));
    assert.equal(h.field('date').props['aria-invalid'], true);
    assert.equal(saveButton(h).props.disabled, true);
    h.submit();
    await h.settle();
    assert.equal(h.calls.length, 0);
    // The original day comes back with its own time and nothing to save.
    h.change('date', '2026-07-06');
    assert.equal(h.field('time').props.value, '12:12:13');
    assert.equal(h.field('date').props['aria-invalid'], undefined);
    assert.equal(saveButton(h), undefined);
  });
}

test('a cleared time keeps the day and leaves Save unavailable with a plain message', async () => {
  const h = adminDesktop();
  h.openMovement();
  h.change('time', '');
  assert.equal(h.field('date').props.value, '2026-07-06');
  assert.equal(h.field('time').props.value, '');
  assert.equal(h.field('time').props['aria-invalid'], true);
  assert.match(nodeTexts(h), new RegExp(h.t('movementTimeInvalid')));
  assert.equal(saveButton(h).props.disabled, true);
  h.submit();
  await h.settle();
  assert.equal(h.calls.length, 0);
  // Another week needs no time: the cleared time no longer blocks the day.
  h.change('date', '2026-06-22');
  assert.equal(saveButton(h).props.disabled, false);
  h.submit();
  await h.settle();
  assert.deepEqual(plain(h.calls[0][2]), {
    expected_revision: 0,
    date: '2026-06-22',
  });
});

test('going back to the original day restores the time field and drops the bars', () => {
  const h = adminDesktop();
  h.openMovement();
  h.change('time', '08:30');
  h.change('date', '2026-06-22');
  assert.equal(h.nodes.filter((node) => node.type === 'figure').length, 2);
  h.change('date', '2026-07-06');
  const timeLabel = h.find(
    (node) => node.type === 'label' && node.props.htmlFor?.endsWith('-time'),
  );
  assert.equal(timeLabel.props.className, undefined);
  assert.equal(h.field('time').props.value, '08:30:00');
  assert.equal(h.nodes.filter((node) => node.type === 'figure').length, 0);
  h.change('time', '12:12:13');
  assert.equal(saveButton(h), undefined);
});

test('with a new day and a new destination, After names the destination that is sent', async () => {
  const h = adminDesktop();
  h.openMovement();
  h.change('destination', '3');
  h.change('date', '2026-06-22');
  const [before, after] = h.nodes.filter((node) => node.type === 'figure');
  const names = (figure) =>
    JSON.parse(figure.props['data-timeline']).segments.map(
      (segment) => segment.location,
    );
  assert.deepEqual(names(before), ['Origin zone', 'Destination zone']);
  assert.deepEqual(names(after), ['Origin zone', 'Alternative zone']);
  assert.equal(
    text(h.find((node) => node.props.className === 'summary')),
    h
      .t('movementCorrectionDaySummary')
      .replace('{location}', 'Alternative zone')
      .replace('{date}', 'day:2026-06-22'),
  );
  h.submit();
  await h.settle();
  assert.deepEqual(plain(h.calls[0][2]), {
    expected_revision: 0,
    date: '2026-06-22',
    to_thermal_zone_id: 3,
  });
});

const olderHistory = () =>
  box({
    movements: [
      movement({
        id: 11,
        revision: 3,
        moved_at: '2026-05-04T10:00:00Z',
        from_thermal_zone: alternative,
        to_thermal_zone: origin,
      }),
      movement({ from_thermal_zone: origin }),
    ],
  });

for (const [label, lost] of [
  ['the window becomes tablet width', { isDesktop: false }],
  ['the role or institution no longer allows it', { allowAnotherWeek: false }],
]) {
  test(`an older-movement draft blocks Save and keeps its text when ${label}`, async () => {
    const h = editorHarness({ box: olderHistory(), allowAnotherWeek: true });
    h.openMovement(11);
    h.change('date', '2026-05-18');
    h.change('notes', 'Typed note');
    h.setProps(lost);
    h.flush();
    // The same fields stay, with what was typed.
    assert.equal(h.field('date').props.type, 'date');
    assert.equal(h.field('date').props.value, '2026-05-18');
    assert.equal(h.field('notes').props.value, 'Typed note');
    assert.match(nodeTexts(h), new RegExp(h.t('movementAdminDesktopOnlyNote')));
    assert.equal(saveButton(h).props.disabled, true);
    assert.equal(h.button('cancel').props.disabled, false);
    h.submit();
    await saveButton(h).props.onClick();
    await h.settle();
    assert.equal(h.calls.length, 0);
    // Access back: the same draft saves.
    h.setProps({ isDesktop: true, allowAnotherWeek: true });
    assert.equal(saveButton(h).props.disabled, false);
    h.submit();
    await h.settle();
    assert.deepEqual(plain(h.calls[0][2]), {
      expected_revision: 3,
      date: '2026-05-18',
      notes: 'Typed note',
    });
  });
}

test('a movement followed by a reactivation follows one rule to offer, open and save', async () => {
  const followed = box({
    movements: [
      movement({ id: 11, revision: 3, moved_at: '2026-05-04T10:00:00Z' }),
      movement({
        id: 12,
        kind: 'reactivation',
        moved_at: '2026-06-01T10:00:00Z',
        from_thermal_zone: destination,
      }),
    ],
  });
  // Only the latest movement overall is offered without Admin desktop access.
  assert.deepEqual(
    plain(helpers.correctableHistoryMovements(followed).map((row) => row.id)),
    [12],
  );
  const h = editorHarness({ box: followed, allowAnotherWeek: true });
  h.openMovement(11);
  h.change('date', '2026-05-05');
  assert.equal(saveButton(h).props.disabled, false);
  h.setProps({ isDesktop: false });
  h.flush();
  assert.equal(h.field('date').props.value, '2026-05-05');
  assert.match(nodeTexts(h), new RegExp(h.t('movementAdminDesktopOnlyNote')));
  assert.equal(saveButton(h).props.disabled, true);
  h.submit();
  await h.settle();
  assert.equal(h.calls.length, 0);
});

test('a latest-movement draft is reviewed again once a newer movement exists', () => {
  const h = editorHarness();
  h.openMovement();
  h.change('notes', 'Typed note');
  assert.equal(saveButton(h).props.disabled, false);
  // A reactivation recorded meanwhile: the draft is no longer the latest one.
  h.setProps({
    box: box({
      movements: [
        movement(),
        movement({
          id: 13,
          kind: 'reactivation',
          moved_at: '2026-07-20T10:00:00Z',
          from_thermal_zone: destination,
        }),
      ],
    }),
  });
  h.flush();
  assert.equal(h.field('notes').props.value, 'Typed note');
  assert.equal(saveButton(h).props.disabled, true);
});

test('a day in another week is blocked once the user is no longer an Admin', async () => {
  const h = adminDesktop();
  h.openMovement();
  h.change('date', '2026-06-22');
  h.setProps({ allowAnotherWeek: false });
  assert.equal(h.field('date').props.value, '2026-06-22');
  assert.match(nodeTexts(h), new RegExp(h.t('movementAdminDesktopOnlyNote')));
  assert.equal(saveButton(h).props.disabled, true);
  h.submit();
  await h.settle();
  assert.equal(h.calls.length, 0);
  // Back in the recorded week, the latest movement stays correctable as today.
  h.change('date', '2026-07-08');
  assert.doesNotMatch(
    nodeTexts(h),
    new RegExp(h.t('movementAdminDesktopOnlyNote')),
  );
  assert.equal(saveButton(h).props.disabled, false);
});

for (const [language, contact] of [
  ['fr', /Merci de contacter un administrateur\.$/],
  ['en', /Please contact your administrator\.$/],
  ['ja', /管理者にお問い合わせください。$/],
]) {
  test(`a missing right to correct says to contact an administrator (${language})`, async () => {
    for (const [code, status] of [
      ['movement_week_correction_forbidden', 403],
      ['permission_denied', 403],
    ]) {
      const h = editorHarness({
        language,
        allowAnotherWeek: true,
        onCorrect: async () => {
          throw new ApiError(status, 'Test refusal', { code });
        },
      });
      h.openMovement();
      h.change('date', '2026-06-22');
      h.submit();
      await h.settle();
      assert.match(feedbackText(h), contact, code);
    }
  });
}

test('French movement copy says déplacement, as "Corriger le déplacement" does', () => {
  const french = catalogues.fr;
  assert.equal(french.movementCorrect, 'Corriger ce déplacement');
  const stray = Object.keys(french).filter(
    (key) => key.startsWith('movement') && /mouvement/i.test(french[key]),
  );
  assert.deepEqual(stray, []);
  // English and Japanese keep their meaning.
  assert.equal(catalogues.en.movementCorrect, 'Correct this movement');
  assert.equal(catalogues.ja.movementCorrect, 'この移動記録を修正');
});
