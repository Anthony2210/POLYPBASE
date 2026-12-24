import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import postcss from 'postcss';

const read = (path) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const navigationCss = read('components/MainNavigation.module.css');
const buttonsCss = read('styles/components/buttons.css');

function rules(source) {
  const found = [];
  postcss.parse(source).walkRules((rule) => {
    found.push(rule);
  });
  return found;
}

function declarations(rule) {
  const values = {};
  rule.walkDecls((declaration) => {
    values[declaration.prop] = declaration.value;
  });
  return values;
}

function rule(source, selector) {
  // The rule written for exactly this selector, not a shared selector list.
  const match = rules(source).filter(
    (candidate) => candidate.selector === selector,
  );
  assert.equal(match.length, 1, selector);
  return declarations(match[0]);
}

test('selecting a navigation entry changes only colors, never weight or size', () => {
  const layout =
    /^(font|font-weight|font-size|letter-spacing|width|height|min-width|min-height|padding(-.*)?|margin(-.*)?|border(-width)?|gap|line-height|transform)$/;
  const selected = rules(navigationCss).filter((candidate) =>
    candidate.selector.includes('.selected'),
  );
  assert.ok(selected.length > 0);
  for (const candidate of selected)
    for (const property of Object.keys(declarations(candidate)))
      assert.doesNotMatch(property, layout, candidate.selector);
});

test('no button moves on press and no transform is animated', () => {
  assert.doesNotMatch(buttonsCss, /translate|transform/);
  for (const source of [navigationCss, buttonsCss]) {
    // The phone QR action keeps its static lift; nothing animates a transform.
    for (const candidate of rules(source))
      assert.doesNotMatch(
        declarations(candidate).transition ?? '',
        /transform/,
        candidate.selector,
      );
    assert.deepEqual(
      rules(source)
        .filter((candidate) => candidate.selector.includes(':active'))
        .map((candidate) => candidate.selector),
      [],
    );
  }
  // Entries opt out of the shared color fade so only one is filled at once.
  assert.equal(rule(navigationCss, '.entry').transition, 'none');
  assert.equal(rule(navigationCss, '.phoneEntry').transition, 'none');
  // Other buttons keep the shared color fades.
  assert.match(
    rule(buttonsCss, 'button').transition,
    /^color [^,]+,\s*background-color [^,]+,\s*border-color [^,]+$/,
  );
});

test('Profile sits above the collapse button in both sidebar states', () => {
  assert.equal(rule(navigationCss, '.footer')['flex-direction'], 'column');
  assert.equal(rule(navigationCss, '.footer')['align-items'], 'stretch');
  assert.equal(rule(navigationCss, '.toggle')['align-self'], 'flex-start');
  assert.equal(
    rule(navigationCss, '.collapsed .footer')['align-items'],
    'center',
  );
  assert.equal(
    rule(navigationCss, '.collapsed .toggle')['align-self'],
    'center',
  );
});
