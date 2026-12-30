import { componentStyleText } from './css-module-text.mjs';
import { resolveStyleValues } from './resolve-style-values.mjs';
import assert from 'node:assert/strict';
import { readBoxHeaderCss } from './box-header-css.mjs';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { appHarness, boxAst as ast } from './app-operation-test-harness.mjs';
import { stepperHarness } from './ui-primitives-test-harness.mjs';

const read = (path) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const app = read('components/BoxPage.tsx');
const boxCss = componentStyleText('StepperButton');
const phoneCss = read('styles/responsive/phone.css');
function nodes(root, predicate) {
  const found = [];
  function visit(node) {
    if (predicate(node)) found.push(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
  return found;
}
function attribute(element, name) {
  return element.attributes.properties.find(
    (attr) => ts.isJsxAttribute(attr) && attr.name.text === name,
  )?.initializer;
}

for (const [field, id] of [
  ['polyp', 'polyps'],
  ['ephyrae', 'ephyrae'],
]) {
  test(`${field} controls are outside labels explicitly associated with the number input`, () => {
    const wrapper = nodes(
      ast,
      (node) =>
        ts.isJsxElement(node) &&
        attribute(node.openingElement, 'className')?.text ===
          `measurement-count-field measurement-${field}-field`,
    )[0];
    assert.ok(wrapper);
    assert.equal(wrapper.openingElement.tagName.getText(ast), 'div');
    const labels = nodes(wrapper, ts.isJsxElement).filter(
      (node) => node.openingElement.tagName.getText(ast) === 'label',
    );
    assert.equal(labels.length, 1);
    assert.equal(
      attribute(labels[0].openingElement, 'htmlFor').text,
      `measurement-${id}`,
    );
    assert.equal(
      nodes(
        labels[0],
        (node) =>
          (ts.isJsxElement(node) &&
            ['button', 'StepperButton', 'QuickCountButtons'].includes(
              node.openingElement.tagName.getText(ast),
            )) ||
          (ts.isJsxSelfClosingElement(node) &&
            ['button', 'StepperButton', 'QuickCountButtons'].includes(
              node.tagName.getText(ast),
            )),
      ).length,
      0,
    );
    const input = nodes(wrapper, ts.isJsxSelfClosingElement).find(
      (node) => node.tagName.getText(ast) === 'input',
    );
    assert.equal(attribute(input, 'id').text, `measurement-${id}`);
  });
}

for (const field of ['polyps', 'ephyrae']) {
  test(`${field}: positive pointer step moves focus off minus and pressed state remains per-button`, () => {
    const h = stepperHarness();
    let value = '0';
    const counts = appHarness().context;
    const down = () => {
      value = counts.decrementCountValue(value);
    };
    const up = () => {
      value = counts.incrementCountValue(value, 1);
    };
    h.pointer(`${field}-minus`, down);
    assert.match(h.render(`${field}-minus`, down).className, /is-pressed/);
    const plus = h.pointer(`${field}-plus`, up);
    assert.equal(h.getFocused(), `${field}-plus`);
    assert.match(plus.className, /is-pressed/);
    assert.doesNotMatch(
      h.render(`${field}-minus`, down).className,
      /is-pressed/,
    );
    assert.equal(value, '1');
    plus.onPointerUp();
    assert.doesNotMatch(h.render(`${field}-plus`, up).className, /is-pressed/);
    let prevented = false;
    h.render(`${field}-plus`, up).onKeyDown({
      key: 'Enter',
      repeat: false,
      preventDefault() {
        prevented = true;
      },
    });
    assert.ok(prevented);
    assert.equal(value, '2');
    h.render(`${field}-minus`, down).onKeyDown({
      key: ' ',
      repeat: false,
      preventDefault() {},
    });
    assert.equal(value, '1');
  });
}
for (const increment of [1, 10, 25, 50, 100]) {
  test(`count positive increment ${increment} remains exact and zero decrements stay zero`, () => {
    const { context } = appHarness();
    assert.equal(
      context.incrementCountValue('0', increment),
      String(increment),
    );
    assert.equal(context.decrementCountValue('0'), '0');
  });
}
test('stepper keyboard focus styling is retained rather than globally removed', () => {
  assert.match(
    read('styles/base.css'),
    /button:focus-visible,[\s\S]*?box-shadow: var\(--shadow-focus\)/,
  );
  assert.match(boxCss, /\.count-stepper button\.is-pressed\s*\{/);
  assert.doesNotMatch(
    boxCss,
    /(?:count-stepper|quick-counts)[^{}]*:focus-visible[^{}]*\{[^}]*box-shadow:\s*none/,
  );
});

function salinityUtility() {
  const exports = {};
  const { outputText } = ts.transpileModule(
    read('utils/biologicalSalinity.ts'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  );
  vm.runInNewContext(outputText, { exports });
  return exports;
}
for (const [value, step, expected] of [
  ['32.15', 0.1, '32.25'],
  ['32.15', -0.1, '32.05'],
  ['0', 0.1, '0.1'],
  ['0.00', -0.1, '0'],
  ['', 0.1, '0.1'],
  ['', -0.1, '0'],
]) {
  test(`biological salinity ${JSON.stringify(value)} ${step > 0 ? '+' : ''}${step} = ${expected}`, () => {
    assert.equal(
      salinityUtility().stepBiologicalSalinity(value, step),
      expected,
    );
  });
}
test('salinity utility repeated fractional steps never display binary drift or mutate absence passively', () => {
  const utility = salinityUtility();
  let value = '32.15';
  for (let index = 0; index < 100; index++)
    value = utility.stepBiologicalSalinity(value, 0.1);
  assert.equal(value, '42.15');
  for (let index = 0; index < 100; index++)
    value = utility.stepBiologicalSalinity(value, -0.1);
  assert.equal(value, '32.15');
  assert.equal(utility.formatBiologicalSalinity(''), '');
  assert.match(app, /const SALINITY_STEP = 1;/);
  assert.match(app, /SALINITY_STEP\.toLocaleString\(language\)/);
});
test('phone fields use two columns and non-phone fields can wrap', () => {
  const header = readBoxHeaderCss();
  assert.doesNotMatch(app, /box-small-facts|box-summary-metadata/);
  assert.match(
    header,
    /\.fields \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/,
  );
  assert.match(header, /\.fields \{[^}]*display: flex;[^}]*flex-wrap: wrap;/);
  assert.match(header, /\.field \{[^}]*overflow-wrap: anywhere;/);
  assert.doesNotMatch(header, /display: none/);
});
test('phone scan uses a reserved larger button track and shared navigation clearance', () => {
  assert.match(phoneCss, /--phone-qr-size: 76px;/);
  const navigationCss = readFileSync(
    new URL('../src/components/MainNavigation.module.css', import.meta.url),
    'utf8',
  );
  assert.match(
    navigationCss,
    /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\) var\(--phone-qr-size\) repeat\(\s*2,\s*minmax\(0, 1fr\)\s*\)/,
  );
  assert.match(
    navigationCss,
    /\.phoneQr\s*\{[^}]*width: var\(--phone-qr-size\);[^}]*height: var\(--phone-qr-size\)/,
  );
  assert.match(
    resolveStyleValues(phoneCss, (name) => name === '--space-2-5'),
    /padding: var\(--space-4\) 10px var\(--phone-nav-clearance\)/,
  );
  const navCap = Number(navigationCss.match(/width: min\(100%, (\d+)px\)/)[1]);
  const scan = Number(phoneCss.match(/--phone-qr-size: (\d+)px/)[1]);
  const navSpacing = resolveStyleValues(navigationCss, (name) =>
    name.startsWith('--space-'),
  );
  const gap = Number(navSpacing.match(/gap: 0 (\d+)px/)[1]);
  for (const width of [320, 360, 390, 430]) {
    const nav = Math.min(width - 16, navCap);
    const slot = (nav - scan - gap * 4) / 4;
    assert.ok(slot >= 48);
    const centers = (slot + scan) / 2 + gap;
    assert.ok(
      centers > (48 + scan) / 2,
      'neighboring touch targets must not overlap',
    );
  }
});
