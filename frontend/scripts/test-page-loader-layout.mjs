import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import postcss from 'postcss';
import { globalSelectorText } from './css-module-text.mjs';

const css = postcss.parse(
  globalSelectorText(
    await readFile(
      new URL('../src/components/PageLoader.module.css', import.meta.url),
      'utf8',
    ),
  ),
);

function findRule(parent, selector) {
  return parent.nodes?.find(
    (node) => node.type === 'rule' && node.selector === selector,
  );
}

function findDeclaration(rule, property) {
  return rule?.nodes?.find(
    (node) => node.type === 'decl' && node.prop === property,
  )?.value;
}

test('Labels loader header wraps its actions on phone widths', () => {
  const phoneRules = [];
  css.walkAtRules('media', (node) => {
    if (node.params.trim() === '(max-width: 759px)') phoneRules.push(node);
  });
  assert.equal(phoneRules.length, 1);

  const header = findRule(phoneRules[0], '.loader-label-heading');
  assert.equal(findDeclaration(header, 'flex-wrap'), 'wrap');

  const actions = findRule(phoneRules[0], '.loader-label-actions');
  assert.equal(findDeclaration(actions, 'flex'), '0 0 100%');
  assert.equal(
    findDeclaration(actions, 'grid-template-columns'),
    'repeat(2, minmax(0, 1fr))',
  );
});
