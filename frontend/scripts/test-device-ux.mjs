import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { globalSelectorText } from './css-module-text.mjs';
import { pilotageHarness, searchBox } from './pilotage-test-harness.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const app = read('../src/App.tsx');
const zones = read('../src/components/ZonesView.tsx');
const css = globalSelectorText(read('../src/components/LookupList.module.css'));
function sourceFunction(source, name) {
  const file = ts.createSourceFile(
    'test.tsx',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let found;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name)
      found = node.getText(file);
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.ok(found, name);
  return found;
}
function evaluate(source, context) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  });
  vm.runInNewContext(outputText, context);
  return context;
}
const React = {
  createElement: (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(),
  }),
};
function nodes(tree) {
  return tree && typeof tree === 'object'
    ? [tree, ...tree.children.flatMap(nodes)]
    : [];
}

test('thermal entry uses the shared sheet dialog and delegates save and cancel', async () => {
  const context = {
    React,
    SheetDialog: 'sheet-dialog',
    styles: {
      form: 'form',
      measurementFields: 'measurement-fields',
      actions: 'actions',
    },
    useId: () => 'temperature-error',
  };
  evaluate(sourceFunction(zones, 'TemperatureEntryModal'), context);
  let cancelled = false;
  let saved = false;
  let submission;
  const tree = context.TemperatureEntryModal({
    canSubmit: true,
    date: '2026-10-03',
    onDateChange() {},
    value: '22.5',
    onValueChange() {},
    error: null,
    t: (key) => key,
    onCancel: () => {
      cancelled = true;
    },
    onSubmit: async () => {
      saved = true;
    },
  });
  assert.equal(tree.type, 'sheet-dialog');
  assert.equal(tree.props.title, 'manualTemperatureAction');
  const form = tree.children[0]({
    initialFocusRef: { current: null },
    isBusy: false,
    close: () => {
      cancelled = true;
    },
    submit: (handler) => {
      submission = handler();
    },
  });
  const elements = nodes(form);
  const date = elements.find((el) => el.props.type === 'date');
  const value = elements.find((el) => el.props.type === 'number');
  assert.equal(date.props.value, '2026-10-03');
  assert.equal(date.props.autoFocus, undefined);
  assert.equal(value.props.value, '22.5');
  assert.equal(value.props.ref.current, null);
  const buttons = elements.filter((el) => el.type === 'button');
  assert.deepEqual(
    buttons.map((button) => button.children[0]),
    ['cancel', 'manualTemperatureSave'],
  );
  assert.equal(buttons[0].props.className, 'secondary-button');
  assert.equal(buttons[1].props.className, 'primary-button');
  buttons[0].props.onClick();
  assert.equal(cancelled, true);
  form.props.onSubmit({ preventDefault() {} });
  await submission;
  assert.equal(saved, true);
});

test('tablet recent limit includes portrait and updates on media changes', () => {
  const hook = read('../src/hooks/useRecentBoxLimit.ts')
    .replace(/^import .*;\r?\n/gm, '')
    .replace('export function', 'function');
  const query = read('../src/hooks/useIsTabletLayout.ts').match(
    /TABLET_LAYOUT_QUERY =\s*'([^']+)'/,
  )[1];
  for (const tablet of [true, false]) {
    let listener;
    let state;
    const media = {
      matches: tablet,
      addEventListener: (_, cb) => {
        listener = cb;
      },
      removeEventListener() {},
    };
    const context = {
      TABLET_LAYOUT_QUERY: query,
      window: {
        matchMedia: (value) => {
          assert.equal(value, query);
          return media;
        },
      },
      useState: (init) => [
        init(),
        (value) => {
          state = value;
        },
      ],
      useEffect: (effect) => effect(),
    };
    evaluate(hook, context);
    const readLimit = context.useRecentBoxLimit;
    assert.equal(readLimit(), tablet ? 6 : 5);
    media.matches = !tablet;
    listener();
    assert.equal(state, tablet ? 5 : 6);
  }
  assert.doesNotMatch(hook, /PHONE_LAYOUT_QUERY|orientation/);
  assert.match(
    css,
    /@media \(min-width: 760px\) and \(max-width: 1023px\),\s*\(min-width: 760px\) and \(max-width: 1180px\) and \(pointer: coarse\) \{\s*\.recent-strip \{\s*display: grid;\s*grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/,
  );
});

test('recent bootstrap preserves access ordering, uniqueness and six-item cap', () => {
  // Recent ids come from the dashboard accesses themselves: no Box list is needed.
  const exports = {};
  evaluate(
    ts.transpileModule(read('../src/utils/boxCollection.ts'), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
      },
    }).outputText,
    { exports },
  );
  const { getRecentBoxIds } = exports;
  const accesses = [
    { object_id: 'unknown' },
    { metadata: null },
    { metadata: { box_id: '4' } },
    { metadata: { box_id: 0 } },
    ...[4, 2, 4, 9, 1, 6, 3, 8].map((box_id) => ({
      object_id: `B${box_id}`,
      metadata: { box_id },
    })),
  ];
  assert.deepEqual(
    Array.from(getRecentBoxIds({ recent_accesses: accesses })),
    [4, 2, 9, 1, 6, 3],
  );
  assert.deepEqual(Array.from(getRecentBoxIds({ recent_accesses: [] })), []);
  assert.deepEqual(
    Array.from(getRecentBoxIds({ recent_accesses: accesses.slice(0, 7) })),
    [4, 2],
  );
  assert.match(
    app,
    /currentIds\.filter\(\(currentId\) => currentId !== selectedBoxId\),\s*\]\.slice\(0, 6\)/,
  );
  assert.match(
    app,
    /\.slice\(0, recentBoxLimit\);\s*\}, \[data\.boxes, recentBoxIds, recentBoxLimit\]\)/,
  );
});

test('portrait search renders empty feedback and clearing; no search renders no results', () => {
  for (const search of ['missing', '']) {
    const h = pilotageHarness({ isPhoneLayout: true, search });
    h.manual();
    const results = h.node('SuggestionList');
    assert.equal(Boolean(results), Boolean(search));
    if (results) {
      assert.equal(results.props.boxes.length, 0);
      results.props.onClear();
      assert.deepEqual(h.searched, ['']);
    }
  }
});

test('arrow selection reveals its row without moving focus or submitting', () => {
  const h = pilotageHarness({
    search: 'box',
    searchResults: [searchBox(1), searchBox(2)],
  });
  const focus = h.env.document.activeElement;
  const event = h.key('ArrowDown');
  assert.equal(h.node('SuggestionList').props.selectedBoxId, 2);
  assert.equal(event.defaultPrevented, true);
  assert.equal(h.scrolled[0].id, 'box-search-result-2');
  assert.equal(h.scrolled[0].options.block, 'nearest');
  assert.equal(h.scrolled[0].options.inline, 'nearest');
  assert.equal(h.env.document.activeElement, focus);
  assert.deepEqual(h.selected, []);
});
