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

import { moduleLoader } from './sharing-test-harness.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

const load = moduleLoader();

const weekday = load('src/utils/weekday.ts');
const { userHasAdminRole } = load('src/utils/profilePermissions.ts');
const { translations, createTranslator, getLanguageLocale } = loadI18n();

const boxSource = read('../src/components/BoxPage.tsx');
const boxPageAst = ts.createSourceFile(
  'BoxPage.tsx',
  boxSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const boxBody = functionNode('BoxPage').getText(boxPageAst);

let plannedWeekdayProp;
function findHeaderProp(node) {
  if (
    ts.isJsxSelfClosingElement(node) &&
    node.tagName.getText(boxPageAst) === 'BoxHeader'
  ) {
    plannedWeekdayProp = node.attributes.properties.find(
      (attribute) =>
        ts.isJsxAttribute(attribute) &&
        attribute.name.getText(boxPageAst) === 'plannedWeekday',
    );
  }
  ts.forEachChild(node, findHeaderProp);
}
findHeaderProp(boxPageAst);
assert.ok(
  plannedWeekdayProp?.initializer?.expression,
  'BoxPage must pass the planned weekday field to BoxHeader',
);

// The real computation block between the status gate and the action list.
const computationSource = boxBody.slice(
  boxBody.indexOf('const canEditPlannedWeekday'),
  boxBody.indexOf('type BoxAction'),
);

function evaluate(code, context) {
  return vm.runInNewContext(
    ts.transpileModule(code, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.None,
        jsx: ts.JsxEmit.React,
      },
    }).outputText,
    context,
  );
}

const organization = { id: 1, name: 'Isolated laboratory' };
const adminProfile = {
  is_superuser: false,
  active_organization: organization,
  memberships: [{ organization, role: 'admin' }],
};
const technicianProfile = {
  is_superuser: false,
  active_organization: organization,
  memberships: [{ organization, role: 'lab_technician' }],
};
const viewerProfile = {
  is_superuser: false,
  active_organization: organization,
  memberships: [{ organization, role: 'viewer' }],
};

function computePlannedWeekday({
  profile,
  planned_weekday = null,
  language = 'fr',
}) {
  const context = {
    profile,
    box: { organization, planned_weekday },
    language,
    t: createTranslator(language),
    userHasAdminRole,
    formatWeekdayName: weekday.formatWeekdayName,
    getLanguageLocale,
  };
  evaluate(
    `${computationSource}\nglobalThis.result = { canEditPlannedWeekday, plannedWeekdayValue };`,
    context,
  );
  return context.result;
}

// The record day field BoxPage hands to BoxHeader; BoxHeader renders a button
// only when `onActivate` is set (src/components/BoxHeader.test.tsx).
function renderHeader({ profile, planned_weekday = null, language = 'fr' }) {
  const calls = [];
  const context = {
    box: { id: 7, organization, planned_weekday },
    t: createTranslator(language),
    setPlannedWeekdayError: (value) => calls.push(['weekday-error', value]),
    setIsPlannedWeekdayOpen: (value) => calls.push(['weekday-open', value]),
    profile,
    language,
    userHasAdminRole,
    formatWeekdayName: weekday.formatWeekdayName,
    getLanguageLocale,
  };
  evaluate(
    `${computationSource}\nglobalThis.field = (${plannedWeekdayProp.initializer.expression.getText(boxPageAst)});`,
    context,
  );
  return { field: context.field, calls };
}

function walk(node, visit) {
  if (Array.isArray(node)) {
    node.forEach((child) => {
      walk(child, visit);
    });
    return;
  }
  if (!node || typeof node !== 'object') return;
  visit(node);
  walk(node.props?.children, visit);
}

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

// --- Box page header: day shown, none shown, admin-only editor ---

for (const language of ['fr', 'en', 'ja']) {
  test(`header shows the planned day from the locale in ${language}`, () => {
    const { field } = renderHeader({
      profile: viewerProfile,
      planned_weekday: 3,
      language,
    });
    assert.equal(field.label, translations[language].plannedWeekdayLabel);
    assert.equal(
      field.value,
      weekday.formatWeekdayName(3, getLanguageLocale(language)),
    );
  });

  test(`header shows the no-day text in ${language} when planned_weekday is null`, () => {
    const { field } = renderHeader({
      profile: viewerProfile,
      planned_weekday: null,
      language,
    });
    assert.equal(field.label, translations[language].plannedWeekdayLabel);
    assert.equal(field.value, translations[language].plannedWeekdayValueNone);
  });
}

test('the empty record day value reads "Aucun" / "None"', () => {
  assert.equal(translations.fr.plannedWeekdayValueNone, 'Aucun');
  assert.equal(translations.en.plannedWeekdayValueNone, 'None');
  assert.ok(translations.ja.plannedWeekdayValueNone);
});

test('admin header field opens the editor; others get a read-only field', () => {
  for (const [profile, canEdit] of [
    [adminProfile, true],
    [{ ...adminProfile, is_superuser: true }, true],
    [technicianProfile, false],
    [viewerProfile, false],
  ]) {
    const { field, calls } = renderHeader({
      profile,
      planned_weekday: 3,
      language: 'fr',
    });
    assert.equal(field.label, 'Jour de relevé');
    assert.equal(field.value, 'mercredi');
    assert.equal(
      typeof field.onActivate,
      canEdit ? 'function' : 'undefined',
      `editor for ${JSON.stringify(profile.memberships ?? 'superuser')}`,
    );
    if (canEdit) {
      field.onActivate();
      assert.deepEqual(calls, [
        ['weekday-error', null],
        ['weekday-open', true],
      ]);
    }
  }
  assert.match(
    readFileSync(
      new URL('../src/components/BoxHeader.tsx', import.meta.url),
      'utf8',
    ),
    /\{ \.\.\.plannedWeekday, hook: 'box-planned-weekday-link' \}/,
  );
});

test('admin gate uses the existing permission data scoped to the box organization', () => {
  assert.equal(
    computePlannedWeekday({ profile: adminProfile, planned_weekday: 1 })
      .canEditPlannedWeekday,
    true,
  );
  assert.equal(
    computePlannedWeekday({ profile: technicianProfile }).canEditPlannedWeekday,
    false,
  );
  assert.equal(
    computePlannedWeekday({ profile: viewerProfile }).canEditPlannedWeekday,
    false,
  );
  assert.equal(
    computePlannedWeekday({ profile: null }).canEditPlannedWeekday,
    false,
  );
  const foreignAdmin = {
    is_superuser: false,
    active_organization: organization,
    memberships: [
      { organization: { id: 2, name: 'Other lab' }, role: 'admin' },
    ],
  };
  assert.equal(
    computePlannedWeekday({ profile: foreignAdmin }).canEditPlannedWeekday,
    false,
  );
  assert.equal(
    computePlannedWeekday({
      profile: adminProfile,
      planned_weekday: 3,
      language: 'fr',
    }).plannedWeekdayValue,
    'mercredi',
  );
  assert.equal(
    computePlannedWeekday({
      profile: adminProfile,
      planned_weekday: 3,
      language: 'en',
    }).plannedWeekdayValue,
    'Wednesday',
  );
  assert.equal(
    computePlannedWeekday({
      profile: adminProfile,
      planned_weekday: null,
      language: 'fr',
    }).plannedWeekdayValue,
    'Aucun',
  );
});

// --- PATCH mutation in App: success and error ---

const harnessBox = {
  id: 7,
  global_code: 'BOX-7',
  organization,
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

test('updatePlannedWeekday PATCHes the admin endpoint and publishes the returned detail', async () => {
  const h = appHarness();
  installUpdatePlannedWeekday(h);
  h.state.data = {
    ...h.state.data,
    boxes: [harnessBox],
    boxDetails: { 7: { ...harnessBox } },
  };
  const pending = h.context.updatePlannedWeekday(7, 3);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].method, 'apiPatch');
  assert.equal(h.requests[0].url, '/api/boxes/7/planned-weekday/');
  assert.deepEqual(plain(h.requests[0].payload), { planned_weekday: 3 });
  h.requests[0].resolve({ ...harnessBox, planned_weekday: 3 });
  await tick();
  assert.equal(h.state.data.boxDetails[7].planned_weekday, 3);
  assert.equal(h.state.data.overview, null);
  // A guarded fresh read follows the write.
  assert.equal(h.requests[1].method, 'apiGet');
  assert.equal(h.requests[1].url, '/api/boxes/7/');
  h.requests[1].resolve({ ...harnessBox, planned_weekday: 3 });
  await pending;
  assert.equal(h.state.data.boxDetails[7].planned_weekday, 3);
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
  await tick();
  h.requests[1].resolve({ ...harnessBox, planned_weekday: null });
  await pending;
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
  assert.equal(
    h.requests.filter((request) => request.method !== 'apiPatch').length,
    0,
  );
  assert.equal(h.state.data.boxDetails[7].planned_weekday, null);
});

// --- 403 maps to the translated permission-denial message ---

test('getPlannedWeekdayError maps 403 to the admin-contact message and other errors to the API detail', () => {
  class ApiError extends Error {
    constructor(status, message) {
      super(message);
      this.status = status;
    }
  }
  const node = (() => {
    let found;
    function visit(child) {
      if (
        ts.isFunctionDeclaration(child) &&
        child.name?.text === 'getPlannedWeekdayError'
      )
        found = child;
      ts.forEachChild(child, visit);
    }
    visit(boxPageAst);
    assert.ok(found, 'BoxPage must own getPlannedWeekdayError');
    return found;
  })();
  const context = {
    ApiError,
    getErrorMessage: (error) =>
      error instanceof ApiError ? error.message : 'fallback',
    t: createTranslator('fr'),
  };
  evaluate(
    `${node.getText(boxPageAst)}\nglobalThis.getError = getPlannedWeekdayError;`,
    context,
  );
  assert.equal(
    context.getError(new ApiError(403, 'Forbidden'), context.t),
    translations.fr.plannedWeekdayForbidden,
  );
  assert.match(translations.fr.plannedWeekdayForbidden, /administrateur/);
  assert.equal(
    context.getError(new ApiError(400, 'Bad value'), context.t),
    'Bad value',
  );
  assert.equal(context.getError(new Error('offline'), context.t), 'fallback');
});

// --- PlannedWeekdayDialog: locale options, none option, payload ---

function dialogRuntime() {
  const slots = [];
  let cursor = 0;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots))
        slots[index] = typeof initial === 'function' ? initial() : initial;
      return [
        slots[index],
        (value) => {
          slots[index] =
            typeof value === 'function' ? value(slots[index]) : value;
        },
      ];
    },
    useRef: (value) => ({ current: value }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (factory) => factory(),
  };
  const jsx = (type, props, key) => ({ type, props: props ?? {}, key });
  const exports = {};
  const code = ts.transpileModule(
    read('../src/components/PlannedWeekdayDialog.tsx'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    },
  ).outputText;
  vm.runInNewContext(code, {
    exports,
    require(name) {
      if (name === 'react') return react;
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name === '../i18n') return loadI18n();
      if (name === '../utils/weekday') return weekday;
      if (name === '../hooks/useMutationDialog')
        return {
          default: () => ({
            dialogRef: { current: null },
            initialFocusRef: { current: null },
            isBusy: false,
            close: () => {},
            submit: async (operation) => operation(),
          }),
        };
      if (name === './ModalPortal')
        return { default: ({ children }) => children };
      if (name === './PolypbaseIcon') return { default: () => null };
      if (name === './PlannedWeekdayDialog.module.css')
        return { default: { help: 'help', field: 'field' } };
      throw new Error(`Unexpected import: ${name}`);
    },
  });
  const Dialog = exports.default;
  return {
    render(props) {
      cursor = 0;
      return Dialog(props);
    },
  };
}

function dialogSelect(tree) {
  let select;
  walk(tree, (node) => {
    if (node.type === 'select' && node.props.name === 'planned_weekday')
      select = node;
  });
  assert.ok(select, 'dialog must render the planned_weekday select');
  return select;
}

function dialogSubmitButton(tree) {
  let button;
  walk(tree, (node) => {
    if (node.type === 'button' && node.props.type === 'submit') button = node;
  });
  assert.ok(button, 'dialog must render a submit button');
  return button;
}

function dialogForm(tree) {
  let form;
  walk(tree, (node) => {
    if (node.type === 'form') form = node;
  });
  assert.ok(form);
  return form;
}

for (const language of ['fr', 'en', 'ja']) {
  test(`dialog options are localized weekday names plus a none option (${language})`, () => {
    const { render } = dialogRuntime();
    const tree = render({
      box: {
        global_code: 'BOX-7',
        species: { scientific_name: 'Aurelia aurita' },
        planned_weekday: 3,
      },
      language,
      isSaving: false,
      error: null,
      onClose: () => {},
      onSubmit: async () => {},
    });
    const select = dialogSelect(tree);
    assert.equal(select.props.value, '3');
    const options = [];
    walk(select.props.children, (node) => {
      if (node.type === 'option')
        options.push([String(node.props.value), node.props.children]);
    });
    assert.deepEqual(options, [
      ['', translations[language].plannedWeekdayNone],
      ...[1, 2, 3, 4, 5, 6, 7].map((day) => [
        String(day),
        weekday.formatWeekdayName(day, getLanguageLocale(language)),
      ]),
    ]);
  });

  test(`dialog save button uses the fully localized save key (${language})`, () => {
    const { render } = dialogRuntime();
    const tree = render({
      box: {
        global_code: 'BOX-7',
        species: { scientific_name: 'Aurelia aurita' },
        planned_weekday: 3,
      },
      language,
      isSaving: false,
      error: null,
      onClose: () => {},
      onSubmit: async () => {},
    });
    assert.equal(
      dialogSubmitButton(tree).props.children,
      translations[language].adminSaveZone,
    );
  });
}

test('dialog submits the selected ISO day, null for none, and blocks an unchanged value', async () => {
  const { render } = dialogRuntime();
  const payloads = [];
  const props = {
    box: {
      global_code: 'BOX-7',
      species: { scientific_name: 'Aurelia aurita' },
      planned_weekday: 3,
    },
    language: 'fr',
    isSaving: false,
    error: null,
    onClose: () => {},
    onSubmit: async (value) => payloads.push(value),
  };
  // Unchanged selection cannot be submitted.
  let tree = render(props);
  assert.equal(dialogSubmitButton(tree).props.disabled, true);
  // Pick Friday.
  dialogSelect(tree).props.onChange({ target: { value: '5' } });
  tree = render(props);
  assert.equal(dialogSubmitButton(tree).props.disabled, false);
  await dialogForm(tree).props.onSubmit({ preventDefault() {} });
  assert.deepEqual(payloads, [5]);
  // Clear the day: empty option maps to null, never to 0.
  dialogSelect(tree).props.onChange({ target: { value: '' } });
  tree = render(props);
  await dialogForm(tree).props.onSubmit({ preventDefault() {} });
  assert.deepEqual(payloads, [5, null]);
});

test('dialog starting from no day selects the none option and submits a day', async () => {
  const { render } = dialogRuntime();
  const payloads = [];
  const props = {
    box: {
      global_code: 'BOX-7',
      species: { scientific_name: 'Aurelia aurita' },
      planned_weekday: null,
    },
    language: 'fr',
    isSaving: false,
    error: null,
    onClose: () => {},
    onSubmit: async (value) => payloads.push(value),
  };
  let tree = render(props);
  assert.equal(dialogSelect(tree).props.value, '');
  assert.equal(dialogSubmitButton(tree).props.disabled, true);
  dialogSelect(tree).props.onChange({ target: { value: '1' } });
  tree = render(props);
  await dialogForm(tree).props.onSubmit({ preventDefault() {} });
  assert.deepEqual(payloads, [1]);
});

test('dialog shows the API error inside the dialog', () => {
  const { render } = dialogRuntime();
  const tree = render({
    box: {
      global_code: 'BOX-7',
      species: { scientific_name: 'Aurelia aurita' },
      planned_weekday: null,
    },
    language: 'fr',
    isSaving: false,
    error: translations.fr.plannedWeekdayForbidden,
    onClose: () => {},
    onSubmit: async () => {},
  });
  let alert;
  walk(tree, (node) => {
    if (node.props?.role === 'alert') alert = node;
  });
  assert.ok(alert);
  assert.equal(alert.props.children, translations.fr.plannedWeekdayForbidden);
});
