import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

import ts from 'typescript';
import { boxAst as ast, functionNode } from './app-operation-test-harness.mjs';

function loadTypeScript(relativePath) {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {};
  vm.runInNewContext(outputText, { exports });
  return exports;
}

const { PHONE_NAVIGATION_ITEMS } = loadTypeScript(
  '../src/utils/phoneNavigation.ts',
);
const { filterBoxes } = loadTypeScript('../src/utils/boxLookup.ts');
const { getBoxIdFromQrValue } = loadTypeScript('../src/utils/qrScanner.ts');

const boxes = [
  {
    id: 17,
    global_code: '1-ATL.017',
    local_code: 'ATL-17',
    box_number: '17',
    species: { scientific_name: 'Aurelia aurita' },
    strain: { code: 'ATL' },
    thermal_zone: { name: 'Nursery' },
  },
  {
    id: 23,
    global_code: '1-PAC.023',
    local_code: 'PAC-23',
    box_number: '23',
    species: { scientific_name: 'Chrysaora pacifica' },
    strain: { code: 'PAC' },
    thermal_zone: null,
  },
];

test('phone menu and shared dispatcher retain Move and gate Subculture to active boxes', () => {
  for (const path of [
    'pages/box-detail.css',
    'responsive/phone.css',
    'responsive/tablet.css',
    '../components/BoxHeader.module.css',
  ]) {
    const css = readFileSync(
      new URL(`../src/styles/${path}`, import.meta.url),
      'utf8',
    );
    assert.doesNotMatch(
      css,
      /[^{}]*(?:move-trigger|subculture-trigger|box-header-tools|row-action-menu-trigger)[^{}]*\{[^}]*display:\s*none/,
      path,
    );
  }
  const boxPage = functionNode('BoxPage');
  const body = boxPage.getText(ast);
  // BoxPage owns the action list and dispatcher; BoxHeader renders the phone
  // menu from them (rendering is covered in src/components/BoxHeader.test.tsx).
  assert.match(
    body,
    /<BoxHeader[\s\S]*?actions=\{boxActions\}\s*onAction=\{dispatchBoxAction\}/,
  );
  const header = readFileSync(
    new URL('../src/components/BoxHeader.tsx', import.meta.url),
    'utf8',
  );
  assert.match(
    header,
    /\{layout === 'phone' && actions\.length > 0 \? \(\s*<RowActionMenu\s+actions=\{actions\}\s+onAction=\{onAction\}\s+ariaLabel=\{`\$\{t\('boxInventoryActions'\)\} \$\{code\}`\}/,
  );
  const actions = body.slice(
    body.indexOf('type BoxAction'),
    body.indexOf('async function saveMeasurement'),
  );
  for (const [write, active] of [
    [false, true],
    [false, false],
    [true, true],
    [true, false],
  ]) {
    const calls = [];
    const context = {
      canWriteLabData: write,
      canShowStatusButton: false,
      isBoxActive: active,
      qr: null,
      t: (key) => `translated:${key}`,
      setIsMoveOpen: (value) => calls.push(['move', value]),
      setSubcultureError: (value) => calls.push(['subculture-error', value]),
      setIsSubcultureOpen: (value) => calls.push(['subculture', value]),
    };
    const code = `${actions}\nglobalThis.menuActions = boxActions;`;
    vm.runInNewContext(
      ts.transpileModule(code, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText,
      context,
    );
    if (write) {
      assert.deepEqual(
        Array.from(context.menuActions, (item) => [item.action, item.label]),
        active
          ? [
              ['move', 'translated:moveAction'],
              ['subculture', 'translated:subcultureAction'],
            ]
          : [['move', 'translated:moveAction']],
      );
      for (const item of context.menuActions)
        context.dispatchBoxAction(item.action);
      if (!active) context.dispatchBoxAction('subculture');
      assert.deepEqual(
        calls,
        active
          ? [
              ['move', true],
              ['subculture-error', null],
              ['subculture', true],
            ]
          : [['move', true]],
      );
    } else {
      assert.equal(
        context.menuActions.length,
        0,
        'No mutation menu for a read-only account',
      );
      context.dispatchBoxAction('move');
      context.dispatchBoxAction('subculture');
      assert.deepEqual(
        calls,
        [],
        'Dispatcher also enforces action availability',
      );
    }
  }
});

test('phone navigation keeps four destinations around a non-route QR action', () => {
  assert.equal(
    PHONE_NAVIGATION_ITEMS.map((item) =>
      item.kind === 'destination' ? item.tab : item.action,
    ).join(','),
    'overview,zones,qr,labels,profile',
  );
  const qrItem = PHONE_NAVIGATION_ITEMS[2];
  assert.equal(qrItem.kind, 'action');
  assert.equal('tab' in qrItem, false);
  assert.equal('path' in qrItem, false);
});

test('manual lookup retains the existing box fields and ordering', () => {
  assert.deepEqual(
    filterBoxes(boxes, 'aurelia').map((box) => box.id),
    [17],
  );
  assert.deepEqual(
    filterBoxes(boxes, 'PAC-23').map((box) => box.id),
    [23],
  );
  assert.deepEqual(
    filterBoxes(boxes, 'nursery').map((box) => box.id),
    [17],
  );
  assert.deepEqual(
    filterBoxes(boxes, '').map((box) => box.id),
    [17, 23],
  );
});

test('QR lookup accepts only the currently supported box values', () => {
  assert.equal(getBoxIdFromQrValue('https://example.test/bac/17/', boxes), 17);
  assert.equal(getBoxIdFromQrValue('/boxes/1-ATL.017', boxes), 17);
  assert.equal(getBoxIdFromQrValue('ATL-17', boxes), 17);
  assert.equal(getBoxIdFromQrValue('unknown-format:17', boxes), null);
});

test('profile no longer renders the phone-only labels shortcut', () => {
  const profileSource = readFileSync(
    new URL('../src/components/ProfileView.tsx', import.meta.url),
    'utf8',
  );
  assert.equal(profileSource.includes('profile-mobile-labels-link'), false);
  assert.equal(profileSource.includes('onOpenLabels'), false);
});

test('profile no longer renders the removed explanatory copy', () => {
  const profileSource = readFileSync(
    new URL('../src/components/ProfileView.tsx', import.meta.url),
    'utf8',
  );
  const { fr, en } = loadI18n().translations;

  assert.doesNotMatch(
    profileSource,
    /profileAdminText|profileActiveOrganizationHelp/,
  );
  assert.doesNotMatch(
    Object.values(fr).join('\n'),
    /Elle définit les données visibles et vos droits/,
  );
  assert.doesNotMatch(
    Object.values(fr).join('\n'),
    /Gérer les comptes, les emplacements, les sondes/,
  );
  assert.doesNotMatch(
    Object.values(en).join('\n'),
    /It defines the visible data and your permissions/,
  );
  assert.doesNotMatch(
    Object.values(en).join('\n'),
    /Manage accounts, locations, probes and exchanges/,
  );

  // The separate Administration section and its heading are gone too.
  assert.doesNotMatch(profileSource, /profileAdminTitle|profile-admin-entry/);
  assert.doesNotMatch(Object.values(fr).join('\n'), /Espace administrateur/);
  assert.doesNotMatch(Object.values(en).join('\n'), /Administration area/);

  // The account identity, the logout action and the Administration action stay.
  assert.match(profileSource, /<h2>\{fullName\}<\/h2>/);
  assert.match(profileSource, /\{profile\.email \|\| labels\.profileNoEmail\}/);
  assert.match(profileSource, /className="profile-sign-out"/);
  assert.match(profileSource, /\{labels\.profileAdminAction\}/);
});
