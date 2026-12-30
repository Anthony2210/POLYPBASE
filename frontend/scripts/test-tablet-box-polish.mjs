import { componentStyleText } from './css-module-text.mjs';
import assert from 'node:assert/strict';
import { readBoxHeaderCss } from './box-header-css.mjs';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import {
  boxAst as ast,
  boxSource as source,
} from './app-operation-test-harness.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const exports = {};
vm.runInNewContext(
  ts.transpileModule(read('../src/utils/biologicalSalinity.ts'), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText,
  { exports },
);
const { stepBiologicalSalinity } = exports;
const React = {
  createElement: (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(),
  }),
};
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
function descendants(tree) {
  return tree && typeof tree === 'object'
    ? [tree, ...tree.children.flatMap(descendants)]
    : [];
}
let field;
function visit(node) {
  if (
    ts.isJsxElement(node) &&
    node.openingElement.attributes.properties.some(
      (attribute) =>
        attribute.name?.text === 'className' &&
        attribute.initializer?.text === 'measurement-salinity-field',
    )
  )
    field = node;
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(field);
function salinityControls(value, language = 'en') {
  const context = {
    React,
    StepperButton: 'step',
    QuickCountButtons: 'quick',
    PolypbaseIcon: 'icon',
    SALINITY_STEP: 1,
    language,
    t: () => (language === 'fr' ? 'Salinité' : 'Salinity'),
    stepBiologicalSalinity,
    form: { salinity: value },
    setForm: (update) => {
      context.form = update(context.form);
    },
  };
  evaluate(
    `const tree = ${field.getText(ast)}; globalThis.tree = tree;`,
    context,
  );
  return { context, elements: descendants(context.tree) };
}
for (const [value, increment, expected] of [
  ['0', 20, '20'],
  ['0', 33, '33'],
  ['0.00', 33, '33'],
  ['32.15', 20, '52.15'],
  ['32.15', 33, '65.15'],
  ['', 20, '20'],
  ['', 33, '33'],
  ['invalid', 20, 'invalid'],
  ['32.155', 33, '32.155'],
]) {
  test(`biological quick increment ${increment} maps ${JSON.stringify(value)} to ${expected}`, () => {
    const { context, elements } = salinityControls(value);
    const quick = elements.find((element) => element.type === 'quick');
    assert.deepEqual(Array.from(quick.props.values), [20, 33]);
    quick.props.onAdd(increment);
    assert.equal(context.form.salinity, expected);
    assert.equal(
      quick.props.getAccessibleLabel(increment),
      `Salinity +${increment} PSU`,
    );
  });
}
test('salinity buttons step by one, preserve decimal precision, and clamp at zero', () => {
  const { context, elements } = salinityControls('32.15', 'fr');
  const steps = elements.filter((element) => element.type === 'step');
  const quick = elements.find((element) => element.type === 'quick');
  assert.equal(steps[0].props['aria-label'], 'Salinité -1');
  assert.equal(steps[1].props['aria-label'], 'Salinité +1');
  steps[0].props.onStep();
  assert.equal(context.form.salinity, '31.15');
  steps[1].props.onStep();
  assert.equal(context.form.salinity, '32.15');
  quick.props.onAdd(20);
  quick.props.onAdd(33);
  steps[0].props.onStep();
  assert.equal(context.form.salinity, '84.15');
  context.form.salinity = '0';
  steps[0].props.onStep();
  assert.equal(context.form.salinity, '0');
  steps[1].props.onStep();
  assert.equal(context.form.salinity, '1');
  context.form.salinity = '0.5';
  steps[0].props.onStep();
  assert.equal(context.form.salinity, '0');
});
test('quick buttons expose the salinity accessible label and never submit the form', () => {
  const quickSource = read('../src/components/QuickCountButtons.tsx')
    .replace(/^import .*;\r?\n/gm, '')
    .replace('export default function', 'function');
  const context = {
    React,
    useState: (initial) => [initial, () => {}],
    useRef: () => ({ current: null }),
    useEffect() {},
    triggerHaptic() {},
    styles: { root: 'quick-counts-root' },
    window: {
      setTimeout() {
        return 1;
      },
      clearTimeout() {},
    },
  };
  evaluate(quickSource, context);
  const additions = [];
  const tree = context.QuickCountButtons({
    values: [20, 33],
    getAccessibleLabel: (value) => `Salinité +${value} PSU`,
    onAdd: (value) => additions.push(value),
  });
  for (const button of tree.children) {
    assert.equal(button.props.type, 'button');
    assert.match(button.props['aria-label'], /^Salinité \+(20|33) PSU$/);
    button.props.onClick();
  }
  assert.deepEqual(additions, [20, 33]);
});
test('tablet header shares the non-phone identity and action tracks', () => {
  const header = readBoxHeaderCss();
  const tablet = read('../src/styles/responsive/tablet.css');
  assert.doesNotMatch(
    tablet,
    /entity-header--box|box-hero-qr|box-compact-action/,
  );
  assert.match(header, /"tools identity actions"/);
  assert.match(header, /"tools identity"\s+"actions actions"/);
  assert.doesNotMatch(header, /\.compactAction|display: none/);
  const boxCss = componentStyleText('BoxPage');
  assert.match(boxCss, /quick-counts button\) \{\s*min-height: 52px/);
  assert.match(boxCss, /quick-counts button\) \{\s*min-height: 56px/);
  assert.match(
    boxCss,
    /\.measurement-form-section \.quick-counts \{\s*display: none/,
  );
  assert.equal((source.match(/values=\{\[20, 33\]\}/g) ?? []).length, 1);
  assert.match(source, /values=\{\[50, 100\]\}/);
  assert.match(source, /values=\{\[10, 25\]\}/);
});
