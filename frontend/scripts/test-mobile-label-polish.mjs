import { globalSelectorText } from './css-module-text.mjs';
import assert from 'node:assert/strict';
import { readBoxHeaderCss } from './box-header-css.mjs';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as jsxRuntime from 'react/jsx-runtime';
import { CirclePause, CirclePlay, GitFork, Route } from 'lucide-react';
import ts from 'typescript';
import { boxAst, functionNode } from './app-operation-test-harness.mjs';

const read = (path) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const compilerOptions = {
  module: ts.ModuleKind.CommonJS,
  target: ts.ScriptTarget.ES2022,
  jsx: ts.JsxEmit.ReactJSX,
};

function evaluate(source, imports = {}, globals = {}) {
  const exports = {};
  vm.runInNewContext(
    ts.transpileModule(source, { compilerOptions }).outputText,
    {
      exports,
      require(name) {
        if (/\.module\.css$/.test(name))
          return {
            default: new Proxy({}, { get: (_, key) => String(key) }),
          };
        if (/^\.{1,2}\/.*\.css$/.test(name)) return {};
        assert.ok(
          Object.hasOwn(imports, name),
          `Unexpected test dependency: ${name}`,
        );
        return imports[name];
      },
      ...globals,
    },
  );
  return exports;
}

function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!React.isValidElement(tree)) return [];
  return [tree, ...nodes(tree.props.children)];
}

const hasClass = (node, name) =>
  node.props.className?.split(/\s+/).includes(name) ?? false;
function byClass(tree, name) {
  const found = nodes(tree).filter((node) => hasClass(node, name));
  assert.equal(found.length, 1, `Expected one ${name}`);
  return found[0];
}
function text(tree) {
  if (Array.isArray(tree)) return tree.map(text).join('');
  if (React.isValidElement(tree)) return text(tree.props.children);
  return tree == null || typeof tree === 'boolean' ? '' : String(tree);
}

const i18nModule = loadI18n();
const catalogs = i18nModule.translations;
function translator(language) {
  return Object.assign(
    (key) => {
      assert.equal(
        typeof catalogs[language][key],
        'string',
        `Missing ${language} translation: ${key}`,
      );
      return catalogs[language][key];
    },
    { language },
  );
}
const { getLabelsViewLabels } = evaluate(read('utils/presentationLabels.ts'), {
  '../i18n': i18nModule,
});
const origin = 'https://polypbase.test';
const contextSignal = new AbortController().signal;
const client = {
  ApiError: class ApiError extends Error {},
  ApiResourceCancelledError: class ApiResourceCancelledError extends Error {},
  getOrganizationResourceSignal: () => contextSignal,
  apiGetResource() {
    throw new Error('Render tests must not request API resources');
  },
  apiPost: async () => ({ count: 0, idempotent: false }),
};
const qrLabels = evaluate(
  read('utils/qrLabels.ts'),
  { '../api/client': client },
  {
    URL,
    window: { location: { origin } },
  },
);
const PolypbaseIcon = evaluate(read('components/PolypbaseIcon.tsx'), {
  'react/jsx-runtime': jsxRuntime,
}).default;
const QrLabel = evaluate(read('components/QrLabel.tsx'), {
  react: React,
  'react/jsx-runtime': jsxRuntime,
  '../api/client': client,
}).default;

const labelsSource = read('components/LabelsView.tsx');
const labelsAst = ts.createSourceFile(
  'LabelsView.tsx',
  labelsSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const selectionHelper = labelsAst.statements.find(
  (node) =>
    ts.isFunctionDeclaration(node) &&
    node.name?.text === 'getSpeciesSelectionState',
);
assert.ok(selectionHelper, 'Missing real species selection helper');
const getSpeciesSelectionState = evaluate(
  `${selectionHelper.getText(labelsAst)}\nexports.result = getSpeciesSelectionState;`,
).result;
const EmptyIcon = () => null;
const MockLabelsEmptyState = ({ title, className }) =>
  React.createElement('p', { className }, title);
const labelsImports = (hooks, api) => ({
  react: hooks,
  'react/jsx-runtime': jsxRuntime,
  'lucide-react': {
    ChevronDown: EmptyIcon,
    ChevronRight: EmptyIcon,
    Printer: EmptyIcon,
  },
  '../utils/qrLabels': api,
  './LabelsView.module.css': { default: { root: 'labels-root' } },
  '../api/client': client,
  './LabelPrintConfirmationDialog': { default: () => null },
  './states/EmptyState': { EmptyState: MockLabelsEmptyState },

  './BoxTrackingPreview': {
    default: ({ code }) =>
      React.createElement('a', { href: `/boxes/${code}` }, code),
  },
  './ExpandCollapseAll': {
    default: ({ label, expandLabel, collapseLabel }) =>
      React.createElement(
        'fieldset',
        { 'aria-label': label },
        React.createElement(
          'button',
          { type: 'button', 'aria-label': expandLabel },
          expandLabel,
        ),
        React.createElement(
          'button',
          { type: 'button', 'aria-label': collapseLabel },
          collapseLabel,
        ),
      ),
  },
  './FilterBar': {
    default: ({ ariaLabel, title, className, fieldsClassName, children }) =>
      React.createElement(
        'section',
        { className, 'aria-label': ariaLabel },
        React.createElement(
          'header',
          null,
          React.createElement('strong', null, title),
        ),
        React.createElement('div', { className: fieldsClassName }, children),
      ),
  },
  './SegmentedControl': {
    default: ({ label, options, value, onChange }) =>
      React.createElement(
        'fieldset',
        { 'aria-label': label },
        options.map((option) =>
          React.createElement(
            'button',
            {
              key: option.value,
              type: 'button',
              'aria-pressed': option.value === value,
              onClick: () => onChange(option.value),
            },
            option.label,
          ),
        ),
      ),
  },
  './PageLoader': { default: () => null },
});
const LabelsView = evaluate(
  labelsSource,
  labelsImports(React, qrLabels),
).default;
const boxes = Array.from({ length: 5 }, (_, index) => ({
  id: index + 1,
  global_code: `ATL-AAU-1.00${index + 1}`,
  local_code: `AAU-1.00${index + 1}`,
  status: 'active',
  organization: { id: 1 },
  strain: { code: 'AAU-1', name: `Demo strain ${index + 1}` },
  species:
    index < 3
      ? { id: 1, scientific_name: 'Aurelia aurita' }
      : { id: 2, scientific_name: 'Chrysaora pacifica' },
  thermal_zone: { id: 2, name: 'Zone 15' },
  latest_measurement: {
    measured_on: new Date().toISOString().slice(0, 10),
    polyp_count: 0,
  },
}));
function labelsProps(language, selectedCount) {
  const selectedBoxes = boxes.slice(0, selectedCount);
  // A second species makes the global count differ from the first species count.
  if (selectedCount > 0) selectedBoxes.push(boxes[3]);
  return {
    boxes,
    language,
    labels: getLabelsViewLabels(translator(language)),
    t: translator(language),
    profile: { is_superuser: true, memberships: [] },
    isLoading: false,
    qrLabelSelection: selectedBoxes.map((box) =>
      qrLabels.buildQrLabelItem(box),
    ),
    onAddQrLabel() {},
    onRemoveQrLabel() {},
    onClearQrLabelSelection() {},
    onOpenBox() {},
    onRefreshLabels() {},
  };
}

// Keep real React elements and component code, but expose handlers with the same
// isolated hook-slot pattern as the existing QR preparation tests.
function labelsHarness(api = qrLabels) {
  const slots = [];
  let cursor = 0;
  const hooks = {
    ...React,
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
    useMemo(factory) {
      return factory();
    },
    useEffect() {},
  };
  const View = evaluate(labelsSource, labelsImports(hooks, api)).default;
  return {
    render(props) {
      cursor = 0;
      return View(props);
    },
  };
}

for (const language of ['fr', 'en']) {
  for (const count of [0, 1, 2, 3]) {
    test(`real LabelsView ${language} metadata shares the helper count with ${count} selected boxes`, () => {
      const props = labelsProps(language, count);
      const tree = labelsHarness().render(props);
      const html = renderToStaticMarkup(React.createElement(LabelsView, props));
      const selectedIds = new Set(
        props.qrLabelSelection.map((label) => label.id),
      );
      const groups = nodes(tree).filter((node) =>
        hasClass(node, 'label-species-group'),
      );
      assert.equal(groups.length, 2);
      for (const [index, group] of groups.entries()) {
        const groupBoxes = boxes.filter((box) => box.species.id === index + 1);
        const state = getSpeciesSelectionState(groupBoxes, selectedIds);
        if (index === 0) assert.equal(state.selectedCount, count);
        const meta = byClass(group, 'label-species-meta');
        assert.equal(hasClass(meta, 'has-selection'), state.selectedCount > 0);
        assert.equal(
          text(byClass(meta, 'label-species-total')),
          props.labels.qrLabelSpeciesCount(groupBoxes.length),
        );
        assert.ok(
          html.includes(renderToStaticMarkup(meta)),
          'Real SSR must retain the same metadata contract',
        );
        const full = nodes(meta).filter((node) =>
          hasClass(node, 'label-species-selected-full'),
        );
        const compact = nodes(meta).filter((node) =>
          hasClass(node, 'label-species-selected-compact'),
        );
        assert.equal(full.length, state.selectedCount > 0 ? 1 : 0);
        assert.equal(compact.length, full.length);
        if (state.selectedCount > 0) {
          const fullText = props.labels.qrLabelSpeciesSelected(
            state.selectedCount,
          );
          const compactText = props.labels.qrLabelSpeciesSelectedCompact(
            state.selectedCount,
          );
          assert.equal(text(full[0]), fullText);
          assert.equal(text(compact[0]), compactText);
          assert.equal(compact[0].props['aria-label'], fullText);
          assert.equal(
            [true, 'true'].includes(compact[0].props['aria-hidden']),
            false,
          );
          assert.ok(
            compactText.length < fullText.length,
            'Phone copy must actually be compact',
          );
          assert.ok(compactText.includes(String(state.selectedCount)));
        }
        const toggle = nodes(group).find(
          (node) =>
            node.type === 'input' && node.props['aria-checked'] !== undefined,
        );
        assert.ok(toggle);
        assert.equal(toggle.props.checked, state.allSelected);
        assert.equal(
          toggle.props['aria-checked'],
          state.selectedCount && !state.allSelected
            ? 'mixed'
            : state.allSelected,
        );
      }
      assert.ok(
        nodes(tree).some((node) => hasClass(node, 'label-selection-bar')),
        'the dock stays visible even at zero',
      );
      assert.ok(
        nodes(tree).some((node) => hasClass(node, 'label-list-header')),
        'the expand/collapse and bulk actions sit in the list header row',
      );
      assert.ok(
        nodes(tree).some((node) => hasClass(node, 'label-box-strain')),
        'each box row shows its strain name',
      );
    });
  }

  test(`LabelsView ${language} clear, species selection, and print handlers survive compact presentation`, async () => {
    let completePrint;
    const prints = [],
      cleared = [],
      added = [],
      removed = [];
    const harness = labelsHarness({
      ...qrLabels,
      printQrLabels(items, settings) {
        prints.push({ items, settings });
        return new Promise((resolve) => {
          completePrint = resolve;
        });
      },
    });
    const props = {
      ...labelsProps(language, 2),
      onClearQrLabelSelection: () => cleared.push(true),
      onAddQrLabel: (item) => added.push(item.id),
      onRemoveQrLabel: (id) => removed.push(id),
    };
    let tree = harness.render(props);
    const clear = byClass(tree, 'label-selection-clear');
    const print = byClass(tree, 'label-selection-print');
    assert.equal(clear.type, 'button');
    assert.equal(clear.props.type, 'button');
    assert.equal(clear.props['aria-label'], props.labels.qrLabelClearSelection);
    clear.props.onClick();
    assert.equal(cleared.length, 1);
    assert.equal(print.props.type, 'button');
    assert.equal(print.props.disabled, false);
    assert.equal(
      text(print),
      props.labels.qrLabelPrintCount(props.qrLabelSelection.length),
    );
    print.props.onClick();
    print.props.onClick();
    assert.equal(
      prints.length,
      1,
      'The preparation ref must guard repeat clicks',
    );
    assert.deepEqual(
      Array.from(prints[0].items, (item) => item.id),
      props.qrLabelSelection.map((item) => item.id),
    );
    assert.equal(prints[0].settings, qrLabels.DEFAULT_QR_LABEL_PRINT_SETTINGS);
    tree = harness.render(props);
    assert.equal(byClass(tree, 'label-selection-print').props.disabled, true);
    assert.ok(
      nodes(tree).some(
        (node) =>
          node.props.role === 'status' &&
          text(node) === props.labels.qrLabelPreparing,
      ),
    );
    completePrint({ status: 'prepared' });
    await new Promise(setImmediate);
    tree = harness.render(props);
    assert.equal(byClass(tree, 'label-selection-print').props.disabled, false);

    const firstGroup = nodes(tree).find((node) =>
      hasClass(node, 'label-species-group'),
    );
    byClass(firstGroup, 'label-species-toggle').props.children.props.onChange();
    assert.deepEqual(
      added,
      [3],
      'Bulk selection adds only unselected matching boxes',
    );
    const rowToggles = nodes(firstGroup).filter((node) =>
      hasClass(node, 'label-box-toggle'),
    );
    rowToggles[0].props.children.props.onChange();
    assert.deepEqual(removed, [1]);
    const allProps = {
      ...props,
      qrLabelSelection: labelsProps(language, 3).qrLabelSelection,
    };
    const selectedGroup = nodes(harness.render(allProps)).find((node) =>
      hasClass(node, 'label-species-group'),
    );
    const speciesToggle = byClass(selectedGroup, 'label-species-toggle').props
      .children;
    assert.equal(speciesToggle.props.checked, true);
    speciesToggle.props.onChange();
    assert.deepEqual(removed, [1, 1, 2, 3]);
    tree = harness.render({ ...props, qrLabelSelection: [] });
    const emptyDockPrint = byClass(tree, 'label-selection-print');
    assert.equal(
      emptyDockPrint.props.disabled,
      true,
      'Print is disabled at zero while the dock stays visible',
    );
    const emptyClear = byClass(tree, 'label-selection-clear');
    assert.equal(
      emptyClear.props.disabled,
      true,
      'Clear is disabled at zero instead of hidden',
    );
  });
}

const UserBadge = evaluate(read('components/UserBadge.tsx'), {
  'react/jsx-runtime': jsxRuntime,
  './PolypbaseIcon': { default: PolypbaseIcon },
}).default;
const { PhoneBottomNavigation } = evaluate(
  read('components/MainNavigation.tsx'),
  {
    'react/jsx-runtime': jsxRuntime,
    '../utils/mainNavigation': evaluate(read('utils/mainNavigation.ts')),
    '../utils/phoneNavigation': evaluate(read('utils/phoneNavigation.ts')),
    '../utils/userIdentity': evaluate(read('utils/userIdentity.ts')),
    './PolypbaseIcon': { default: PolypbaseIcon },
    './UserBadge': { default: UserBadge },
  },
);
const phoneIdentity = {
  first_name: 'Camille',
  last_name: 'Durand',
  email: 'camille@example.test',
};
const destinations = [
  ['overview', 'overview'],
  ['zones', 'phoneLocations'],
  ['labels', 'labels'],
  ['profile', 'profile'],
];
for (const language of ['fr', 'en']) {
  test(`real App phone navigation ${language} retains four destinations and an independent QR action`, () => {
    const t = translator(language);
    for (const activeTab of destinations.map(([tab]) => tab).concat('box')) {
      const selected = [];
      let scans = 0;
      const tree = PhoneBottomNavigation({
        activeTab,
        identity: phoneIdentity,
        t,
        onSelectTab: (tab) => selected.push(tab),
        onOpenQr: () => scans++,
      });
      assert.equal(tree.type, 'nav');
      assert.equal(tree.props['aria-label'], t('mainNavigation'));
      const buttons = nodes(tree).filter((node) => node.type === 'button');
      assert.equal(buttons.length, 5);
      assert.deepEqual(
        buttons.map((node) => node.key),
        ['overview', 'zones', 'qr', 'labels', 'profile'],
      );
      for (const [tab, labelKey] of destinations) {
        const button = buttons.find((node) => node.key === tab);
        assert.equal(button.props.type, 'button');
        assert.equal(button.props['aria-label'], t(labelKey));
        assert.equal(
          button.props['aria-current'],
          tab === activeTab ? 'page' : undefined,
        );
        assert.equal(hasClass(button, 'selected'), tab === activeTab);
        assert.ok(
          [true, 'true'].includes(
            byClass(button, 'phoneIcon').props['aria-hidden'],
          ),
        );
        button.props.onClick();
      }
      assert.deepEqual(
        selected,
        destinations.map(([tab]) => tab),
      );
      const scan = byClass(tree, 'phoneQr');
      assert.equal(scan.props.type, 'button');
      assert.equal(scan.props['aria-label'], t('searchOrScan'));
      assert.equal(scan.props['aria-current'], undefined);
      scan.props.onClick();
      assert.equal(scans, 1);
      assert.equal(selected.length, 4, 'Scan must not select a destination');
      const html = renderToStaticMarkup(tree);
      assert.equal((html.match(/<button\b/g) ?? []).length, 5);
      assert.equal(
        (html.match(/aria-current="page"/g) ?? []).length,
        activeTab === 'box' ? 0 : 1,
      );
      // Profile shows the user's initials badge instead of the generic icon.
      const profile = buttons.find((node) => node.key === 'profile');
      assert.match(renderToStaticMarkup(profile), />CD<\/span>/);
    }
  });
}

// Render the real BoxHeader with the props BoxPage actually passes, so each
// layout exercises the current permission/resource gates and modal callbacks,
// not a lookalike.
const RowActionMenu = ({ ariaLabel }) =>
  React.createElement('button', {
    type: 'button',
    className: 'row-action-menu-trigger',
    'aria-label': ariaLabel,
  });
const sheetHeader = evaluate(read('components/SheetHeader.tsx'), {
  'react/jsx-runtime': jsxRuntime,
});
function expandSheetHeader(node) {
  if (Array.isArray(node)) return node.map(expandSheetHeader);
  if (!React.isValidElement(node)) return node;
  if (Object.values(sheetHeader).includes(node.type))
    return expandSheetHeader(node.type(node.props));
  return Object.hasOwn(node.props, 'children')
    ? React.cloneElement(
        node,
        undefined,
        expandSheetHeader(node.props.children),
      )
    : node;
}
const expandableText = evaluate(read('components/ExpandableText.tsx'), {
  react: React,
  'react/jsx-runtime': jsxRuntime,
});
const BoxHeader = evaluate(read('components/BoxHeader.tsx'), {
  react: { useId: () => 'weekday-select' },
  'react/jsx-runtime': jsxRuntime,
  'lucide-react': { CirclePause, CirclePlay, GitFork, Route },
  '../utils/environmentFormat': {
    formatSalinity: (value) => String(value ?? '-'),
    formatTemperature: (value) => String(value ?? '-'),
  },
  '../utils/memberSpecies': {
    memberSpeciesPath: (speciesId) => `/species/${speciesId}`,
  },
  './ExpandableText': expandableText,
  './PolypbaseIcon': { default: PolypbaseIcon },
  './PlannedWeekdaySelect': { default: EmptyIcon },
  './QrLabel': { default: QrLabel },
  './RowActionMenu': { RowActionMenu },
  './SheetHeader': sheetHeader,
}).default;
const headerProps = {};
function findHeaderProps(node) {
  if (
    ts.isJsxSelfClosingElement(node) &&
    node.tagName.getText(boxAst) === 'BoxHeader'
  ) {
    for (const attribute of node.attributes.properties)
      if (ts.isJsxAttribute(attribute))
        headerProps[attribute.name.getText(boxAst)] =
          attribute.initializer.expression.getText(boxAst);
  }
  ts.forEachChild(node, findHeaderProps);
}
findHeaderProps(functionNode('BoxPage'));
for (const name of ['qr', 'actions', 'onAction'])
  assert.ok(headerProps[name], `BoxPage must pass ${name} to BoxHeader`);
const boxBody = functionNode('BoxPage').getText(boxAst);
const boxActionSource = boxBody.slice(
  boxBody.indexOf('type BoxAction'),
  boxBody.indexOf('async function saveMeasurement'),
);
function boxQrTree({ layout, box, t, ...globals }) {
  const props = evaluate(
    `${boxActionSource}\nexports.result = { qr: ${headerProps.qr}, actions: ${headerProps.actions}, onAction: ${headerProps.onAction} };`,
    {},
    {
      canShowStatusButton: false,
      canEditDetails: false,
      isBoxActive: true,
      isChangingBoxStatus: false,
      box,
      t,
      ...globals,
    },
  ).result;
  const field = { label: 'label', value: 'value' };
  return expandSheetHeader(
    BoxHeader({
      layout,
      code: box.global_code,
      speciesName: 'Aurelia aurita',
      statusTone: 'alive',
      isBoxActive: true,
      isChangingBoxStatus: false,
      date: field,
      location: field,
      plannedWeekday: field,
      salinityPsu: null,
      temperatureC: null,
      t,
      ...props,
    }),
  );
}
for (const language of ['fr', 'en']) {
  for (const layout of ['desktop', 'tablet', 'phone']) {
    const isPhoneLayout = layout === 'phone';
    test(`real box header ${language} ${layout} preserves gates, dispatcher, and label identity`, () => {
      const t = translator(language);
      const box = boxes[0];
      for (const qr of [
        null,
        { scanUrl: qrLabels.getBoxScanUrl(box), imageUrl: '/boites/1/qr.svg' },
      ]) {
        for (const canWriteLabData of [false, true]) {
          const opened = [],
            built = [];
          const tree = boxQrTree({
            layout,
            box,
            qr,
            canWriteLabData,
            t,
            setIsQrLabelOpen: (value) => opened.push(['qr', value]),
            setIsMoveOpen: (value) => opened.push(['move', value]),
            setSubcultureError: (value) =>
              opened.push(['subculture-error', value]),
            setIsSubcultureOpen: (value) => opened.push(['subculture', value]),
            buildQrLabelItem(item, imageUrl) {
              built.push([item, imageUrl]);
              return qrLabels.buildQrLabelItem(item, imageUrl);
            },
          });
          const qrButtons = nodes(tree).filter((node) =>
            hasClass(node, 'box-hero-qr'),
          );
          const menus = nodes(tree).filter(
            (node) => node.type === RowActionMenu,
          );
          assert.equal(
            qrButtons.length,
            !isPhoneLayout && qr && canWriteLabData ? 1 : 0,
          );
          assert.equal(menus.length, isPhoneLayout && canWriteLabData ? 1 : 0);
          const html = renderToStaticMarkup(tree);
          assert.equal(
            /<img\b/.test(html),
            !isPhoneLayout && Boolean(qr) && canWriteLabData,
          );
          // BoxPage builds the QR item once whenever the QR is available; the
          // phone opens it through the menu without an inline image.
          assert.equal(built.length, qr && canWriteLabData ? 1 : 0);
          if (isPhoneLayout) {
            assert.equal(
              nodes(tree).some((node) => node.type === QrLabel),
              false,
              'Phone opens the QR modal through the menu, without an inline image',
            );
            assert.equal(
              nodes(tree).some((node) => hasClass(node, 'compactAction')),
              false,
            );
            if (canWriteLabData) {
              const menu = menus[0];
              assert.equal(
                menu.props.ariaLabel,
                `${t('boxInventoryActions')} ${box.global_code}`,
              );
              assert.deepEqual(
                Array.from(menu.props.actions, (item) => item.action),
                qr ? ['qr', 'move', 'subculture'] : ['move', 'subculture'],
              );
              menu.props.onAction('qr');
              assert.deepEqual(opened, qr ? [['qr', true]] : []);
              menu.props.onAction('move');
              menu.props.onAction('subculture');
              assert.deepEqual(opened.slice(qr ? 1 : 0), [
                ['move', true],
                ['subculture-error', null],
                ['subculture', true],
              ]);
            }
          } else if (qr && canWriteLabData) {
            const button = qrButtons[0];
            assert.equal(button.type, 'button');
            assert.equal(button.props.type, 'button');
            assert.equal(
              button.props['aria-label'],
              `${t('qrLabelTitle')} ${box.global_code}`,
            );
            assert.equal(button.props.title, qr.scanUrl);
            button.props.onClick();
            assert.deepEqual(opened, [['qr', true]]);
            const label = nodes(button).find((node) => node.type === QrLabel);
            assert.ok(
              label,
              'Desktop and tablet must both retain the actual shared QrLabel',
            );
            assert.equal(label.props.variant, 'trigger');
            assert.equal(label.props.showMetadata, false);
            assert.equal(label.props.altLabel, t('qrCode'));
            assert.equal(built[0][0], box);
            assert.equal(built[0][1], qr.imageUrl);
            assert.deepEqual(
              label.props.item,
              qrLabels.buildQrLabelItem(box, qr.imageUrl),
            );
            assert.ok(html.includes(box.global_code));
          } else {
            assert.equal(opened.length, 0);
          }
          if (!isPhoneLayout && canWriteLabData) {
            const buttons = nodes(tree).filter((node) =>
              hasClass(node, 'secondary-button'),
            );
            assert.deepEqual(
              buttons.map((button) => text(button)),
              [t('moveAction'), t('subcultureAction')],
            );
            // Text buttons only: no glyph inside the tablet actions.
            for (const button of buttons)
              assert.equal(
                nodes(button).some(
                  (node) => node.type === Route || node.type === GitFork,
                ),
                false,
              );
            assert.doesNotMatch(html, /lucide-route|lucide-git-fork/);
            assert.doesNotMatch(
              html,
              /box-move-glyph|lucide-arrow-right|lucide-share2/,
            );
            buttons.forEach((button) => {
              button.props.onClick();
            });
            assert.deepEqual(opened.slice(qr ? 1 : 0), [
              ['move', true],
              ['subculture-error', null],
              ['subculture', true],
            ]);
            if (qr)
              assert.ok(
                nodes(tree).indexOf(qrButtons[0]) <
                  nodes(tree).indexOf(buttons[0]),
                'Actual QR stays left of tablet actions',
              );
          }
          assert.equal(
            nodes(tree).some((node) => node.type === PolypbaseIcon),
            false,
            'No obsolete icon-only QR trigger',
          );
        }
      }
    });
  }
}

// Source-level CSS contracts: preserve nested media/container scopes rather than
// flattening rules with a regex that could accidentally accept desktop hiding.
function cssRules(source, conditions = []) {
  source = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const result = [];
  let offset = 0;
  while (offset < source.length) {
    const start = source.indexOf('{', offset);
    if (start < 0) break;
    const header = source.slice(offset, start).trim();
    let end = start + 1,
      depth = 1,
      quote = '';
    for (; end < source.length && depth; end++) {
      const char = source[end];
      if (quote) {
        if (char === quote && source[end - 1] !== '\\') quote = '';
      } else if (char === '"' || char === "'") quote = char;
      else if (char === '{') depth++;
      else if (char === '}') depth--;
    }
    assert.equal(depth, 0, `Unbalanced CSS block: ${header}`);
    const body = source.slice(start + 1, end - 1);
    if (header.startsWith('@'))
      result.push(...cssRules(body, [...conditions, header]));
    else
      result.push({
        selectors: header.split(',').map((selector) => selector.trim()),
        conditions,
        declarations: Object.fromEntries(
          body
            .split(';')
            .map((declaration) => {
              const colon = declaration.indexOf(':');
              return colon < 0
                ? null
                : [
                    declaration.slice(0, colon).trim(),
                    declaration.slice(colon + 1).trim(),
                  ];
            })
            .filter(Boolean),
        ),
      });
    offset = end;
  }
  return result;
}
const stylePaths = [
  ...read('styles/index.css').matchAll(/@import\s+['"]\.\/(.+?\.css)['"]/g),
].map((match) => match[1]);
const styles = Object.fromEntries(
  stylePaths.map((path) => [path, cssRules(read(`styles/${path}`))]),
);
const labelsCss = cssRules(
  globalSelectorText(read('components/LabelsView.module.css')),
);
const allRules = [...Object.values(styles).flat(), ...labelsCss];
const phone = {
  width: 390,
  orientation: 'portrait',
  pointer: 'coarse',
  hover: 'none',
};
const portrait = { ...phone, width: 820 };
const tablet = {
  width: 960,
  orientation: 'landscape',
  pointer: 'coarse',
  hover: 'none',
};
const desktop = {
  width: 1440,
  orientation: 'landscape',
  pointer: 'fine',
  hover: 'hover',
};
function matchesMedia(query, viewport) {
  return query.split(',').some((branch) => {
    let clause = branch.trim();
    const negate = clause.startsWith('not ');
    if (negate) clause = clause.slice(4);
    const match = clause.split(/\s+and\s+/).every((condition) => {
      if (condition === 'screen' || condition === 'all') return true;
      if (condition === 'print') return false;
      const feature = condition.match(
        /^\((min-width|max-width|orientation|pointer|hover):\s*([^()]+)\)$/,
      );
      assert.ok(feature, `Unsupported scoped media contract: ${condition}`);
      const [, name, value] = feature;
      if (name === 'min-width') return viewport.width >= parseFloat(value);
      if (name === 'max-width') return viewport.width <= parseFloat(value);
      return viewport[name] === value;
    });
    return negate ? !match : match;
  });
}
function mediaApplies(rule, viewport) {
  return rule.conditions
    .filter((condition) => condition.startsWith('@media '))
    .every((condition) => matchesMedia(condition.slice(7), viewport));
}
function declarations(rules, selector, viewport, predicate = () => true) {
  return Object.assign(
    {},
    ...rules
      .filter(
        (rule) =>
          rule.selectors.includes(selector) &&
          mediaApplies(rule, viewport) &&
          predicate(rule),
      )
      .map((rule) => rule.declarations),
  );
}
function pixels(value, viewport, seen = new Set()) {
  const variable = value?.match(/^var\((--[\w-]+)\)$/)?.[1];
  if (variable) {
    assert.equal(seen.has(variable), false, 'CSS token cycle');
    return pixels(
      declarations(allRules, ':root', viewport)[variable],
      viewport,
      new Set([...seen, variable]),
    );
  }
  assert.match(
    value ?? '',
    /^\d+(?:\.\d+)?px$/,
    `Expected a pixel size or token, got ${value}`,
  );
  return parseFloat(value);
}

test('species metadata hides totals only with selection, and swaps full/compact copy only on phones', () => {
  const totalHideRules = allRules.filter(
    (rule) =>
      rule.declarations.display === 'none' &&
      rule.selectors.some((selector) =>
        selector.includes('.label-species-total'),
      ),
  );
  assert.ok(totalHideRules.length > 0);
  for (const rule of totalHideRules) {
    for (const selector of rule.selectors.filter((value) =>
      value.includes('.label-species-total'),
    )) {
      assert.match(
        selector,
        /\.label-species-meta\.has-selection\s+\.label-species-total$/,
      );
    }
    for (const viewport of [tablet, desktop])
      assert.equal(mediaApplies(rule, viewport), false);
  }
  for (const rule of allRules.filter(
    (entry) =>
      entry.declarations.display === 'none' &&
      entry.selectors.some((selector) =>
        selector.includes('.label-species-selected-full'),
      ),
  )) {
    for (const viewport of [tablet, desktop])
      assert.equal(
        mediaApplies(rule, viewport),
        false,
        'Full selection text must stay visible off-phone',
      );
  }
  for (const rule of allRules.filter(
    (entry) =>
      entry.declarations.display &&
      entry.declarations.display !== 'none' &&
      entry.selectors.some((selector) =>
        selector.includes('.label-species-selected-compact'),
      ),
  )) {
    for (const viewport of [tablet, desktop])
      assert.equal(
        mediaApplies(rule, viewport),
        false,
        'Compact text must stay phone-only',
      );
  }
  for (const viewport of [
    portrait,
    { ...phone, width: 759, orientation: 'landscape' },
    { ...portrait, width: 900 },
  ]) {
    assert.equal(
      declarations(
        labelsCss,
        '.labels-page .label-species-meta.has-selection .label-species-total',
        viewport,
      ).display,
      'none',
    );
    assert.equal(
      declarations(
        labelsCss,
        '.labels-page .label-species-selected-full',
        viewport,
      ).display,
      'none',
    );
    const compact = declarations(
      labelsCss,
      '.labels-page .label-species-selected-compact',
      viewport,
    );
    assert.ok(compact.display && compact.display !== 'none');
    assert.equal(compact['white-space'], 'nowrap');
  }
  for (const viewport of [
    tablet,
    { ...tablet, width: 760 },
    { ...portrait, width: 901 },
  ]) {
    assert.notEqual(
      declarations(
        labelsCss,
        '.labels-page .label-species-meta.has-selection .label-species-total',
        viewport,
      ).display,
      'none',
    );
    assert.notEqual(
      declarations(
        labelsCss,
        '.labels-page .label-species-selected-full',
        viewport,
      ).display,
      'none',
    );
    assert.equal(
      declarations(
        labelsCss,
        '.labels-page .label-species-selected-compact',
        viewport,
      ).display,
      'none',
    );
  }
});

test('phone navigation preserves 48px destinations and a reserved 76px scan target', () => {
  const css = cssRules(read('components/MainNavigation.module.css'));
  const item = declarations(css, '.phoneEntry', phone);
  const scan = declarations(css, '.phoneQr', phone);
  assert.equal(pixels(item['min-height'], phone), 48);
  assert.equal(pixels(scan.width, phone), 76);
  assert.equal(pixels(scan.height, phone), 76);
  assert.match(
    declarations(css, '.phoneBar', phone)['grid-template-columns'],
    /var\(--phone-qr-size\)/,
  );
});

test('phone print preserves its touch target and decorative ink cannot intercept clicks', () => {
  const target = declarations(
    labelsCss,
    '.labels-page .label-selection-actions button',
    phone,
  );

  const ink = declarations(
    labelsCss,
    '.labels-page .label-selection-print::before',
    phone,
  );
  assert.equal(target['min-height'], 'var(--touch-target)');
  assert.ok(pixels(target['min-height'], phone) >= 48);
  assert.equal(ink['pointer-events'], 'none');
});

function areaRows(value) {
  const rows = [...(value ?? '').matchAll(/["']([^"']+)["']/g)].map((match) =>
    match[1].trim().split(/\s+/),
  );
  assert.ok(rows.length, 'Missing named header areas');
  return rows;
}
test('Box keeps tablet and phone touch targets, visible tools, and container fallbacks', () => {
  const headerRules = cssRules(readBoxHeaderCss());
  for (const rule of [...allRules, ...headerRules]) {
    if (
      rule.selectors.some((selector) =>
        /\.box-(?:hero-qr|header-tools)\b|\.(?:qr|tools)\b/.test(selector),
      )
    ) {
      assert.notEqual(
        rule.declarations.display,
        'none',
        `Hidden box QR/tools: ${rule.selectors.join(', ')}`,
      );
    }
  }
  const qrLabel = declarations(headerRules, '.qr :global(.qr-label)', tablet);
  assert.equal(pixels(qrLabel.width, tablet), 48);
  assert.equal(pixels(qrLabel['min-height'], tablet), 48);
  const menu = declarations(
    headerRules,
    '.header[data-layout="phone"] .tools :global(.row-action-menu-trigger)',
    phone,
  );
  for (const property of ['width', 'height'])
    assert.equal(pixels(menu[property], phone), 44);

  const wide = declarations(headerRules, '.grid:has(> .tools)', tablet);
  assert.deepEqual(areaRows(wide['grid-template-areas']), [
    ['tools', 'identity', 'actions'],
    ['fields', 'fields', 'fields'],
  ]);
  const narrow = declarations(
    headerRules,
    '.header:not([data-layout="phone"]) .grid:has(> .tools)',
    tablet,
  );
  assert.deepEqual(areaRows(narrow['grid-template-areas']), [
    ['tools', 'identity'],
    ['actions', 'actions'],
    ['fields', 'fields'],
  ]);
});
