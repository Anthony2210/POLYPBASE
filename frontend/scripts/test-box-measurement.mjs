import { componentStyleText } from './css-module-text.mjs';
import { resolveControlSizes } from './resolve-style-values.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import ts from 'typescript';
import { appHarness, functionNode } from './app-operation-test-harness.mjs';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

for (const [input, expected] of [
  ['0', 0],
  [' 0 ', 0],
  ['1e3', 1000],
  ['12.0', 12],
  ['2147483647', 2147483647],
  ['', null],
  [' ', null],
  ['1.5', null],
  ['-1', null],
  ['12abc', null],
  ['Infinity', null],
  ['NaN', null],
  ['1e309', null],
  ['2147483648', null],
  ['9007199254740993', null],
  ['0x10', null],
  ['1.0000000000000000001', null],
  ['1e-999', null],
  ['2147483647.0000000001', null],
  ['1000e-3', 1],
  ['0e999999999999999999', 0],
]) {
  test(`count parsing consumes the complete backend-compatible value: ${JSON.stringify(input)}`, () => {
    assert.equal(appHarness().context.parsePositiveInteger(input), expected);
  });
}
function installSaveMeasurementHarness(h, { saved, errors = [], form }) {
  Object.assign(h.context, {
    box: { id: 7 },
    isSaving: false,
    editingMeasurementId: null,
    measurements: [],
    measurementEditorMode: 'create',
    isMeasurementDraftUnchanged: false,
    operationLifetimeRef: { current: true },
    isOperationCurrent: () =>
      h.context.organizationRequestGenerationRef.current === 0,
    form,
    setSaveError(value) {
      errors.push(value);
    },
    t: (key) => key,
    setIsSaving() {},
    setEditingMeasurementId() {},
    setIsCorrectingFromHistory() {},
    setIsMeasurementEditorOpen() {},
    triggerHaptic() {},
    onCreateMeasurement: async (_id, payload) => {
      saved.push(payload);
    },
  });
}
test('invalid counts never reach the biological mutation, while zero and exponent integers do', async () => {
  const h = appHarness();
  const saved = [];
  const errors = [];
  installSaveMeasurementHarness(h, {
    saved,
    errors,
    form: {
      measuredOn: '2026-09-16',
      polypCount: '1.5',
      ephyraeCount: '0',
      salinity: '32.15',
      notes: '',
    },
  });
  assert.equal(await h.context.saveMeasurement(), false);
  assert.equal(saved.length, 0);
  assert.equal(errors.at(-1), 'measurementCountsInvalid');
  h.context.form.polypCount = '1e3';
  assert.equal(await h.context.saveMeasurement(), true);
  assert.equal(saved[0].polyp_count, 1000);
  assert.equal(saved[0].ephyrae_count, 0);
  assert.equal(saved[0].salinity_psu, '32.15');
});
test('count buttons preserve invalid input and clamp within the database integer range', () => {
  const { context } = appHarness();
  assert.equal(context.incrementCountValue('1.5', 1), '1.5');
  assert.equal(context.decrementCountValue('invalid'), 'invalid');
  assert.equal(context.incrementCountValue('', 1), '1');
  assert.equal(context.incrementCountValue('2147483647', 1), '2147483647');
  assert.equal(context.decrementCountValue('0'), '0');
  assert.equal(context.decrementCountValue('3'), '2');
});
test('pressing minus on an empty count commits a real zero instead of leaving it blank', () => {
  const { context } = appHarness();
  assert.equal(context.decrementCountValue(''), '0');
  assert.equal(context.decrementCountValue('   '), '0');
});
test('a zero committed by minus on an empty field is saved as 0, not null', async () => {
  const h = appHarness();
  const saved = [];
  installSaveMeasurementHarness(h, {
    saved,
    form: {
      measuredOn: '2026-09-16',
      polypCount: h.context.decrementCountValue(''),
      ephyraeCount: '0',
      salinity: '',
      notes: '',
    },
  });
  assert.equal(h.context.form.polypCount, '0');
  assert.equal(await h.context.saveMeasurement(), true);
  assert.equal(saved[0].polyp_count, 0);
  assert.notEqual(saved[0].polyp_count, null);
});
test('biological salinity input permits the backend two-decimal precision independently of its coarse buttons', () => {
  const app = readSource('../src/components/BoxPage.tsx');
  assert.match(
    app,
    /inputMode="decimal"\s+step="0\.01"\s+type="number"\s+id="measurement-salinity"/,
  );
  // Empty stays blank: no numeric placeholder that could read as a real value.
  assert.doesNotMatch(app, /placeholder=\{String\(SALINITY_STEP\)\}/);
});

function loadUtility(name, dependencies = {}) {
  const source = readFileSync(
    new URL(`../src/utils/${name}.ts`, import.meta.url),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    require: (path) => dependencies[path],
  });
  return exports;
}
const exports = loadUtility('boxMeasurement', {
  './dateFormat': loadUtility('dateFormat'),
});

function measurement(overrides = {}) {
  return {
    id: 1,
    measured_on: '2026-09-16',
    polyp_count: 12,
    ephyrae_count: 3,
    strobila_count: 0,
    salinity_psu: null,
    culture_status: 'good',
    needs_attention: false,
    notes: '',
    user: 'tech',
    created_at: '2026-09-16T08:00:00Z',
    origin: 'direct_entry',
    duplicate_of: null,
    can_edit: true,
    edit_deadline: '2026-09-17T08:00:00Z',
    edit_restriction: null,
    ...overrides,
  };
}

test('imported unknown metadata stays null in reads without changing interactive form defaults', () => {
  const imported = measurement({
    polyp_count: 0,
    ephyrae_count: 0,
    culture_status: null,
    needs_attention: null,
    notes: null,
  });
  const h = appHarness();
  h.evaluate(functionNode('getLastComment').getText());
  const { context } = h;
  assert.equal(context.getLastComment([imported], imported), null);
  const commented = measurement({ id: 2, notes: 'Recorded comment' });
  const found = context.getLastComment([imported, commented], imported);
  assert.equal(found.notes, 'Recorded comment');
  assert.equal(found.record, commented);
  assert.equal(found.isFromSummaryRecord, false);
  assert.equal(exports.getMeasurementFormValues(imported).notes, '');
  assert.equal(imported.notes, null);
  assert.equal(imported.culture_status, null);
  assert.equal(imported.needs_attention, null);
  assert.equal(exports.getMeasurementFormValues(imported).polypCount, '0');
});

test('ISO weeks run Monday through Sunday across year boundaries', () => {
  assert.equal(exports.getIsoWeekStart('2026-09-14'), '2026-09-14');
  assert.equal(exports.getIsoWeekStart('2026-09-20'), '2026-09-14');
  assert.equal(exports.getIsoWeekStart('2026-09-21'), '2026-09-21');
  assert.equal(exports.getIsoWeekStart('2020-12-31'), '2020-12-28');
  assert.equal(exports.getIsoWeekStart('2021-01-03'), '2020-12-28');
  assert.equal(exports.getIsoWeekStart('2021-01-04'), '2021-01-04');
});

test('a bonus-only week leaves the weekly editor in create mode', () => {
  const bonus = measurement({ origin: 'box_creation' });
  const weeklyMeasurement = exports.findMeasurementForWeek(
    [bonus],
    '2026-09-20',
  );
  assert.equal(weeklyMeasurement, null);
  assert.equal(
    exports.getMeasurementEditorMode({
      measurement: weeklyMeasurement,
      canCreateMeasurement: true,
    }),
    'create',
  );
});

test('the ordinary record occupies the weekly slot regardless of bonus order', () => {
  const ordinary = measurement();
  const bonus = measurement({
    id: 2,
    measured_on: '2026-09-17',
    origin: 'box_creation',
  });
  for (const history of [
    [bonus, ordinary],
    [ordinary, bonus],
  ]) {
    assert.equal(
      exports.findMeasurementForWeek(history, '2026-09-20'),
      ordinary,
    );
  }
});

test('duplicate evidence cannot occupy the weekly slot', () => {
  const ordinary = measurement();
  const evidence = measurement({ id: 2, duplicate_of: ordinary.id });
  assert.equal(exports.findMeasurementForWeek([evidence], '2026-09-20'), null);
  assert.equal(
    exports.findMeasurementForWeek([evidence, ordinary], '2026-09-20'),
    ordinary,
  );
});

test('finds an ordinary-only weekly measurement and keeps real zero counts', () => {
  const zero = measurement({
    measured_on: '2026-09-14',
    polyp_count: 0,
    ephyrae_count: 0,
  });
  assert.equal(
    exports.findMeasurementForWeek([zero], '2026-09-20').id,
    zero.id,
  );
  assert.equal(exports.findMeasurementForWeek([zero], '2026-09-21'), null);
  assert.equal(
    JSON.stringify(exports.getMeasurementFormValues(zero)),
    JSON.stringify({
      measuredOn: '2026-09-14',
      polypCount: '0',
      ephyraeCount: '0',
      salinity: '',
      notes: '',
    }),
  );
  assert.equal(exports.formatMeasurementCount(0), '0');
  assert.equal(exports.formatMeasurementCount(null), '-');
});

// The server decides editability: `can_edit` is the only input that unlocks a
// measurement. No role hint and no clock takes part, which is why this helper
// has no time parameter at all.
test('server capability controls the create, edit and locked states', () => {
  // No measurement this week: the server explicitly allows creation.
  assert.equal(
    exports.getMeasurementEditorMode({
      measurement: null,
      canCreateMeasurement: true,
    }),
    'create',
  );

  // Existing measurement the server still allows to be corrected.
  assert.equal(
    exports.getMeasurementEditorMode({
      measurement: measurement(),
      canCreateMeasurement: false,
    }),
    'edit',
  );

  // Existing measurement with the correction window closed by the server.
  assert.equal(
    exports.getMeasurementEditorMode({
      measurement: measurement({
        can_edit: false,
        edit_restriction: 'edit_window_expired',
      }),
      canCreateMeasurement: true,
    }),
    'locked',
  );

  // The client never overrides an existing measurement's server capability.
  assert.equal(
    exports.getMeasurementEditorMode({
      measurement: measurement(),
      canCreateMeasurement: false,
    }),
    'edit',
  );

  // No measurement and no server creation capability: nothing to enter.
  assert.equal(
    exports.getMeasurementEditorMode({
      measurement: null,
      canCreateMeasurement: false,
    }),
    'read_only',
  );
});

test('recognizes only stable weekly and deadline error contracts', () => {
  assert.equal(
    exports.isMeasurementWeekConflict({
      status: 409,
      data: { code: 'measurement_week_conflict' },
    }),
    true,
  );
  assert.equal(
    exports.isMeasurementWeekConflict({
      status: 400,
      data: { code: 'measurement_week_conflict' },
    }),
    false,
  );
  assert.equal(
    exports.isMeasurementEditWindowExpired({
      status: 403,
      data: { code: 'edit_window_expired' },
    }),
    true,
  );
  assert.equal(
    exports.isMeasurementEditWindowExpired({ status: 403, data: {} }),
    false,
  );
});

test('measurement workflow uses PATCH for weekly corrections and locks server-denied forms', () => {
  const appSource = readSource('../src/components/BoxPage.tsx');
  const buttonSource = readSource(
    '../src/components/MeasurementSaveButton.tsx',
  );

  assert.match(
    appSource,
    /if \(editingMeasurementId != null\) \{\s*await onUpdateMeasurement\(box\.id, editingMeasurementId, payload\);/s,
  );
  assert.match(appSource, /disabled=\{isMeasurementFormLocked\}/);
  assert.match(
    appSource,
    /isDisabled=\{\s*isMeasurementFormLocked \|\| isMeasurementDraftUnchanged\s*\}/,
  );
  assert.match(
    appSource,
    /const canShowMeasurementForm =\s*measurementEditorMode === 'create'\s*\|\|\s*\(isMeasurementEditorOpen && Boolean\(editingMeasurement\?\.can_edit\)\);/s,
  );
  assert.match(
    appSource,
    /setMeasurementReferenceDate\(target\.measured_on\);/,
  );
  assert.match(buttonSource, /disabled=\{isDisabled \|\| isSaving\}/);
});

test('weekly measurement defaults to one compact server-authorized summary', () => {
  const appSource = readSource('../src/components/BoxPage.tsx');

  assert.match(
    appSource,
    /const \[isMeasurementEditorOpen, setIsMeasurementEditorOpen\] = useState\(false\);/,
  );
  assert.match(
    appSource,
    /const showWeeklyMeasurementSummary =\s*Boolean\(weeklyMeasurement\)\s*&&\s*\(!isMeasurementEditorOpen \|\| !editingMeasurement\?\.can_edit\);/s,
  );
  assert.match(
    appSource,
    /showWeeklyMeasurementSummary \? ' measurement-summary measurement-module' : ''/,
  );
  // The card reads its date and counts from the record it shows: the weekly
  // record while its summary is shown, otherwise the latest record.
  assert.match(
    appSource,
    /const summaryRecord =\s*weeklyMeasurement && showWeeklyMeasurementSummary\s*\?\s*weeklyMeasurement\s*:\s*box\.latest_measurement;/,
  );
  assert.match(appSource, /value=\{summaryRecord\?\.polyp_count\}/);
  assert.match(appSource, /value=\{summaryRecord\?\.ephyrae_count\}/);
  assert.match(appSource, /formatMeasurementCount\(/);

  const summaryStart = appSource.indexOf(
    '<div className="last-reading-heading">',
  );
  const summarySource = appSource.slice(
    summaryStart,
    appSource.indexOf('\n          </section>', summaryStart),
  );
  assert.notEqual(summaryStart, -1);
  assert.match(
    summarySource,
    /showWeeklyMeasurementSummary && weeklyMeasurement\?\.can_edit \? \(/,
  );
  assert.match(
    summarySource,
    /className=\{`\$\{isDesktopApp \? 'secondary-button' : 'icon-button'\} measurement-summary-edit-button`\}/,
  );
  assert.match(summarySource, /aria-label=\{t\('modifyWeeklyMeasurement'\)\}/);
  assert.match(
    summarySource,
    /title=\{\s*isDesktopApp \? undefined : t\('modifyWeeklyMeasurement'\)\s*\}/,
  );
  assert.match(summarySource, /<Pencil aria-hidden="true" size=\{18\} \/>/);
  assert.match(summarySource, /onClick=\{openWeeklyMeasurementEditor\}/);
  assert.match(
    summarySource,
    /weeklyMeasurement\.edit_restriction ===\s*'edit_window_expired'/,
  );
  assert.doesNotMatch(summarySource, /className="measurement-edit-button"/);
  assert.doesNotMatch(summarySource, /Date\.now|profile|userHas/);
});

test('opening, saving and cancelling an edit preserve the PATCH-only flow', () => {
  const appSource = readSource('../src/components/BoxPage.tsx');
  const openSource = functionNode('openWeeklyMeasurementEditor').getText();
  const cancelSource = functionNode('cancelMeasurementEdit').getText();
  const saveSource = functionNode('saveMeasurement').getText();

  assert.match(openSource, /if \(!weeklyMeasurement\?\.can_edit\) return;/);
  assert.match(
    openSource,
    /setForm\(getMeasurementFormValues\(weeklyMeasurement\)\);/,
  );
  assert.match(openSource, /setEditingMeasurementId\(weeklyMeasurement\.id\);/);
  assert.match(openSource, /setIsMeasurementEditorOpen\(true\);/);

  assert.match(
    saveSource,
    /if \(editingMeasurementId != null\) \{\s*await onUpdateMeasurement\(box\.id, editingMeasurementId, payload\);/s,
  );
  assert.match(
    saveSource,
    /else \{\s*await onCreateMeasurement\(box\.id, payload\);/s,
  );
  assert.match(saveSource, /setIsMeasurementEditorOpen\(false\);/);

  assert.match(
    cancelSource,
    /setForm\(getMeasurementFormValues\(editingMeasurement\)\);/,
  );
  assert.match(cancelSource, /setEditingMeasurementId\(null\);/);
  assert.match(cancelSource, /setIsMeasurementEditorOpen\(false\);/);
  assert.doesNotMatch(
    cancelSource,
    /onCreateMeasurement|onUpdateMeasurement|api(?:Post|Patch)/,
  );
  assert.match(
    appSource,
    /editingMeasurementId != null \? \(\s*<button[\s\S]*onClick=\{cancelMeasurementEdit\}/,
  );
});

test('measurement UI state resets between boxes and follows refreshed capabilities', () => {
  const appSource = readSource('../src/components/BoxPage.tsx');
  const resetStart = appSource.indexOf(
    'setForm(getInitialMeasurementForm(defaultSalinity));',
  );
  const resetEnd = appSource.indexOf('}, [box?.id]);', resetStart);
  const resetSource = appSource.slice(
    resetStart,
    resetEnd + '}, [box?.id]);'.length,
  );

  assert.notEqual(resetStart, -1);
  assert.match(resetSource, /setEditingMeasurementId\(null\);/);
  assert.match(resetSource, /setIsMeasurementEditorOpen\(false\);/);
  assert.match(resetSource, /}, \[box\?\.id\]\);/);
  assert.match(appSource, /if \(editingMeasurement\?\.can_edit\) return;/);
  assert.match(appSource, /setIsMeasurementEditorOpen\(false\);/);
});

test('measurement summary and editor are mutually exclusive states of one anchored module', () => {
  const appSource = readSource('../src/components/BoxPage.tsx');
  const css = componentStyleText('BoxPage');

  assert.match(
    appSource,
    /const isMeasurementEditorExpanded =\s*Boolean\(weeklyMeasurement\)\s*&&\s*isMeasurementEditorOpen\s*&&\s*Boolean\(editingMeasurement\?\.can_edit\);/s,
  );
  assert.match(
    appSource,
    /weeklyMeasurement \? ' has-measurement-module' : ''/,
  );
  assert.match(
    appSource,
    /showWeeklyMeasurementSummary \? ' measurement-summary measurement-module' : ''/,
  );
  assert.match(
    appSource,
    /isMeasurementEditorExpanded \? ' measurement-module is-expanded' : ''/,
  );
  assert.doesNotMatch(
    appSource,
    /renderCompactMeasurementSummary|keepWeeklySummaryWhileEditing/,
  );
  assert.doesNotMatch(
    appSource,
    /className="measurement-summary-editing"|t\('measurementEditing'\)/,
  );
  assert.match(appSource, /<div className="last-reading-heading">/);
  assert.doesNotMatch(appSource, /measurement-summary-action/);
  assert.match(css, /grid-template-columns: auto auto minmax\(0, 1fr\) auto;/);
  // The edit action owns the last grid track, so it never overlaps the comment.
  const editButton = resolveControlSizes(css).match(
    /\.last-reading-layout > \.measurement-summary-edit-button \{[^}]*\}/,
  )?.[0];
  assert.match(editButton, /grid-column: -2;/);
  assert.doesNotMatch(editButton, /position: absolute/);
  // The icon button keeps its 44px target; the desktop button is labelled
  // at the header actions' height.
  assert.match(
    resolveControlSizes(css).match(
      /\.measurement-summary-edit-button\.icon-button \{[^}]*\}/,
    )?.[0],
    /width: 44px;[^}]*height: 44px;/s,
  );
  assert.match(
    css.match(
      /\.measurement-summary-edit-button\.secondary-button \{[^}]*\}/,
    )?.[0],
    /--control-height: var\(--control-height-base\);/,
  );
  // Desktop shows the short "Modifier" label after the pencil; the full name
  // stays the accessible name on every device.
  assert.match(
    appSource,
    /<Pencil aria-hidden="true" size=\{18\} \/>\s*\{isDesktopApp \? t\('adminLabEditLocation'\) : null\}/,
  );
  assert.match(
    css,
    /\.box-page-grid\.has-measurement-module \{\s*grid-template: "last" auto "insights" auto \/ minmax\(0, 1fr\);\s*\}/s,
  );
  assert.match(
    css,
    /\.measurement-module\.is-expanded \.fake-form \{\s*animation: measurement-editor-open 240ms ease-out;/s,
  );
});

test('summary transition is restrained and reduced motion remains global', () => {
  const baseCss = readSource('../src/styles/base.css');

  assert.match(baseCss, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(baseCss, /animation-duration: 0\.01ms !important;/);
});

test('weekly conflicts refresh server state before the error is shown', () => {
  const createSource = functionNode('createMeasurement').getText();

  assert.match(createSource, /isMeasurementWeekConflict\(requestError\)/);
  assert.match(createSource, /await refreshBoxAfterMeasurement\(boxId\);/);
});

test('draft comparison treats zero as a real value and ignores untouched fields', () => {
  const zero = {
    measured_on: '2026-09-14',
    polyp_count: 0,
    ephyrae_count: 0,
    salinity_psu: null,
    notes: '',
  };

  // 0 is a measurement, never a missing value.
  assert.equal(exports.isMeasurementPayloadUnchanged(zero, { ...zero }), true);
  assert.equal(
    exports.isMeasurementPayloadUnchanged(zero, { ...zero, polyp_count: 4 }),
    false,
  );
  assert.equal(
    exports.isMeasurementPayloadUnchanged(zero, { ...zero, ephyrae_count: 2 }),
    false,
  );
  assert.equal(
    exports.isMeasurementPayloadUnchanged(zero, {
      ...zero,
      notes: 'observation',
    }),
    false,
  );
  assert.equal(
    exports.isMeasurementPayloadUnchanged(zero, {
      ...zero,
      salinity_psu: '35',
    }),
    false,
  );

  const positive = { ...zero, polyp_count: 12, ephyrae_count: 3 };
  assert.equal(
    exports.isMeasurementPayloadUnchanged(positive, { ...positive }),
    true,
  );
  assert.equal(
    exports.isMeasurementPayloadUnchanged(positive, {
      ...positive,
      polyp_count: 0,
    }),
    false,
  );
  assert.equal(
    exports.isMeasurementPayloadUnchanged(positive, {
      ...positive,
      ephyrae_count: 0,
    }),
    false,
  );
});

test('an unchanged weekly measurement cannot be saved again', () => {
  const appSource = readSource('../src/components/BoxPage.tsx');
  const buttonSource = readSource(
    '../src/components/MeasurementSaveButton.tsx',
  );

  assert.match(
    appSource,
    /const persistedMeasurementPayload = editingMeasurement\s*\? buildMeasurementPayload\(getMeasurementFormValues\(editingMeasurement\)\)\s*: null;/s,
  );
  assert.match(
    appSource,
    /const isMeasurementDraftUnchanged =\s*persistedMeasurementPayload != null\s*&&\s*draftMeasurementPayload != null\s*&&\s*isMeasurementPayloadUnchanged\(\s*persistedMeasurementPayload,\s*draftMeasurementPayload,?\s*\);/s,
  );
  assert.match(
    appSource,
    /if \(editingMeasurementId != null && isMeasurementDraftUnchanged\)\s*return false;/,
  );
  assert.match(appSource, /const payload = buildMeasurementPayload\(form\);/);
  assert.match(
    appSource,
    /isDisabled=\{\s*isMeasurementFormLocked \|\| isMeasurementDraftUnchanged\s*\}/,
  );
  assert.match(buttonSource, /disabled=\{isDisabled \|\| isSaving\}/);
});

test('generic post-action feedback is removed while meaningful errors remain', () => {
  const appSource = readSource('../src/components/BoxPage.tsx');
  const shellSource = readSource('../src/App.tsx');
  const adminSource = readSource('../src/components/AdminView.tsx');
  const inventorySource = readSource(
    '../src/components/BoxInventoryAdminSection.tsx',
  );
  const buttonSource = readSource(
    '../src/components/MeasurementSaveButton.tsx',
  );
  const { fr, en } = loadI18n().translations;

  for (const source of [shellSource, appSource]) {
    assert.doesNotMatch(
      source,
      /saveMessage|subcultureMessage|moveMessage|statusMessage|inline-success/,
    );
  }
  assert.doesNotMatch(buttonSource, /isSuccess|labels\.saved/);
  assert.doesNotMatch(adminSource, /inline-success|setMessage\(/);
  for (const key of [
    'measurementSaved',
    'measurementUpdated',
    'createBoxSaved',
    'subcultureSaved',
    'moveSaved',
    'boxActivated',
    'boxArchived',
    'adminZoneCreated',
    'adminOrganizationDeleted',
    'adminTransferImportSuccess',
  ]) {
    assert.equal(Object.hasOwn(fr, key), false);
    assert.equal(Object.hasOwn(en, key), false);
  }

  // Failures stay visible and actionable; an ended session is told apart
  // from a refusal before the message is chosen.
  for (const [setter, describe] of [
    ['setSaveError', 'getMeasurementSaveError'],
    ['setSubcultureError', 'getSubcultureSaveError'],
    ['setMoveError', 'getMoveSaveError'],
  ])
    assert.match(
      appSource,
      new RegExp(
        `const message = await describeSaveError\\(requestError, \\(error\\) =>\\s*${describe}\\(error, t\\),\\s*\\);\\s*if \\(!operationLifetimeRef\\.current \\|\\| !isOperationCurrent\\(\\)\\) return(?: false)?;\\s*${setter}\\(message\\);`,
      ),
      `${setter} reports ${describe}`,
    );
  assert.match(appSource, /setStatusError\(getErrorMessage\(requestError\)\)/);
  assert.match(
    adminSource,
    /setInvitationsError\(getAccountErrorMessage\(requestError, tRef\.current\)\)/,
  );
  assert.match(
    inventorySource,
    /setLifecycleError\(getErrorMessage\(requestError\)\)/,
  );
  assert.match(
    inventorySource,
    /setBatchError\(getErrorMessage\(requestError\)\)/,
  );
});

function readSource(relativePath) {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

// Only the button actually pressed may look pressed. The guarantee is structural:
// the pressed state is owned by each button instance, so there is no shared state
// keyed by the operation that could mark a sibling — or the same symbol in another
// field — as active.
test('a pressed stepper is the only control marked active', () => {
  const appSource = readSource('../src/components/BoxPage.tsx');
  const shellSource = readSource('../src/App.tsx');
  const css = componentStyleText('StepperButton');

  const buttonSource = readSource('../src/components/StepperButton.tsx');
  assert.match(buttonSource, /export default function StepperButton\(/);

  // The pressed state lives on the button instance and drives its own class.
  assert.match(
    buttonSource,
    /const \[isPressed, setIsPressed\] = useState\(false\);/,
  );
  assert.match(
    buttonSource,
    /className=\{`count-stepper-button \$\{styles\.root\}\$\{isPressed \? ' is-pressed' : ''\}`\}/,
  );

  // Release clears that same state, for that same button only; a touch tap
  // takes its single step after clearing.
  assert.match(buttonSource, /setIsPressed\(false\);/);
  assert.match(buttonSource, /onPointerUp=\{endPress\}/);
  assert.match(
    buttonSource,
    /function endPress\([^)]*\) \{[\s\S]*?clearRepeat\(\);\s*if \(isTap\) onStep\(\);\s*\}/,
  );
  for (const handler of ['onPointerLeave', 'onPointerCancel', 'onBlur']) {
    const bound =
      buttonSource.match(new RegExp(`${handler}=\\{clearRepeat\\}`, 'g')) ?? [];
    assert.equal(bound.length, 1, `${handler} must clear the pressed state`);
  }

  // No pressed state shared between controls or keyed by the operation alone.
  for (const source of [shellSource, appSource]) {
    assert.doesNotMatch(
      source,
      /pressedStepper|pressedDirection|pressedOperation|activeStepper/,
    );
  }
  assert.doesNotMatch(
    buttonSource,
    /pressedStepper|pressedDirection|pressedOperation|activeStepper/,
  );

  // The pressed look is scoped to the single button carrying the class...
  assert.match(
    css,
    /\.count-stepper button\.is-pressed \{[^}]*background: var\(--color-primary-soft\);[^}]*border-color: var\(--color-primary\);/s,
  );
  // ...and hover only applies where a pointer really hovers, so a sticky touch
  // hover cannot leave a previously tapped stepper looking active.
  assert.match(
    css,
    /@media \(hover: hover\) \{\s*:where\(\.count-stepper button\):hover/s,
  );
  // Nothing keys the visual state on a shared, non-unique attribute.
  assert.doesNotMatch(css, /\[aria-label/);
  assert.doesNotMatch(css, /\.count-stepper button:active/);
});
