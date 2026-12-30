import { componentStyleText } from './css-module-text.mjs';
import { resolveControlSizes } from './resolve-style-values.mjs';
import { resolveTypography } from './resolve-style-values.mjs';
import assert from 'node:assert/strict';

import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

const read = (path) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
function load(path, imports = {}, globals = {}) {
  const exports = {};
  vm.runInNewContext(
    ts.transpileModule(read(path), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText,
    {
      exports,
      ...globals,
      require(name) {
        if (name.endsWith('.module.css'))
          return { default: new Proxy({}, { get: (_, key) => key }) };
        if (name.endsWith('.css')) return {};
        assert.ok(
          Object.hasOwn(imports, name),
          `Unexpected render dependency: ${name}`,
        );
        return imports[name];
      },
    },
  );
  return exports;
}

// Effects are not run. Mutation locks, focus behavior and confirmation nesting
// live in test-mutation-dialogs and test-qr-preparation.
let state;
let stateIndex;
const hooks = {
  useMemo: (factory) => factory(),
  useState(initial) {
    const slots = state;
    const index = stateIndex++;
    if (!(index in slots)) {
      slots[index] = typeof initial === 'function' ? initial() : initial;
    }
    return [
      slots[index],
      (next) => {
        slots[index] = typeof next === 'function' ? next(slots[index]) : next;
      },
    ];
  },
  useRef: (initial) => ({ current: initial }),
  useId: () => ':box-dialog-test:',
  useEffect() {},
  useLayoutEffect() {},
};
const contextSignal = new AbortController().signal;
const client = {
  getOrganizationResourceSignal: () => contextSignal,
  apiGetResource() {
    throw new Error('Static dialog tests must not fetch QR resources');
  },
};
const qrLabels = load(
  'utils/qrLabels.ts',
  { '../api/client': client },
  {
    URL,
    window: { location: { origin: 'https://polypbase.test' } },
  },
);
const QrLabel = load('components/QrLabel.tsx', {
  react: React,
  'react/jsx-runtime': jsxRuntime,
  '../api/client': client,
  './QrLabel.module.css': { default: {} },
}).default;
const PolypbaseIcon = load('components/PolypbaseIcon.tsx', {
  'react/jsx-runtime': jsxRuntime,
}).default;
const BoxDialogIdentity = load('components/BoxDialogIdentity.tsx', {
  'react/jsx-runtime': jsxRuntime,
}).default;
const common = {
  react: hooks,
  './BoxDialogIdentity': { default: BoxDialogIdentity },
  'react/jsx-runtime': jsxRuntime,
  './ModalPortal': { default: ({ children }) => children },
  './PolypbaseIcon': { default: PolypbaseIcon },
  './LabelPrintConfirmationDialog': { default: () => null },
  './QrLabelModal.module.css': { default: { dialog: 'qr-dialog' } },
  './DialogSurface.module.css': {},
  '../hooks/useMutationDialog': {
    default: (isBusy, onClose) => ({
      dialogRef: { current: null },
      initialFocusRef: { current: null },
      isBusy,
      close: onClose,
      submit: (callback) => callback(),
    }),
  },
};
const i18n = loadI18n();
const catalogues = i18n.translations;
const components = {
  qr: load('components/QrLabelModal.tsx', {
    ...common,
    '../utils/qrLabels': qrLabels,
    './QrLabel.module.css': { default: { strain: 'qr-label-strain' } },
    './QrLabel': { default: QrLabel },
  }).default,
  move: load('components/MoveBoxModal.tsx', { ...common, '../i18n': i18n })
    .default,
  subculture: load('components/SubcultureModal.tsx', {
    ...common,
    '../utils/subculture': load('utils/subculture.ts'),
    '../i18n': i18n,
    '../hooks/useSubcultureCodePreview': { default: () => [] },
  }).default,
};
const labelKeys = {
  title: 'qrLabelTitle',
  close: 'close',
  physicalPreview: 'qrLabelPhysicalPreview',
  print: 'print',
  qrCode: 'qrCode',
  addToSelection: 'qrLabelAddToSelection',
  alreadySelected: 'qrLabelAlreadySelected',
  viewSelection: 'qrLabelViewSelection',
  ...Object.fromEntries(
    [
      'qrLabelPreparing',
      'qrLabelPopupBlocked',
      'qrLabelQrUnavailable',
      'qrLabelResourceUnavailable',
      'qrLabelImagePreparationFailed',
      'qrLabelPreparationFailed',
      'qrLabelStrainNameTooLong',
      'qrLabelStrainNameTooLongBatch',
      'commonTryAgain',
    ].map((key) => [key, key]),
  ),
};
const box = {
  id: 17,
  global_code: 'ATL-AAU-1.001',
  local_code: 'LAB-AAU-1.001',
  species: { scientific_name: 'Aurelia aurita' },
  strain: { code: 'ATL-AAU-1' },
  organization: { id: 1, name: 'Test institution' },
  thermal_zone: { id: 2, name: 'Current zone' },
  current_polyp_state: {
    polyp_count: 12,
    revision: 'opaque-current-revision',
    source: { kind: 'subculture', id: 8, timestamp: '2026-09-21T12:00:00Z' },
  },
  latest_measurement: { polyp_count: 999 },
};
const titles = {
  move: { fr: 'Déplacer la boîte', en: 'Move box' },
  subculture: {
    fr: catalogues.fr.subcultureTitle,
    en: catalogues.en.subcultureTitle,
  },
};
const nodes = (tree) =>
  Array.isArray(tree)
    ? tree.flatMap(nodes)
    : React.isValidElement(tree)
      ? tree.type === BoxDialogIdentity
        ? nodes(BoxDialogIdentity(tree.props))
        : [tree, ...nodes(tree.props.children)]
      : [];
const children = (tree) =>
  [tree.props.children].flat(Infinity).filter(React.isValidElement);
const text = (tree) =>
  Array.isArray(tree)
    ? tree.map(text).join('')
    : React.isValidElement(tree)
      ? text(tree.props.children)
      : String(tree ?? '');
const hasClass = (node, name) =>
  node.props.className?.split(/\s+/).includes(name) ?? false;
function one(tree, name) {
  const found = nodes(tree).filter((node) => hasClass(node, name));
  assert.equal(found.length, 1, `Expected one .${name}`);
  return found[0];
}
function render(kind, language, sourceBox = box, overrides = {}, slots = []) {
  const labels = Object.fromEntries(
    Object.entries(labelKeys).map(([prop, key]) => {
      assert.equal(
        typeof catalogues[language][key],
        'string',
        `Missing ${language}.${key}`,
      );
      return [prop, catalogues[language][key]];
    }),
  );
  labels.selectionCount = (count) =>
    count === 1
      ? catalogues[language].qrLabelSelectedSingular
      : catalogues[language].qrLabelSelectedPlural;
  state = slots;
  stateIndex = 0;
  return components[kind]({
    box: sourceBox,
    language,
    labels,
    existingBoxes: [sourceBox],
    zones: [2, 3].map((id) => ({
      id,
      name: `Zone ${id}`,
      organization: sourceBox.organization,
      is_active: true,
    })),
    isSaving: false,
    error: null,
    selectedLabels: [],
    qrImageUrl: '/boites/17/qr.svg',
    onClose() {},
    onSubmit: async () => {},
    onAddToSelection() {},
    onViewSelection() {},
    ...overrides,
  });
}

for (const kind of Object.keys(components)) {
  for (const language of ['fr', 'en']) {
    test(`${kind} ${language}: real render shares the labelled shell, icon close, single body and sibling footer`, () => {
      const tree = render(kind, language);
      const dialog = one(tree, 'box-dialog');
      const backdrop = one(tree, 'box-dialog-backdrop');
      const heading = one(tree, 'box-dialog-heading');
      const close = one(tree, 'box-dialog-close');
      const body = one(tree, 'box-dialog-body');
      const footer = one(tree, 'box-dialog-actions');
      assert.ok(hasClass(dialog, `box-dialog--${kind}`));
      assert.ok(hasClass(backdrop, 'modal-backdrop'));
      assert.equal(backdrop.props.role, 'presentation');
      assert.equal(dialog.props.role, 'dialog');
      assert.equal(dialog.props['aria-modal'], 'true');
      assert.equal(dialog.props.tabIndex, -1);
      assert.equal(heading.type, 'header');
      const title = nodes(heading).find(
        (node) => node.props.id === dialog.props['aria-labelledby'],
      );
      assert.ok(title, 'aria-labelledby must resolve inside the heading');
      assert.equal(title.type, 'h2');
      assert.equal(
        text(title),
        kind === 'qr'
          ? catalogues[language].qrLabelTitle
          : titles[kind][language],
      );
      assert.equal(
        nodes(tree).filter((node) => node.props.id === title.props.id).length,
        1,
      );
      assert.equal(close.type, 'button');
      assert.ok(hasClass(close, 'icon-button'));
      assert.equal(close.props.type, 'button');
      assert.equal(
        close.props['aria-label'],
        kind === 'qr'
          ? catalogues[language].close
          : language === 'fr'
            ? 'Annuler'
            : 'Cancel',
      );
      assert.equal(close.props.title, close.props['aria-label']);
      assert.equal(close.props.disabled, false);
      assert.ok(children(heading).includes(close));
      assert.equal(close.props.children.type, PolypbaseIcon);
      assert.equal(close.props.children.props.name, 'close');
      assert.equal(close.props.children.props['aria-hidden'], 'true');
      assert.equal(
        text(close),
        '',
        'The close control must not contain a literal x',
      );
      assert.equal(footer.type, 'footer');
      assert.equal(nodes(body).includes(footer), false);
      const parent = kind === 'qr' ? dialog : one(tree, 'box-dialog-form');
      assert.deepEqual(
        children(parent),
        kind === 'qr' ? [heading, body, footer] : [body, footer],
      );
      if (kind !== 'qr') {
        assert.equal(parent.type, 'form');
        assert.deepEqual(children(dialog), [heading, parent]);
        assert.ok(
          nodes(body).some((node) =>
            ['input', 'select', 'textarea'].includes(node.type),
          ),
        );
        assert.ok(
          nodes(footer).some(
            (node) => node.type === 'button' && node.props.type === 'submit',
          ),
        );
      }
      assert.equal(
        nodes(footer).filter((node) => node.type === 'button').length,
        kind === 'qr' ? 1 : 2,
      );
      const html = renderToStaticMarkup(tree);
      assert.match(html, /class="icon-button box-dialog-close"/);
      assert.match(renderToStaticMarkup(close), /<svg[^>]*aria-hidden="true"/);
      assert.ok(
        html.includes(kind === 'qr' ? box.global_code : box.local_code),
      );
      if (kind !== 'qr') assert.ok(!html.includes(box.global_code));
      assert.doesNotMatch(html, /undefined/);
      if (kind === 'subculture') {
        const allocation = nodes(body).find(
          (node) => node.props.name === 'children.0.allocated_polyps',
        );
        assert.equal(allocation.props.required, undefined);
        assert.equal(allocation.props.value, '');
        assert.equal(allocation.props['aria-describedby'], undefined);
        assert.equal(
          nodes(body).find((node) => node.props.id === 'subculture-validation'),
          undefined,
        );
        assert.equal(
          nodes(footer).find((node) => node.props.type === 'submit').props
            .disabled,
          false,
        );
      } else assert.doesNotMatch(html, /aria-describedby=/);
    });

    test(`${kind} ${language}: long source identity stays separate from the action and within the wrapping shell`, () => {
      const longBox = {
        ...box,
        global_code: `${'LONG-GLOBAL-IDENTITY-'.repeat(12)}.001`,
        local_code: `${'LONG-LOCAL-IDENTITY-'.repeat(12)}.001`,
        species: {
          scientific_name: `Aurelia ${'longscientificname'.repeat(15)}`,
        },
        thermal_zone: {
          ...box.thermal_zone,
          name: 'Long thermal zone '.repeat(20),
        },
        organization: {
          ...box.organization,
          name: 'Long institution '.repeat(20),
        },
      };
      const tree = render(kind, language, longBox);
      const heading = one(tree, 'box-dialog-heading');
      const body = one(tree, 'box-dialog-body');
      const context = one(
        body,
        kind === 'qr' ? 'utility-dialog-identity' : 'identity',
      );
      const code = kind === 'qr' ? longBox.global_code : longBox.local_code;
      assert.ok(text(context).includes(code));
      assert.ok(text(context).includes(longBox.species.scientific_name));
      assert.equal(text(heading).includes(code), false);
      assert.equal(
        nodes(heading).find((node) => node.type === 'h2').props.children,
        kind === 'qr'
          ? catalogues[language].qrLabelTitle
          : titles[kind][language],
      );
      if (kind === 'move') {
        const fact = one(body, 'fact');
        assert.ok(text(fact).includes(longBox.thermal_zone.name));
        assert.ok(
          !renderToStaticMarkup(body).includes(longBox.organization.name),
        );
      }
      const html = renderToStaticMarkup(tree);
      assert.ok(
        html.includes(code),
        'Source identity must not be truncated in JSX',
      );
      assert.ok(html.includes(longBox.species.scientific_name));
    });
  }
}

for (const language of ['fr', 'en']) {
  test(`qr ${language}: rotated screen preview stays separate from the physical print label`, () => {
    const tree = render('qr', language);
    const body = one(tree, 'box-dialog-body');
    const preview = one(tree, 'qr-label-modal-preview');
    const physical = one(tree, 'utility-qr-physical');
    const frame = children(preview)[0];
    assert.equal(frame.props.className, 'qr-label-print-frame');
    assert.equal(frame.props.role, 'img');
    assert.equal(
      frame.props['aria-label'],
      catalogues[language].qrLabelPhysicalPreview,
    );
    assert.equal(frame.props.style['--label-preview-ratio'], '41 / 28');
    assert.ok(nodes(body).includes(preview));
    assert.ok(nodes(body).includes(physical));
    assert.equal(nodes(preview).includes(physical), false);
    assert.equal(physical.props['aria-hidden'], 'true');
    assert.equal(
      nodes(tree).some((node) => node.props?.variant === 'preview'),
      false,
      'the standalone scan QR is gone; only the label variants remain',
    );
    const label = children(frame)[0];
    const sheet = children(physical)[0];
    assert.equal(label.type, QrLabel);
    assert.equal(label.props.variant, 'label');
    assert.equal(sheet.props.className, 'qr-label-print-sheet');
    assert.deepEqual(label.props.item, sheet.props.item);
    assert.equal(label.props.altLabel, catalogues[language].qrCode);
    assert.equal(
      nodes(one(tree, 'box-dialog-actions'))
        .filter((node) => node.type === 'button')
        .map(text)
        .join('|'),
      catalogues[language].print,
      'the dialog footer offers Print only',
    );
  });

  test(`move ${language}: identity shows the current location without movement history`, () => {
    const tree = render('move', language, {
      ...box,
      locations: [
        {
          id: 1,
          thermal_zone: { name: 'Previous zone' },
          starts_at: '2026-09-20T12:00:00Z',
          ends_at: '2026-09-21T12:00:00Z',
        },
      ],
    });
    const body = one(tree, 'box-dialog-body');
    const fact = one(one(body, 'summary'), 'fact');
    assert.equal(fact.type, 'dl');
    assert.deepEqual(
      children(fact).map((node) => [node.type, text(node)]),
      [
        ['dt', catalogues[language].commonCurrentLocation],
        ['dd', box.thermal_zone.name],
      ],
    );
    assert.ok(!nodes(body).some((node) => node.type === 'details'));
    assert.doesNotMatch(renderToStaticMarkup(body), /Previous zone/);
  });

  test(`subculture ${language}: explicit allocation is first focus, with available stock and add after expanded children`, () => {
    const tree = render('subculture', language);
    const body = one(tree, 'box-dialog-body');
    const fields = nodes(body).filter((node) =>
      ['input', 'select', 'textarea'].includes(node.type),
    );
    assert.deepEqual(
      fields.map((field) => field.props.name),
      [
        'children.0.thermal_zone_id',
        'children.0.allocated_polyps',
        'copy_planned_weekday',
        'notes',
      ],
    );
    const allocationField = fields.find(
      (field) => field.props.name === 'children.0.allocated_polyps',
    );
    assert.equal(allocationField.props.type, 'number');
    assert.ok(allocationField.ref);
    assert.equal(allocationField.props.required, undefined);
    assert.equal(allocationField.props.value, '');
    assert.equal(allocationField.props.min, '0');
    assert.equal(allocationField.props.step, '1');
    assert.equal(
      fields.some(
        (node) =>
          ['date', 'datetime-local'].includes(node.props.type) ||
          node.props.readOnly ||
          /code/.test(node.props.name ?? ''),
      ),
      false,
    );
    const identity = one(body, 'summary');
    const fact = one(identity, 'fact');
    assert.deepEqual(
      children(fact).map((node) => [node.type, text(node)]),
      [
        ['dt', catalogues[language].subcultureAvailable],
        [
          'dd',
          catalogues[language].subcultureAvailablePolyps.replace(
            '{count}',
            '12',
          ),
        ],
      ],
    );
    const stats = one(body, 'quantitative-subculture-summary');
    assert.equal(stats.props.role, 'status');
    assert.equal(stats.props['aria-atomic'], 'true');
    assert.equal(text(stats), '', 'Blank allocations must not become zero');
    assert.equal(children(body)[0].type, BoxDialogIdentity);
    assert.equal(children(body)[1], stats);
    const copyWeekday = one(body, 'copyWeekday');
    assert.equal(copyWeekday.type, 'label');
    assert.ok(children(copyWeekday).includes(fields[2]));
    assert.equal(fields[2].props.type, 'checkbox');
    assert.equal(
      text(copyWeekday),
      catalogues[language].subcultureCopyPlannedWeekday,
    );
    const list = one(tree, 'quantitative-subculture-rows');
    const row = one(tree, 'quantitative-subculture-row');
    assert.equal(row.type, 'section');
    assert.ok(
      nodes(row).find((node) => node.props.id === row.props['aria-labelledby']),
    );
    assert.equal(
      nodes(row).some((node) => node.type === 'details' || node.props.hidden),
      false,
    );
    assert.equal(
      text(nodes(row).find((node) => node.type === 'h4')),
      `${catalogues[language].commonBox} 1 : —`,
    );
    assert.equal(
      nodes(row).some((node) => node.type === 'small'),
      false,
    );
    assert.equal(
      nodes(tree).some((node) => node.type === 'h3'),
      false,
    );

    assert.equal(
      nodes(tree).some((node) =>
        hasClass(node, 'quantitative-subculture-creation-count'),
      ),
      false,
    );
    const note = fields.find((field) => field.props.name === 'notes');
    assert.equal(note.type, 'textarea');
    assert.equal(note.props.required, undefined);
    assert.equal(
      text(one(tree, 'quantitative-subculture-note')),
      catalogues[language].subcultureNote,
    );
    const add = one(tree, 'quantitative-subculture-add');
    const addButton = children(add)[0];
    assert.ok(hasClass(addButton, 'secondary-button'));
    assert.equal(
      text(addButton),
      `+${catalogues[language].subcultureAddChild}`,
    );
    assert.equal(children(addButton)[0].props['aria-hidden'], 'true');
    assert.deepEqual(children(one(tree, 'quantitative-subculture-children')), [
      list,
      add,
    ]);
    assert.equal(
      nodes(one(tree, 'box-dialog-actions')).filter(
        (node) => node.type === 'button' && node.props.type === 'submit',
      )[0].props.disabled,
      false,
    );
  });

  test(`subculture ${language}: allocated and remaining update separately from available stock`, () => {
    const slots = [];
    const renderDraft = () => render('subculture', language, box, {}, slots);
    let tree = renderDraft();
    const available = text(one(tree, 'fact'));
    for (const [value, remaining] of [
      ['0', '12'],
      ['4', '8'],
    ]) {
      const allocation = nodes(tree).find(
        (node) => node.props.name === 'children.0.allocated_polyps',
      );
      allocation.props.onChange({ target: { value } });
      tree = renderDraft();
      const stats = one(tree, 'quantitative-subculture-summary');
      assert.deepEqual(
        nodes(stats)
          .filter((node) => ['dt', 'dd'].includes(node.type))
          .map(text),
        [
          catalogues[language].subcultureAllocated,
          value,
          catalogues[language].subcultureRemaining,
          remaining,
        ],
      );
      assert.equal(text(one(tree, 'fact')), available);
    }
  });
}

test('mutation errors stay in the scroll body, not between the body and its action footer', () => {
  for (const kind of ['move', 'subculture']) {
    const tree = render(kind, 'en', box, {
      error: 'Long validation error '.repeat(30),
    });
    const alerts = nodes(tree).filter((node) => node.props.role === 'alert');
    assert.equal(alerts.length, 1);
    assert.ok(nodes(one(tree, 'box-dialog-body')).includes(alerts[0]));
    assert.equal(
      nodes(one(tree, 'box-dialog-actions')).includes(alerts[0]),
      false,
    );
  }
});

// This parser inspects source contracts, not computed browser styles. It keeps
// media ancestry so a phone-only declaration cannot satisfy a desktop check.
function cssRules(source, media = [], layer) {
  source = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const result = [];
  let cursor = 0;
  while (cursor < source.length) {
    const opening = source.indexOf('{', cursor);
    if (opening < 0) break;
    const selector = source.slice(cursor, opening).trim().replace(/\s+/g, ' ');
    let depth = 1,
      end = opening + 1;
    for (; depth && end < source.length; end++) {
      if (source[end] === '{') depth++;
      if (source[end] === '}') depth--;
    }
    assert.equal(depth, 0, `Unbalanced CSS block: ${selector}`);
    const body = source.slice(opening + 1, end - 1);
    if (selector.startsWith('@media '))
      result.push(...cssRules(body, [...media, selector.slice(7)], layer));
    else if (selector.startsWith('@layer '))
      result.push(...cssRules(body, media, selector.slice(7)));
    else if (selector.startsWith('@') || selector === ':global')
      result.push(...cssRules(body, media, layer));
    else
      result.push({
        selector,
        media,
        layer,
        declarations: Object.fromEntries(
          body
            .split(';')
            .filter((part) => part.includes(':'))
            .map((part) => {
              const colon = part.indexOf(':');
              return [
                part.slice(0, colon).trim(),
                part
                  .slice(colon + 1)
                  .trim()
                  .replace(/\s+/g, ' ')
                  .replace(/\(\s+/g, '(')
                  .replace(/\s+\)/g, ')'),
              ];
            }),
        ),
      });
    cursor = end;
  }
  return result;
}
function matchesMedia(query, { width, height, pointer = 'fine' }) {
  return query.split(',').some((branch) =>
    branch.split(/\s+and\s+/).every((condition) => {
      condition = condition.trim();
      if (condition === 'screen' || condition === 'all') return true;
      if (condition === 'print') return false;
      const size = condition.match(/^\((min|max)-(width|height): (\d+)px\)$/);
      if (size) {
        const actual = size[2] === 'width' ? width : height;
        return size[1] === 'min'
          ? actual >= Number(size[3])
          : actual <= Number(size[3]);
      }
      const pointerCondition = condition.match(/^\(pointer: (coarse|fine)\)$/);
      if (pointerCondition) return pointerCondition[1] === pointer;
      const orientation = condition.match(
        /^\(orientation: (portrait|landscape)\)$/,
      );
      if (orientation)
        return orientation[1] === (height >= width ? 'portrait' : 'landscape');
      return assert.fail(`Unsupported source media condition: ${condition}`);
    }),
  );
}
const labRules = cssRules(read('styles/components/lab-dialogs.css'));
const utilityRules = cssRules(componentStyleText('DialogSurface')).filter(
  ({ selector }) => selector.includes('.box-dialog--move'),
);
const qrModuleRules = cssRules(read('components/QrLabelModal.module.css'));
const moveModuleRules = cssRules(read('components/MoveBoxModal.module.css'));
const identityRules = cssRules(read('components/BoxDialogIdentity.module.css'));
const subcultureModuleRules = cssRules(
  read('components/SubcultureModal.module.css'),
);
const quantitativeRules = cssRules(
  read('components/SubcultureModal.module.css'),
)
  .map((entry) => ({
    ...entry,
    selector: entry.selector
      .replace(/:global\((\.[\w-]+)\)/g, '$1')
      .replace(/\.dialog\b/g, '.quantitative-subculture')
      .replace(/\.backdrop\b/g, '.box-dialog-backdrop')
      .replace(/(?:\.[\w-]+){2,}/g, (classes) =>
        classes
          .split('.')
          .filter(Boolean)
          .sort()
          .map((name) => `.${name}`)
          .join(''),
      ),
  }))
  .filter(({ selector }) => selector.includes('quantitative-subculture'));
test('Subculture text inputs switch to 16px at 639px, excluding the checkbox', () => {
  const fieldSelector = ':is(input:not([type="checkbox"]), select, textarea)';
  const controls = [...quantitativeRules, ...subcultureModuleRules].filter(
    ({ selector, declarations }) =>
      [
        `.dialog ${fieldSelector}`,
        `.quantitative-subculture ${fieldSelector}`,
        '.dialog :is(input:not([type="checkbox"]), select)',
        '.quantitative-subculture :is(input:not([type="checkbox"]), select)',
        '.dialog textarea',
        '.quantitative-subculture textarea',
      ].includes(selector.replaceAll("'", '"')) && declarations['font-size'],
  );
  for (const [width, isMobile] of [
    [639, true],
    [640, false],
  ]) {
    const viewport = { width, height: 900 };
    const sizes = controls
      .filter(({ media }) =>
        media.every((query) => matchesMedia(query, viewport)),
      )
      .map(({ declarations }) => resolveTypography(declarations['font-size']));
    assert.ok(sizes.length, `Missing Subculture field font size at ${width}px`);
    assert.equal(sizes.at(-1) === '16px', isMobile);
  }
});

function rule(
  selector,
  viewport = { width: 1440, height: 1000 },
  rules = labRules,
) {
  const found = rules.filter(
    (entry) =>
      entry.selector === selector &&
      entry.media.every((query) => matchesMedia(query, viewport)),
  );
  assert.ok(
    found.length,
    `Missing active ${selector} at ${viewport.width}x${viewport.height}`,
  );
  return Object.assign({}, ...found.map((entry) => entry.declarations));
}
const tokens = rule(':root', undefined, cssRules(read('styles/tokens.css')));
function pixels(value) {
  const token = value.match(/^var\((--[\w-]+)\)$/);
  if (token) return pixels(tokens[token[1]]);
  assert.match(value, /^\d+(?:\.\d+)?px$/);
  return Number.parseFloat(value);
}
const viewports = [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
  { width: 800, height: 1280 },
  { width: 960, height: 600 },
  { width: 1280, height: 800 },
  { width: 1440, height: 1000 },
  { width: 960, height: 480 },
];
for (const viewport of [
  ...viewports,
  { width: 1280, height: 800, pointer: 'coarse' },
]) {
  test(`local CSS source contract ${viewport.width}x${viewport.height} ${viewport.pointer ?? 'fine'}: implemented utility and quantitative overrides`, () => {
    const compact =
      viewport.width <= 1023 ||
      viewport.height <= 600 ||
      viewport.pointer === 'coarse';
    assert.equal(
      rule('.box-dialog.quantitative-subculture', viewport, quantitativeRules)[
        '--box-dialog-width'
      ],
      '620px',
    );
    assert.equal(
      rule(
        '.box-dialog-backdrop.quantitative-subculture-backdrop',
        viewport,
        quantitativeRules,
      ).overflow,
      'hidden',
    );
    assert.equal(
      rule(
        '.box-dialog.quantitative-subculture .box-dialog-form',
        viewport,
        quantitativeRules,
      ).overflow,
      'hidden',
    );
    assert.equal(
      rule(
        '.box-dialog.quantitative-subculture .quantitative-subculture-body',
        viewport,
        quantitativeRules,
      ).overflow,
      'auto',
    );

    assert.equal(
      rule(
        '.box-dialog.quantitative-subculture .box-dialog-heading h2',
        viewport,
        quantitativeRules,
      )['font-style'],
      'italic',
    );
    assert.equal(
      rule(
        '.quantitative-subculture .box-dialog-close',
        viewport,
        quantitativeRules,
      )['border-radius'],
      'var(--radius-circle)',
    );
    assert.equal(tokens['--radius-circle'], '50%');
    const addButton = rule(
      '.quantitative-subculture .quantitative-subculture-add-button',
      viewport,
      quantitativeRules,
    );
    assert.equal(addButton.width, '100%');
    assert.equal(addButton.border, '1px solid var(--color-line-strong)');
    assert.equal(resolveControlSizes(addButton['min-height']), '44px');
    assert.equal(
      rule(
        '.quantitative-subculture :is(button, input, select, textarea):focus-visible',
        viewport,
        quantitativeRules,
      ).outline,
      '2px solid var(--color-primary)',
    );
    assert.equal(
      rule(
        '.quantitative-subculture :is(button, input, select, textarea):disabled',
        viewport,
        quantitativeRules,
      ).cursor,
      'not-allowed',
    );

    const row = rule(
      '.quantitative-subculture .quantitative-subculture-row',
      viewport,
      quantitativeRules,
    );
    assert.equal(
      row['grid-template-columns'],
      viewport.width <= 639
        ? 'minmax(0, 1fr)'
        : 'minmax(0, 1fr) minmax(0, 1fr)',
    );
    assert.equal(
      row['grid-template-areas'],
      viewport.width <= 639
        ? '"identity" "zone" "count"'
        : '"identity identity" "zone count"',
    );
    assert.equal(row.gap, 'var(--space-2) var(--space-3)');
    for (const area of ['zone', 'count'])
      assert.equal(
        rule(
          `.quantitative-subculture .quantitative-subculture-${area}`,
          viewport,
          quantitativeRules,
        )['grid-area'],
        area,
      );
    if (compact) {
      assert.equal(
        rule(
          '.quantitative-subculture .quantitative-subculture-summary dl',
          viewport,
          quantitativeRules,
        ).display,
        'flex',
      );
      assert.equal(
        rule(
          '.quantitative-subculture .box-dialog-actions button',
          viewport,
          quantitativeRules,
        ).flex,
        '0 1 auto',
      );
      assert.equal(
        resolveControlSizes(
          rule(
            '.quantitative-subculture .quantitative-subculture-add-button',
            viewport,
            quantitativeRules,
          )['min-height'],
        ),
        '44px',
      );
      assert.equal(
        rule(
          ':is(.box-dialog--move, .box-dialog--qr) .box-dialog-actions button',
          viewport,
          utilityRules,
        ).flex,
        '0 1 auto',
      );
      assert.equal(
        rule('.dialog textarea', viewport, moveModuleRules)['min-height'],
        '72px',
      );
      assert.equal(
        rule(
          '.dialog:global(.box-dialog--qr) :global(.qr-label-selection-actions) button',
          viewport,
          qrModuleRules,
        ).background,
        'transparent',
      );
      assert.equal(
        resolveControlSizes(
          rule(
            '.dialog:global(.box-dialog--qr) :global(.qr-label-modal-actions) button',
            viewport,
            qrModuleRules,
          )['min-height'],
        ),
        '44px',
      );
    }
    if (viewport.width <= 639)
      assert.equal(
        rule(
          '.box-dialog.quantitative-subculture',
          viewport,
          quantitativeRules,
        )['--box-dialog-inset'],
        'var(--space-3)',
      );
    assert.equal(
      rule('.dialog .locationFlow', viewport, moveModuleRules)[
        'grid-template-columns'
      ],
      'minmax(0, 1fr)',
    );

    assert.equal(
      rule('.dialog :global(.utility-qr-physical)', viewport, qrModuleRules)
        .display,
      'none',
    );
    assert.equal(
      rule(
        '.dialog :global(.utility-dialog-identity)',
        viewport,
        qrModuleRules,
      )['overflow-wrap'],
      'anywhere',
    );
    assert.equal(
      rule('.summary', viewport, identityRules)['overflow-wrap'],
      'anywhere',
    );
  });
}

test('local utility screen styling does not override physical print geometry or introduce nested scroll containers', () => {
  assert.match(
    read('components/QrLabelModal.tsx'),
    /import '\.\/DialogSurface\.module\.css';/,
  );
  assert.match(
    read('components/MoveBoxModal.tsx'),
    /import surfaceStyles from '\.\/DialogSurface\.module\.css';/,
  );
  assert.match(
    read('components/QrLabelModal.tsx'),
    /import styles from '\.\/QrLabelModal\.module\.css';/,
  );
  assert.match(
    read('components/SubcultureModal.tsx'),
    /import styles from '\.\/SubcultureModal\.module\.css';/,
  );
  assert.match(
    read('components/MoveBoxModal.tsx'),
    /import styles from '\.\/MoveBoxModal\.module\.css';/,
  );
  assert.ok(
    utilityRules.every((entry) => entry.media.includes('screen')),
    'Shared utility overrides are screen-only',
  );
  assert.ok(
    moveModuleRules.every((entry) => entry.media.includes('screen')),
    'Move dialog module overrides are screen-only',
  );
  assert.ok(
    qrModuleRules
      .filter((entry) => entry.layer !== 'pages')
      .every((entry) => entry.media.includes('screen')),
    'QR dialog overrides of the page defaults are screen-only',
  );
  assert.ok(
    qrModuleRules
      .filter((entry) => !entry.media.includes('screen'))
      .every(
        (entry) =>
          entry.layer === 'pages' &&
          !entry.selector.includes('.qr-label-print-sheet'),
      ),
    'Co-located page defaults do not target the physical print sheet',
  );
  for (const rules of [
    utilityRules,
    qrModuleRules,
    moveModuleRules,
    quantitativeRules,
    identityRules,
    subcultureModuleRules,
  ]) {
    const scrolls = rules.filter((entry) =>
      Object.entries(entry.declarations).some(
        ([property, value]) =>
          /^overflow(?:-[xy])?$/.test(property) &&
          /^(auto|scroll)$/.test(value),
      ),
    );
    assert.ok(
      scrolls.every((entry) => entry.selector.includes('subculture-body')),
      'Only the existing body may scroll',
    );
  }
});

test('close stays 44px and long titles/context, fields and translated footer labels can wrap', () => {
  const close = rule('.box-dialog .box-dialog-close');
  for (const property of ['width', 'min-width', 'height'])
    assert.equal(pixels(close[property]), 44);
  assert.equal(close.flex, '0 0 auto');
  assert.equal(close.padding, '0');
  assert.equal(rule('.box-dialog-heading > div')['min-width'], '0');
  for (const selector of [
    '.box-dialog .box-dialog-heading h2',
    '.box-dialog .box-dialog-context',
    '.box-dialog-body :is(p, strong, small, label)',
    '.box-dialog-actions button',
  ]) {
    const declarations = rule(selector);
    assert.equal(declarations['overflow-wrap'], 'anywhere');
    assert.notEqual(declarations['white-space'], 'nowrap');
    assert.notEqual(declarations['text-overflow'], 'ellipsis');
  }
  const buttons = rule('.box-dialog-actions button');
  assert.equal(buttons['white-space'], 'normal');
  assert.equal(pixels(buttons['min-height']), 44);
  assert.equal(
    rule(
      '.box-dialog-body > *, .box-dialog-body :is(label, input, select, textarea)',
    )['min-width'],
    '0',
  );
  assert.equal(
    rule(
      '.box-dialog-body :is( input:where(:not([type="checkbox"]):not([type="radio"])), select, textarea )',
    )['max-width'],
    '100%',
  );
});

test('shared geometry is imported and later page/responsive layers do not reinstate legacy shell sizing or nested scrolling', () => {
  const index = read('styles/index.css');
  assert.match(
    index,
    /@layer tokens, base, layout, components, pages, responsive, print;/,
  );
  assert.match(
    index,
    /@import ["']\.\/components\/lab-dialogs\.css["'] layer\(components\);/,
  );
  assert.equal(
    rule(
      '*, *::before, *::after',
      undefined,
      cssRules(read('styles/base.css')).filter(
        (entry) => entry.media.length === 0,
      ),
    )['box-sizing'],
    'border-box',
  );
  const shellClass =
    /\.(?:box-dialog(?:--(?:qr|move|subculture)|-backdrop|-form|-body)?|qr-label-modal|move-modal|subculture-modal|move-form|subculture-form)(?![\w-])/;
  for (const entry of index.matchAll(
    /@import '\.\/([^']+)' layer\((pages|responsive)\);/g,
  )) {
    for (const css of cssRules(read(`styles/${entry[1]}`))) {
      if (!shellClass.test(css.selector)) continue;
      for (const property of [
        'width',
        'min-width',
        'height',
        'min-height',
        'max-height',
        'overflow',
        'overflow-x',
        'overflow-y',
      ]) {
        assert.equal(
          css.declarations[property],
          undefined,
          `${entry[1]} ${css.selector} must not override shared ${property}`,
        );
      }
    }
  }
});
