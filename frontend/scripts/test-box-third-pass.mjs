import assert from 'node:assert/strict';
import { readBoxHeaderCss } from './box-header-css.mjs';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { functionNode } from './app-operation-test-harness.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const body = functionNode('BoxPage').getText();
const React = {
  createElement: (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity),
  }),
};
const nodes = (tree) =>
  tree && typeof tree === 'object'
    ? [tree, ...(tree.children ?? []).flatMap(nodes)]
    : [];
function evaluate(code, context) {
  vm.runInNewContext(
    ts.transpileModule(code, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
      },
    }).outputText,
    context,
  );
}
// BoxPage owns the action list and its dispatcher; BoxHeader only renders
// them per layout (see src/components/BoxHeader.test.tsx).
function render({
  write = true,
  status = true,
  active = true,
  busy = false,
  qr = true,
} = {}) {
  const calls = [];
  const context = {
    canWriteLabData: write,
    canShowStatusButton: status,
    isBoxActive: active,
    isChangingBoxStatus: busy,
    qr: qr ? { imageUrl: '/same-qr.svg', scanUrl: '/bac/7' } : null,
    t: (key) => key,
    setIsQrLabelOpen: (value) => calls.push(['qr', value]),
    setIsMoveOpen: (value) => calls.push(['move', value]),
    setSubcultureError: (value) => calls.push(['subculture-error', value]),
    setIsSubcultureOpen: (value) => calls.push(['subculture', value]),
    setStatusError: (value) => calls.push(['error', value]),
    setLifecycleAction: (value) => calls.push(['tracking', value]),
  };
  evaluate(
    `${body.slice(body.indexOf('type BoxAction'), body.indexOf('async function saveMeasurement'))}\n globalThis.actions = boxActions;`,
    context,
  );
  return { actions: context.actions, calls, context };
}

test('BoxPage hands the shared action list, dispatcher and QR to BoxHeader', () => {
  assert.match(
    body,
    /<BoxHeader[\s\S]*?layout=\{isDesktopApp \? 'desktop' : isPhoneLayout \? 'phone' : 'tablet'\}/,
  );
  assert.match(
    body,
    /qr=\{\s*qr && canWriteLabData\s*\?\s*\{ item: buildQrLabelItem\(box, qr\.imageUrl\), scanUrl: qr\.scanUrl \}\s*:\s*null\s*\}/,
  );
  assert.match(
    body,
    /actions=\{boxActions\}\s*onAction=\{dispatchBoxAction\}\s*isBoxActive=\{isBoxActive\}\s*isChangingBoxStatus=\{isChangingBoxStatus\}/,
  );
});

for (const active of [true, false]) {
  test(`every action dispatches its operation (${active ? 'active' : 'inactive'})`, () => {
    const { actions, calls, context } = render({ active });
    assert.deepEqual(
      Array.from(actions, (item) => item.action),
      active
        ? ['qr', 'move', 'subculture', 'tracking']
        : ['qr', 'move', 'tracking'],
    );
    assert.equal(
      actions.at(-1).label,
      active ? 'boxArchiveAction' : 'boxActivateAction',
    );
    for (const item of actions) context.dispatchBoxAction(item.action);
    assert.deepEqual(
      calls,
      active
        ? [
            ['qr', true],
            ['move', true],
            ['subculture-error', null],
            ['subculture', true],
            ['error', null],
            ['tracking', 'deactivate'],
          ]
        : [
            ['qr', true],
            ['move', true],
            ['error', null],
            ['tracking', 'reactivate'],
          ],
    );
    const callCount = calls.length;
    if (!active) context.dispatchBoxAction('subculture');
    assert.equal(calls.length, callCount);
  });
}

test('busy tracking remains visible but disabled without disabling QR or move', () => {
  const { actions, context, calls } = render({ busy: true });
  const tracking = actions.at(-1);
  assert.equal(tracking.action, 'tracking');
  assert.equal(tracking.label, 'saving');
  assert.equal(tracking.disabled, true);
  context.dispatchBoxAction('tracking');
  assert.deepEqual(calls, []);
  context.dispatchBoxAction('move');
  context.dispatchBoxAction('qr');
  assert.deepEqual(calls, [
    ['move', true],
    ['qr', true],
  ]);
});

test('read-only and status permissions independently gate every action', () => {
  const { actions, context, calls } = render({ write: false, status: false });
  assert.equal(actions.length, 0);
  for (const action of ['qr', 'move', 'subculture', 'tracking'])
    context.dispatchBoxAction(action);
  assert.deepEqual(calls, []);
  assert.deepEqual(
    Array.from(
      render({ write: false, status: true }).actions,
      (item) => item.action,
    ),
    ['tracking'],
  );
  assert.deepEqual(
    Array.from(
      render({ status: false, qr: false }).actions,
      (item) => item.action,
    ),
    ['move', 'subculture'],
  );
});

test('Box preserves capability expressions, shared back control and QR modal resource', () => {
  assert.match(
    body,
    /const isDesktopApp = useIsDesktopApp\(\);\s*const isPhoneLayout = useIsPhoneLayout\(\);/,
  );
  assert.match(body, /userCanWriteLabData\(profile, box.organization.id\)/);
  assert.match(
    body,
    /const\s+canShowStatusButton\s+=\s+canChangeBoxStatus\s+&&\s+\['active',\s+'inactive'\]\.includes\(box\.status\)/,
  );
  assert.equal(
    (
      body.match(
        /<DetailBackButton label=\{t\('back'\)\} onBack=\{onBack\} \/>/g,
      ) ?? []
    ).length,
    2,
  );
  assert.match(
    body,
    /<QrLabelModal[\s\S]*box=\{box\}[\s\S]*qrImageUrl=\{qr.imageUrl\}/,
  );
  const header = readBoxHeaderCss();
  assert.match(
    header,
    /\.header\[data-layout="tablet"\] \.qr \{[^}]*min-width: 64px/,
  );
  assert.match(header, /"identity tools" "fields fields"/);
  assert.match(header, /grid-template-columns: repeat\(5, minmax\(0, 1fr\)\)/);
  assert.match(header, /\.species \{[^}]*overflow-wrap: anywhere;/);
});

test('RowActionMenu skips disabled items for initial and arrow/Home/End focus and blocks their callback', () => {
  const selectors = [],
    focused = [],
    calls = [],
    effects = [];
  const enabled = ['qr', 'move'].map((name) => ({
    focus: () => focused.push(name),
  }));
  const panelRef = {
    current: {
      querySelector(selector) {
        selectors.push(selector);
        return enabled[0];
      },
      querySelectorAll(selector) {
        selectors.push(selector);
        return enabled;
      },
    },
  };
  const context = {
    React,
    MoreVertical: 'MoreVertical',
    document: { body: {}, activeElement: enabled[0] },
    useState: () => [true, () => {}],
    useCallback: (callback) => callback,
    useLayoutEffect: (callback) => effects.push(callback),
    useAnchoredPopover: () => ({
      anchorRef: { current: { focus() {} } },
      panelRef,
      position: { visibility: 'visible' },
      id: 'actions',
    }),
    createPortal: (tree) => tree,
  };
  evaluate(
    read('../src/components/RowActionMenu.tsx')
      .replace(/^import [^;]*;\r?\n/gm, '')
      .replace(/export /g, ''),
    context,
  );
  const tree = context.RowActionMenu({
    actions: [
      { action: 'qr', label: 'QR' },
      { action: 'tracking', label: 'Saving', disabled: true },
    ],
    onAction: (action) => calls.push(action),
    ariaLabel: 'Actions',
  });
  effects.forEach((effect) => {
    effect();
  });
  const menu = nodes(tree).find((node) => node.props.role === 'menu');
  for (const key of ['ArrowDown', 'End', 'Home', 'ArrowUp'])
    menu.props.onKeyDown({ key, preventDefault() {} });
  assert.deepEqual(focused, ['qr', 'move', 'move', 'qr', 'move']);
  assert.ok(
    selectors.every((selector) => selector.includes(':not(:disabled)')),
  );
  const buttons = nodes(menu).filter((node) => node.props.role === 'menuitem');
  assert.equal(buttons[1].props.disabled, true);
  buttons[1].props.onClick();
  assert.deepEqual(calls, []);
  buttons[0].props.onClick();
  assert.deepEqual(calls, ['qr']);
  enabled.length = 0;
  menu.props.onKeyDown({ key: 'ArrowDown', preventDefault() {} });
});
