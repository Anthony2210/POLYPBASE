import assert from 'node:assert/strict';
import { readBoxHeaderCss } from './box-header-css.mjs';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

// BoxPage builds the action list; BoxHeader renders it per layout. Layout
// rendering, zero versus missing values and labels are covered with the real
// component in src/components/BoxHeader.test.tsx.
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const source = read('../src/components/BoxPage.tsx');
const headerSource = read('../src/components/BoxHeader.tsx');
const ast = ts.createSourceFile(
  'BoxPage.tsx',
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
let boxPage;
function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'BoxPage')
    boxPage = node;
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(boxPage);
const body = boxPage.getText(ast);
const actions = body.slice(
  body.indexOf('type BoxAction'),
  body.indexOf('async function saveMeasurement'),
);
function evaluate(code, context) {
  vm.runInNewContext(
    ts.transpileModule(code, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.React,
      },
    }).outputText,
    context,
  );
}
const catalogues = loadI18n().translations;

function boxActions({ language = 'en', active = true, busy = false } = {}) {
  const context = {
    canWriteLabData: true,
    canShowStatusButton: true,
    isBoxActive: active,
    isChangingBoxStatus: busy,
    qr: { imageUrl: '/api/boxes/7/qr.svg', scanUrl: '/bac/7' },
    t: (key) => catalogues[language][key] ?? key,
  };
  evaluate(`${actions}\n globalThis.actions = boxActions;`, context);
  return context.actions;
}

for (const language of ['fr', 'en']) {
  test(`the ${language} action list uses the existing action copy`, () => {
    assert.deepEqual(
      Array.from(boxActions({ language }), (item) => item.label),
      [
        'qrLabelTitle',
        'moveAction',
        'subcultureAction',
        'boxArchiveAction',
      ].map((key) => catalogues[language][key]),
    );
    assert.deepEqual(
      Array.from(boxActions({ language, active: false }), (item) => item.label),
      ['qrLabelTitle', 'moveAction', 'boxActivateAction'].map(
        (key) => catalogues[language][key],
      ),
    );
    const busy = boxActions({ language, busy: true }).at(-1);
    assert.equal(busy.label, catalogues[language].saving);
    assert.equal(busy.disabled, true);
  });
}

test('the header QR resolves its image in the organization context', () => {
  const contextSignal = new AbortController().signal;
  const context = {
    React,
    useState: React.useState,
    useEffect: React.useEffect,
    getOrganizationResourceSignal: () => contextSignal,
    apiGetResource: () => {
      throw new Error('Server rendering must not fetch QR resources');
    },
  };
  const qrAst = ts.createSourceFile(
    'QrLabel.tsx',
    read('../src/components/QrLabel.tsx'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const qrFunction = qrAst.statements.find((node) =>
    ts.isFunctionDeclaration(node),
  );
  evaluate(qrFunction.getText(qrAst).replace('export default ', ''), context);
  const markup = renderToStaticMarkup(
    React.createElement(context.QrLabel, {
      altLabel: 'QR',
      item: { globalCode: 'LONG-BOX', qrImageUrl: '/api/boxes/7/qr.svg' },
      showMetadata: false,
      variant: 'trigger',
    }),
  );
  assert.match(markup, /qr-label--trigger/);
  assert.match(markup, /loading="eager"/);
  // QrLabel must resolve its resource in the organization context, not expose
  // the API URL as a direct, unauthenticated image source during render.
  assert.doesNotMatch(markup, /src="\/api\/boxes/);
  assert.match(
    headerSource,
    /<QrLabel\s+altLabel=\{t\('qrCode'\)\}\s+item=\{qr\.item\}\s+showMetadata=\{false\}\s+variant="trigger"/,
  );
});

test('Box tablet actions preserve minimum targets and long-label safeguards', () => {
  const header = readBoxHeaderCss();
  const qrCss = read('../src/styles/components/qr-label.css');
  const compact = header.match(/\.compactAction \{([^}]+)\}/)?.[1];
  assert.ok(compact);
  for (const property of ['width', 'min-width', 'height', 'min-height'])
    assert.match(compact, new RegExp(`${property}: 64px`));
  const labeled = header.match(/\.compactActionLabeled \{([^}]+)\}/)?.[1];
  assert.ok(labeled);
  assert.match(labeled, /flex: 0 0 auto;/);
  assert.match(labeled, /white-space: nowrap;/);
  assert.doesNotMatch(labeled, /(?:min-width|height|min-height):|overflow:/);
  const tabletQrWidth = Number(
    header.match(
      /\.header\[data-layout="tablet"\] \.qr \{\s*width: (\d+)px/,
    )?.[1],
  );
  const desktopQrWidth = Number(
    qrCss.match(/\.qr-label--trigger \{[^}]*width: (\d+)px/)?.[1],
  );
  assert.equal(tabletQrWidth, 64);
  assert.ok(tabletQrWidth < desktopQrWidth);
  assert.equal(
    Number(compact.match(/(?:^|\s)width: (\d+)px/)?.[1]),
    tabletQrWidth,
  );
  // Header actions are text buttons: no glyph import remains.
  assert.doesNotMatch(headerSource, /from 'lucide-react'/);
  assert.match(
    header,
    /\.code \{[^}]*overflow-wrap: anywhere;[^}]*white-space: normal;/,
  );
});
