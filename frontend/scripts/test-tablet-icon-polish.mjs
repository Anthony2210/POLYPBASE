import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ArrowLeft } from 'lucide-react';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const iconSource = read('../src/components/PolypbaseIcon.tsx');
const buttonsCss = read('../src/styles/components/buttons.css');

function evaluate(source, context) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
    },
  });
  vm.runInNewContext(outputText, context);
}

const iconExports = {};
evaluate(iconSource, { React, exports: iconExports, require });
const PolypbaseIcon = iconExports.default;

function renderIcon(name, props = {}) {
  return renderToStaticMarkup(
    React.createElement(PolypbaseIcon, { name, ...props }),
  );
}

for (const name of [
  'close',
  'plus',
  'minus',
  'search',
  'edit',
  'info',
  'chevron-left',
  'settings',
]) {
  test(`generic ${name} icon opts into shared UI stroke styling`, () => {
    assert.match(renderIcon(name), /class="polypbase-icon polypbase-icon--ui"/);
  });
}
for (const name of [
  'location',
  'box-alt',
  'box-location-alt',
  'qr-scan',
  'label-sticker',
  'probe',
  'culture-box',
  'thermal-zone',
  'inactive-alt',
]) {
  test(`domain or QR ${name} icon retains its stroke`, () => {
    const markup = renderIcon(name);
    assert.doesNotMatch(markup, /polypbase-icon--ui/);
    assert.match(markup, /stroke-width="2"/);
  });
}

test('icon sizing, custom strokes, class names and accessibility remain intact', () => {
  const markup = renderIcon('edit', {
    size: 23,
    strokeWidth: 1.8,
    className: 'custom-icon',
    'aria-label': 'Edit',
  });
  assert.match(markup, /height="23"/);
  assert.match(markup, /width="23"/);
  assert.match(markup, /stroke-width="1.8"/);
  assert.match(markup, /class="polypbase-icon polypbase-icon--ui custom-icon"/);
  assert.match(markup, /aria-label="Edit"/);
  assert.doesNotMatch(markup, /aria-hidden/);
  assert.match(renderIcon('close'), /aria-hidden="true"/);
});

test('shared lightening targets only UI icon roots in the inverse desktop media query', () => {
  const query = read('../src/hooks/useIsDesktopApp.ts').match(
    /DESKTOP_APP_QUERY =\s*'([^']+)'/,
  )[1];
  assert.ok(buttonsCss.includes(`@media not all and ${query} {`));
  const rule = buttonsCss.match(
    /@media not all[^{]+\{\s*(:is\([^)]+\))\s*\{([^}]+)\}/,
  );
  assert.ok(rule);
  assert.equal(
    rule[1].replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')'),
    ':is(.lucide, .polypbase-icon--ui, .tablet-qr-action > .polypbase-icon)',
  );
  assert.equal(rule[2].trim(), 'stroke-width: 1.25;');
  // Navigation icons follow the same query in their owning module.
  const navigationCss = read('../src/components/MainNavigation.module.css');
  assert.ok(navigationCss.includes(`@media not all and ${query} {`));
  const navigationRule = navigationCss.match(
    /@media not all[^{]+\{\s*(:is\([^)]+\)[^{]+)\{([^}]+)\}/,
  );
  assert.ok(navigationRule);
  assert.equal(
    navigationRule[1].trim(),
    ':is(.icon, .phoneIcon) > :global(.polypbase-icon)',
  );
  assert.equal(navigationRule[2].trim(), 'stroke-width: 1.25;');
  assert.equal((navigationCss.match(/stroke-width:/g) ?? []).length, 1);
  assert.match(
    renderToStaticMarkup(React.createElement(ArrowLeft)),
    /class="lucide lucide-arrow-left"/,
  );
  assert.equal((buttonsCss.match(/stroke-width:/g) ?? []).length, 1);
});
