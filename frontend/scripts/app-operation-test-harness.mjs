import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';

export const source = readFileSync(
  new URL('../src/App.tsx', import.meta.url),
  'utf8',
);
export const ast = ts.createSourceFile(
  'App.tsx',
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
export const boxSource = readFileSync(
  new URL('../src/components/BoxPage.tsx', import.meta.url),
  'utf8',
);
export const boxAst = ts.createSourceFile(
  'BoxPage.tsx',
  boxSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
);
const speciesCatalogSource = readFileSync(
  new URL('../src/utils/speciesCatalog.ts', import.meta.url),
  'utf8',
);
const speciesCatalogAst = ts.createSourceFile(
  'speciesCatalog.ts',
  speciesCatalogSource,
  ts.ScriptTarget.Latest,
  true,
);
const profilePermissionsSource = readFileSync(
  new URL('../src/utils/profilePermissions.ts', import.meta.url),
  'utf8',
);
const profilePermissionsAst = ts.createSourceFile(
  'profilePermissions.ts',
  profilePermissionsSource,
  ts.ScriptTarget.Latest,
  true,
);
const boxErrorsSource = readFileSync(
  new URL('../src/utils/boxErrors.ts', import.meta.url),
  'utf8',
);
const boxErrorsAst = ts.createSourceFile(
  'boxErrors.ts',
  boxErrorsSource,
  ts.ScriptTarget.Latest,
  true,
);
export const boxFunctionNames = [
  'BoxPage',
  'getInitialMeasurementForm',
  'getZoneSalinityValue',
  'getDefaultMeasurementSalinity',
  'getTodayDateValue',
  'getMeasurementHistory',
  'getLastComment',

  'buildMeasurementPayload',
  'parsePositiveInteger',
  'incrementCountValue',
  'decrementCountValue',
  'getMeasurementSaveError',
  'getBoxLineage',
  'getBoxMovements',
  'getCurrentThermalZone',
  'getSubcultureSaveError',
  'getMoveSaveError',
  'userCanArchiveBox',
  'dispatchBoxAction',
  'saveMeasurement',
  'handleSubmit',
  'openWeeklyMeasurementEditor',
  'cancelMeasurementEdit',
  'handleSubculture',
  'handleMove',
  'handleLifecycleSubmit',
  'handleLoadLineageGraph',
];
const compiledFunctions = new Map();
export function functionNode(name) {
  const owner = boxFunctionNames.includes(name)
    ? boxAst
    : name === 'legacySpeciesAdminRedirect'
      ? speciesCatalogAst
      : name === 'userCanWriteLabData'
        ? profilePermissionsAst
        : name === 'isBoxLocationChangedError'
          ? boxErrorsAst
          : ast;
  let found;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name)
      found = node;
    ts.forEachChild(node, visit);
  }
  visit(owner);
  assert.ok(found, `Missing ${owner.fileName} function: ${name}`);
  return found;
}
export function deferred() {
  let resolve, reject;
  const promise = new Promise((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}
export async function tick() {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
}
export function createHistoryFixture(initialPath = '/') {
  const entries = [
    { path: 'https://external.invalid', state: null },
    { path: initialPath, state: null },
  ];
  let index = 1,
    queued = null,
    backCalls = 0,
    pushCalls = 0,
    replaceCalls = 0;
  const location = { origin: 'https://polypbase.test' };
  function updateLocation() {
    const url = new URL(entries[index].path, location.origin);
    Object.assign(location, {
      pathname: url.pathname,
      search: url.search,
      hash: url.hash,
    });
  }
  updateLocation();
  const history = {
    get state() {
      return structuredClone(entries[index].state);
    },
    pushState(state, unused, path) {
      pushCalls++;
      entries.splice(index + 1);
      entries.push({ path, state: structuredClone(state) });
      index++;
      updateLocation();
    },
    replaceState(state, unused, path) {
      replaceCalls++;
      entries[index] = { path, state: structuredClone(state) };
      updateLocation();
    },
    back() {
      backCalls++;
      queued = index - 1;
    },
  };
  return {
    location,
    history,
    entries,
    get path() {
      return entries[index].path;
    },
    get backCalls() {
      return backCalls;
    },
    get pushCalls() {
      return pushCalls;
    },
    get replaceCalls() {
      return replaceCalls;
    },
    flush(sync) {
      assert.notEqual(queued, null);
      index = queued;
      queued = null;
      updateLocation();
      sync();
    },
    travel(delta, sync) {
      index += delta;
      updateLocation();
      sync();
    },
  };
}

// Install actual modules and extracted App routing into each isolated VM. Keep
// setters/request lifetimes owned by the caller; never stub the history ledger.
export function installAppRouting(context, evaluate, organization = 1) {
  Object.assign(context, {
    URL,
    URLSearchParams,
    inAppHistoryRef: { current: null },
    navigationOrganizationRef: { current: organization },
    navigationPolicyRef: { current: { isDesktopApp: true, canUseAdmin: true } },
    navigationGenerationRef: context.navigationGenerationRef ?? { current: 0 },
    setRestoredSearch: context.setRestoredSearch ?? (() => {}),
    setIsPhoneQrOpen: context.setIsPhoneQrOpen ?? (() => {}),
    settingsDraftPathRef: { current: null },
    boxDetailRevisionsRef: context.boxDetailRevisionsRef ?? {
      current: new Map(),
    },
    zoneCollectionRevisionRef: context.zoneCollectionRevisionRef ?? {
      current: 0,
    },
    zoneCollectionReadRef: context.zoneCollectionReadRef ?? { current: 0 },
    zoneRevisionsRef: context.zoneRevisionsRef ?? { current: new Map() },
  });
  const supersededError = ast.statements.find(
    (node) =>
      ts.isClassDeclaration(node) &&
      node.name?.text === 'BoxDetailSupersededError',
  );
  evaluate(supersededError.getText(ast));
  for (const name of [
    'inAppHistory',
    'authRouting',
    'routeSafety',
    'memberSpecies',
  ]) {
    const moduleSource = readFileSync(
      new URL(`../src/utils/${name}.ts`, import.meta.url),
      'utf8',
    );
    const { outputText } = ts.transpileModule(moduleSource, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
      },
    });
    const exports = evaluate(
      `(() => { const exports = {}; ${outputText}\nreturn exports; })()`,
    );
    Object.assign(context, exports);
  }
  const sharingSource = ts.createSourceFile(
    'boxSharing.ts',
    readFileSync(
      new URL('../src/utils/boxSharing.ts', import.meta.url),
      'utf8',
    ),
    ts.ScriptTarget.Latest,
    true,
  );
  for (const name of ['isSharedPath', 'navigateShared']) {
    const node = sharingSource.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === name,
    );
    evaluate(node.getText(sharingSource).replace(/^export /, ''));
  }
  // The on-demand Box collection: real helpers and App functions over inert refs/setters.
  const boxCollectionSource = readFileSync(
    new URL('../src/utils/boxCollection.ts', import.meta.url),
    'utf8',
  );
  const { outputText: boxCollectionOutput } = ts.transpileModule(
    boxCollectionSource,
    {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
      },
    },
  );
  const boxCollectionExports = evaluate(
    `(() => { const exports = {}; ${boxCollectionOutput}\nreturn exports; })()`,
  );
  for (const [name, value] of Object.entries(boxCollectionExports)) {
    if (!(name in context)) context[name] = value;
  }
  context.AbortController ??= AbortController;
  context.boxCollectionRef ??= { current: context.IDLE_BOX_COLLECTION };
  context.boxCollectionRequestRef ??= { current: null };
  context.boxCollectionRevisionRef ??= { current: 0 };
  context.requestedRecentBoxIdsRef ??= { current: new Set() };
  context.setBoxCollection ??= (value) => {
    context.boxCollectionState = value;
  };
  context.setResolvedBoxCode ??= (value) => {
    context.resolvedBoxCodeState = value;
  };
  for (const name of [
    'readZoneCollection',
    'writeBoxCollection',
    'resetBoxCollection',
    'requestBoxCollection',
    'findBoxBySearch',
    'findBoxIdByCode',
  ]) {
    evaluate(functionNode(name).getText(ast));
  }
  const app = functionNode('App');
  const adminPaths = ast.statements.find(
    (node) =>
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some(
        (declaration) =>
          declaration.name.getText(ast) === 'ADMIN_SECTION_PATHS',
      ),
  );
  assert.ok(adminPaths);
  context.ADMIN_SECTION_PATHS = evaluate(
    `(${adminPaths.declarationList.declarations[0].initializer.getText(ast)})`,
  );
  const speciesAdminPath = speciesCatalogAst.statements.find(
    (node) =>
      ts.isVariableStatement(node) &&
      node.declarationList.declarations.some(
        (declaration) =>
          declaration.name.getText(speciesCatalogAst) === 'SPECIES_ADMIN_PATH',
      ),
  );
  assert.ok(speciesAdminPath);
  context.SPECIES_ADMIN_PATH = evaluate(
    `(${speciesAdminPath.declarationList.declarations[0].initializer.getText(speciesCatalogAst)})`,
  );
  evaluate(
    functionNode('legacySpeciesAdminRedirect')
      .getText(speciesCatalogAst)
      .replace(/^export /, ''),
  );
  for (const name of [
    'parseAdminSpeciesPath',
    'getCurrentAppPath',
    'isRecognizedAppPath',
    'getCurrentRoute',
    'getInAppHistory',
    'resetNavigation',
    'updateNavigationOrganization',
    'navigateTo',
    'commitNavigation',
    'replaceRoute',
    'goBack',
    'closeBoxPage',
    'closeZoneSubview',
    'openZone',
    'openZoneBoxes',
    'openZoneHistory',
    'syncRoute',
  ]) {
    // Restrict nested routing functions to App, not similarly named UI callbacks.
    const node =
      app.body.statements.find(
        (node) => ts.isFunctionDeclaration(node) && node.name?.text === name,
      ) ?? functionNode(name);
    evaluate(node.getText(ast));
  }
  context.getInAppHistory();
}

export function appHarness() {
  const browser = createHistoryFixture();
  const requests = [];
  const queuedUpdates = [];
  const state = {
    data: {
      boxes: [],
      boxDetails: {},
      zones: [],
      overview: [],
      exportOptions: {},
    },
    recovery: null,
    planningWrites: {},
    overviewInvalidations: 0,
  };
  const context = {
    URL,
    Set,
    Map,
    __API_PROXY_ORIGIN__: null,
    window: { location: browser.location, history: browser.history },
    activeOrganizationId: 1,
    openBoxRequestGenerationRef: { current: 0 },
    setRoute(value) {
      state.route = value;
    },
    setActiveOrganizationId(value) {
      context.activeOrganizationId = value;
    },
    setSearch() {},
    setIsTabletScannerOpen() {},
    setError() {},
    setIsLoginRoute() {},
    setPasswordReset() {},
    operationGeneration: 0,
    organizationRequestGenerationRef: { current: 0 },
    boxDetailRevisionsRef: { current: new Map() },
    zoneCollectionRevisionRef: { current: 0 },
    zoneCollectionReadRef: { current: 0 },
    zoneRevisionsRef: { current: new Map() },
    invalidateInFlightGet() {},
    ApiResourceCancelledError: class ApiResourceCancelledError extends Error {},
    ApiError: class ApiError extends Error {},
    setData(update) {
      state.data = update(state.data);
    },
    setRefreshRecovery(update) {
      state.recovery =
        typeof update === 'function' ? update(state.recovery) : update;
    },
    setOverviewPlanningWritesState(value) {
      state.planningWrites = value;
    },
    overviewSession: {
      retry() {
        state.overviewInvalidations += 1;
      },
    },
    overviewPlanningWritesRef: { current: {} },
    overviewPlanningRequestRef: { current: new Map() },
    overviewPlanningSequenceRef: { current: 0 },
    overviewPlanningNeedsRefreshRef: { current: false },
    overviewPlanningRefreshRef: { current: null },
    OVERVIEW_PLANNING_PATH: '/api/overview/active-boxes/?planning_only=1',
    OVERVIEW_PLANNING_REFRESH_DELAY_MS: 20,
    OVERVIEW_PLANNING_SAVED_MS: 1500,
    setTimeout,
    clearTimeout,
    isMeasurementWeekConflict(error) {
      return error?.data?.code === 'measurement_week_conflict';
    },
    isMeasurementEditWindowExpired(error) {
      return error?.data?.code === 'edit_window_expired';
    },
    isBoxLocationChangedError(error) {
      return error?.data?.code === 'box_location_changed';
    },
    upsertBoxes(items, updates) {
      return [
        ...items.filter(
          (item) => !updates.some((update) => update.id === item.id),
        ),
        ...updates,
      ];
    },
  };
  for (const method of ['apiGet', 'apiPost', 'apiPatch', 'apiDelete']) {
    context[method] = (url, payload) => {
      const request = {
        ...deferred(),
        method,
        url,
        payload,
        generation: context.organizationRequestGenerationRef.current,
      };
      requests.push(request);
      return request.promise;
    };
  }
  vm.createContext(context);
  function evaluate(code) {
    if (!compiledFunctions.has(code)) {
      const { outputText } = ts.transpileModule(code, {
        compilerOptions: {
          target: ts.ScriptTarget.ES2022,
          module: ts.ModuleKind.None,
        },
      });
      compiledFunctions.set(code, outputText);
    }
    return vm.runInContext(compiledFunctions.get(code), context);
  }
  installAppRouting(context, evaluate);
  for (const name of [
    'invalidateBoxDetail',
    'beginBoxMutation',
    'getOperationRequests',
    'fetchAllPages',
    'publishZoneUpdate',
    'beginZoneMutation',
    'readZoneCollection',
    'refreshZones',
    'refreshMovementState',
    'correctMovement',
    'mergeBoxDetail',
    'upsertThermalZones',
    'refreshAfterMutation',
    'applyMeasurementResult',
    'refreshBoxAfterMeasurement',
    'createMeasurement',
    'updateMeasurement',
    'createBox',
    'resolveBoxCreation',
    'createSubculture',
    'updatePlannedWeekday',
    'moveBox',
    'deactivateBox',
    'reactivateBox',
    'qualifyBox',
    'assignBoxInitialLocation',
    'qualifyBoxesBatch',
    'loadLineageGraph',
    'createThermalZone',
    'updateThermalZone',
    'recordManualTemperature',
    'refreshZoneSalinityCapability',
    'recordManualSalinity',
    'updateManualSalinity',
  ]) {
    const node = functionNode(name);
    assert.equal(
      node.getSourceFile(),
      ast,
      `Expected App-owned installation: ${name}`,
    );
    evaluate(node.getText());
  }
  for (const name of [
    'parsePositiveInteger',
    'incrementCountValue',
    'decrementCountValue',
    'buildMeasurementPayload',
    'saveMeasurement',
    'handleLoadLineageGraph',
  ]) {
    const node = functionNode(name);
    assert.equal(
      node.getSourceFile(),
      boxAst,
      `Expected BoxPage-owned installation: ${name}`,
    );
    evaluate(node.getText());
  }
  return {
    context,
    state,
    requests,
    queuedUpdates,
    evaluate,
    browser,
    switchOrganization() {
      context.organizationRequestGenerationRef.current += 1;
    },
    queueUpdates() {
      context.setData = (update) => queuedUpdates.push(update);
    },
  };
}
