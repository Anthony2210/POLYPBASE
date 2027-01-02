import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import ts from 'typescript';
import {
  appHarness,
  ast,
  functionNode,
  tick,
} from './app-operation-test-harness.mjs';
import { globalSelectorText } from './css-module-text.mjs';
import { pilotageHarness, searchBox } from './pilotage-test-harness.mjs';
import { resolveStyleValues } from './resolve-style-values.mjs';

const readSource = (relativePath) =>
  readFileSync(new URL(relativePath, import.meta.url), 'utf8');
const appSource = readSource('../src/App.tsx');
const pilotageSource = readSource('../src/components/PilotageView.tsx');
const suggestionSource = readSource('../src/components/SuggestionList.tsx');
const lookupSource = readSource('../src/utils/boxLookup.ts');
const createBoxSource = readSource('../src/components/CreateBoxPanel.tsx');
const readCss = (path) => globalSelectorText(readSource(path));
const pilotageCss = readCss('../src/components/PilotageView.module.css');
const headingCss = readCss('../src/App.module.css');
const resultCss = readCss('../src/components/BoxSearchResults.module.css');
const recentCss = readCss('../src/components/RecentAccessList.module.css');
const listCss = readCss('../src/components/LookupList.module.css');
const createBoxCss = globalSelectorText(
  readSource('../src/components/CreateBoxPanel.module.css'),
);
const layoutCss = readSource('../src/styles/layout.css');
const migratedCss = [
  pilotageCss,
  headingCss,
  resultCss,
  recentCss,
  listCss,
  createBoxCss,
  readCss('../src/components/SearchField.module.css'),
].join('\n');

function loadTypeScript(relativePath) {
  const source = readSource(relativePath);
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

const { isRouteRequestCurrent } = loadTypeScript('../src/utils/routeSafety.ts');

function scanAction(h) {
  return h.view.nodes.find(
    (node) => node.props?.className === 'phone-scan-action',
  );
}

test('route request guard rejects stale request and navigation generations', () => {
  assert.equal(isRouteRequestCurrent(2, 2, 5, 5), true);
  assert.equal(isRouteRequestCurrent(1, 2, 5, 5), false);
  assert.equal(isRouteRequestCurrent(2, 2, 4, 5), false);
});

test('idle and active search states switch recent content correctly', () => {
  assert.match(pilotageSource, /const hasSearch = Boolean\(search\.trim\(\)\)/);
  assert.match(
    pilotageSource,
    /const hasSuggestionQuery = hasBoxSearchSuggestionsQuery\(search\)/,
  );
  assert.match(
    pilotageSource,
    /\{\(?\s*!hasSuggestionQuery \|\| isPhoneLayout\)?\s*\?\s*\(\s*<RecentAccessList/s,
  );
  const h = pilotageHarness({ boxCollectionStatus: 'loading' });
  assert.ok(h.node('RecentAccessList'));
  h.view.setProps({ search: 'box' });
  assert.equal(h.node('RecentAccessList'), undefined);
  assert.equal(h.node('SearchField').props.progressLabel, 'loading');
});

test('zero results render explicit feedback and a clear action', () => {
  assert.match(
    suggestionSource,
    /<div className="search-empty-state" id=\{listId\} role="status">/,
  );
  assert.match(suggestionSource, /t\('searchNoResults'\)/);
  assert.match(suggestionSource, /t\('searchClear'\)/);
});

test('desktop and tablet show total results while rendering fifteen initially with load more', () => {
  assert.match(
    pilotageSource,
    /pageSize: getBoxSearchPageSize\(isPhoneLayout\)/,
  );
  assert.match(lookupSource, /return isPhoneLayout \? 5 : 15;/);

  assert.match(pilotageSource, /totalCount=\{filteredResults\.length\}/);
  assert.match(suggestionSource, /searchResultsShownOfTotal/);
  assert.match(suggestionSource, /searchShowMore/);
});

test('restored phone search shows its query and filtered suggestions immediately', () => {
  const boxes = [searchBox(1), { ...searchBox(2), status: 'inactive' }];
  const selected = [];
  const h = pilotageHarness({
    isPhoneLayout: true,
    search: ' box ',
    restoredSearchFilter: 'inactive',
    boxes,
    searchResults: boxes,
    onSelectSearchResult: (...args) => selected.push(args),
  });
  assert.equal(scanAction(h), undefined);
  assert.equal(h.node('SearchField').props.value, ' box ');
  const suggestions = h.node('SuggestionList');
  assert.deepEqual(
    Array.from(suggestions.props.boxes, (box) => box.id),
    [2],
  );
  suggestions.props.onSelectBox(2);
  assert.equal(selected[0][0], 2);
  assert.equal(selected[0][1].query, ' box ');
  assert.equal(selected[0][1].filter, 'inactive');
});

test('numeric box resolution is server-authoritative and guarded against route changes', () => {
  const openBoxSource = functionNode('openBox').getText(ast);
  assert.doesNotMatch(openBoxSource, /data\.boxes\.find/);
  assert.match(
    openBoxSource,
    /apiGet<BoxDetail>\(`\/api\/boxes\/\$\{boxId\}\//,
  );
  assert.match(openBoxSource, /boxId: detail\.id/);
  assert.match(
    appSource,
    /const navigationGeneration = navigationGenerationRef\.current/,
  );

  const syncSource = functionNode('syncRoute').getText(ast);
  assert.match(syncSource, /getInAppHistory\(\)\.sync/);
  assert.match(syncSource, /navigationGenerationRef\.current \+= 1;/);
  assert.match(
    syncSource,
    /setIsQrReaderOpen\(departure\?\.surface === 'qr'\)/,
  );
  assert.ok((appSource.match(/isRouteRequestCurrent\(/g) ?? []).length >= 3);
});

for (const traversal of ['push', 'popstate']) {
  test(`real routing invalidates a late box fallback after ${traversal}`, async () => {
    const h = appHarness();
    h.context.data = h.state.data;
    h.context.setIsBoxLoading = () => {};
    h.evaluate(functionNode('openBox').getText(ast));
    h.context.openZone(3);
    h.context.openBox(42, 'BOX-42');
    const generation = h.context.navigationGenerationRef.current;
    if (traversal === 'push') {
      h.context.navigateTo(
        { tab: 'zones', boxCode: null, boxId: null },
        '/zones',
      );
    } else {
      h.browser.travel(-1, h.context.syncRoute);
    }
    assert.ok(h.context.navigationGenerationRef.current > generation);
    const route = h.state.route;
    const data = h.state.data;
    h.requests[0].resolve({ id: 42, global_code: 'BOX-42' });
    await tick();
    assert.equal(h.state.route, route);
    assert.equal(h.state.data, data);
    assert.equal(h.browser.path, traversal === 'push' ? '/zones' : '/');
  });
}

test('desktop and tablet use one in-flow semantic result surface', () => {
  assert.equal((pilotageSource.match(/'box-search-results'/g) ?? []).length, 1);
  assert.doesNotMatch(
    pilotageSource,
    /desktop-suggestion-slot|tablet-search-panel/,
  );
  assert.match(
    pilotageSource,
    /className=\{`pilotage-search-surface \$\{resultStyles\.root\}`\}/,
  );
  assert.match(
    pilotageCss,
    /\.pilotage-search-surface\s*\{[^}]*display:\s*grid[^}]*gap:\s*0[^}]*border:\s*1px solid var\(--color-line-strong\)/s,
  );
  assert.match(
    resultCss,
    /\.pilotage-search-surface \.suggestion-panel\s*\{[^}]*border-top:\s*1px solid var\(--color-line\)/s,
  );
  assert.doesNotMatch(
    migratedCss,
    /\.suggestion-list\s*\{[^}]*overflow-y:\s*auto/s,
  );
  assert.match(
    pilotageSource,
    /clearLabel=\{t\('searchClear'\)\}[\s\S]*?variant="control-deck"/,
  );
  assert.match(
    suggestionSource,
    /<PolypbaseIcon name="chevron-right" size=\{17\}/,
  );
  assert.doesNotMatch(
    suggestionSource,
    /<span className="suggestion-chevron"[^>]*>›<\/span>/,
  );
  assert.doesNotMatch(migratedCss, /\.desktop-suggestion-slot/);
});

test('desktop and tablet create boxes from the shared page header and reused modal form', () => {
  assert.match(
    appSource,
    /<header\s+className=\{\s*activeTab === 'pilotage'\s*\?\s*`page-heading pilotage-page-heading \$\{styles\.root\}`/,
  );
  assert.match(
    appSource,
    /className="secondary-button button-icon-label pilotage-create-action"/,
  );
  assert.match(appSource, /onClick=\{\(\) => setIsCreateBoxOpen\(true\)\}/);
  assert.match(
    pilotageSource,
    /presentation=\{isPhoneLayout \? 'inline' : 'modal'\}/,
  );
  assert.match(
    createBoxSource,
    /className=\{`create-box-modal \$\{styles\.root\}`\}[\s\S]*?role="dialog"[\s\S]*?aria-modal="true"/,
  );
  assert.equal(
    (createBoxSource.match(/<form\s+className="create-box-form"/g) ?? [])
      .length,
    1,
  );
  assert.match(
    createBoxSource,
    /className="modal-close-button"\s+type="button"[^>]*onClick=\{\(\) => setOpen\(false\)\}/,
  );
  assert.match(createBoxSource, /onMouseDown=\{\(\) => setOpen\(false\)\}/);
  // The live identifier preview replaces the confirmation step; no strain is created from this form.
  assert.doesNotMatch(
    createBoxSource,
    /confirmAction|isConfirmationOpenRef|QuickStrainCreator|isQuickStrainOpen/,
  );
  assert.match(
    createBoxSource,
    /onSelectBox\(box\.id\);\s*if \(presentation === 'modal'\) \{[\s\S]*?requestAnimationFrame[\s\S]*?\[data-box-page-focus-target\]/,
  );
  assert.match(
    readSource('../src/components/BoxHeader.tsx'),
    /const titleProps = \{ 'data-box-page-focus-target': true, tabIndex: -1 \};[\s\S]*titleProps=\{titleProps\}/,
  );
  assert.match(
    readSource('../src/components/BoxPage.tsx'),
    /<BoxHeader[\s\S]*?code=\{box\.global_code\}/,
  );
});

test('landscape tablet result rows retain room for every operational column', () => {
  assert.match(
    resultCss,
    /\.pilotage-search-surface \.suggestion-row\s*\{\s*grid-template-columns:\s*minmax\(140px, 1\.1fr\) minmax\(150px, 1\.2fr\) minmax\(\s*140px,\s*1fr\s*\) minmax\(95px, 0?\.7fr\) 20px;/,
  );
});

test('Pilotage title and recent box codes keep the shared visual hierarchy', () => {
  assert.doesNotMatch(migratedCss, /\.pilotage-page-heading h1/);
  assert.match(
    headingCss,
    /\.pilotage-page-heading\s*\{[^}]*align-items:\s*baseline[^}]*justify-content:\s*space-between/s,
  );
  assert.match(
    recentCss,
    /\.recent-box-heading strong\s*\{[^}]*overflow:\s*visible[^}]*overflow-wrap:\s*anywhere[^}]*text-overflow:\s*clip[^}]*white-space:\s*normal/s,
  );
});

test('Pilotage heading reuses the shared page frame without a page-specific offset', () => {
  assert.doesNotMatch(migratedCss, /\.workspace:has\(\.pilotage-flow\)/);
  assert.doesNotMatch(
    migratedCss,
    /\.pilotage-page-heading\s*\{[^}]*(padding|margin)/s,
  );
  assert.match(layoutCss, /\.workspace\s*\{[^}]*padding:\s*var\(--space-8\)/s);
  assert.match(
    layoutCss,
    /\.page-heading,\s*\.workspace-page\s*\{[^}]*width:\s*min\(var\(--page-width\), 100%\)[^}]*margin-inline:\s*auto/s,
  );
});

test('desktop and tablet result rows show only the canonical box code and species', () => {
  const contextIndex = suggestionSource.indexOf(
    '<span className="suggestion-context">',
  );
  const identityIndex = suggestionSource.lastIndexOf(
    '<span className="suggestion-identity">',
    contextIndex,
  );
  assert.ok(contextIndex > identityIndex && identityIndex >= 0);
  const desktopBranch = suggestionSource.slice(
    identityIndex,
    suggestionSource.indexOf(
      '<span className="suggestion-reading">',
      contextIndex,
    ),
  );
  assert.doesNotMatch(
    desktopBranch,
    /box\.local_code|box\.box_number|strain\.code/,
  );
  assert.match(desktopBranch, /<strong>\{box\.global_code\}<\/strong>/);
  assert.match(
    desktopBranch,
    /<strong>\{box\.species\.scientific_name\}<\/strong>/,
  );
  assert.doesNotMatch(
    migratedCss,
    /\.suggestion-identity, \.suggestion-context\) small/,
  );
});

test('Pilotage retains the shared page frame and the phone workflow branch', () => {
  assert.match(
    layoutCss,
    /\.page-heading,\s*\.workspace-page\s*\{[^}]*width:\s*min\(var\(--page-width\), 100%\)/s,
  );
  assert.match(
    pilotageSource,
    /className=\{`phone-lookup-panel is-\$\{tabletLookupMode\}-mode`\}/,
  );
  assert.match(
    pilotageSource,
    /className="phone-scan-action"[\s\S]*?onClick=\{onOpenQrReader\}/,
  );
  assert.match(
    pilotageCss,
    /@media \(max-width: 759px\), \(max-width: 900px\) and \(orientation: portrait\)/,
  );
  assert.match(
    createBoxSource,
    /presentation === 'inline' \? \(\s*<button\s*className="create-box-toggle"/s,
  );
  assert.match(
    createBoxCss,
    /\.create-box-panel:not\(\.is-modal\):has\(\.create-box-form\)\s*\{[^}]*position:\s*fixed/s,
  );
  assert.match(
    resolveStyleValues(createBoxCss, (name) => name === '--radius-circle'),
    /\.create-box-toggle > span\s*\{[^}]*border-radius:\s*50%/s,
  );
});

for (const isPhoneLayout of [false, true]) {
  const device = isPhoneLayout ? 'phone' : 'desktop/tablet';
  test(`actual ${device} module limits results and preserves total/count and recent semantics`, () => {
    const boxes = Array.from({ length: 20 }, (_, i) => searchBox(i + 1));
    const recentBoxes = [{ id: 99 }];
    const h = pilotageHarness({
      // Avoid collisions between explicit JSX keys and sibling indexes in the harness.
      activeOrganizationId: 7,
      isPhoneLayout,
      search: 'box',
      searchResults: [searchBox(21, 'inactive'), ...boxes],
      recentBoxes,
    });
    h.manual();
    const results = h.node('SuggestionList').props;
    assert.deepEqual(
      Array.from(results.boxes, (box) => box.id),
      boxes.slice(0, isPhoneLayout ? 5 : 15).map((box) => box.id),
    );
    assert.equal(results.totalCount, 20);
    assert.equal(results.isPhoneLayout, isPhoneLayout);
    assert.equal(Boolean(h.node('RecentAccessList')), isPhoneLayout);
    h.view.setProps({ search: '   ' });
    assert.equal(h.node('SuggestionList'), undefined);
    assert.equal(h.node('RecentAccessList').props.boxes, recentBoxes);
    assert.equal(h.node('SearchField').props.expanded, false);
    h.node('RecentAccessList').props.onSelectBox(99);
    assert.deepEqual(h.selected, [99]);
  });

  test(`actual ${device} keyboard wraps, resets, clears and scrolls semantic row ids`, () => {
    const h = pilotageHarness({
      isPhoneLayout,
      search: 'box',
      searchResults: [searchBox(1), searchBox(2), searchBox(3)],
    });
    h.manual();
    const prefix = isPhoneLayout ? 'box-suggestion' : 'box-search-result';
    const focus = h.env.document.activeElement;
    assert.equal(
      h.node('SearchField').props.controls,
      isPhoneLayout ? 'box-suggestions' : 'box-search-results',
    );
    assert.equal(h.key('ArrowUp').defaultPrevented, true);
    assert.equal(h.node('SearchField').props.activeDescendant, `${prefix}-3`);
    assert.equal(h.key('ArrowDown').defaultPrevented, true);
    assert.equal(h.node('SuggestionList').props.selectedBoxId, 1);
    h.key('ArrowDown');
    assert.equal(h.node('SuggestionList').props.selectedBoxId, 2);
    assert.deepEqual(
      h.scrolled.map((row) => row.id),
      [`${prefix}-3`, `${prefix}-1`, `${prefix}-2`],
    );
    for (const row of h.scrolled) {
      assert.equal(row.options.block, 'nearest');
      assert.equal(row.options.inline, 'nearest');
    }
    assert.equal(h.env.document.activeElement, focus);
    assert.deepEqual(h.selected, []);
    h.node('SearchField').props.onSubmit();
    assert.deepEqual(h.selected, [2]);
    h.node('SearchField').props.onChange('new');
    h.view.setProps({ search: 'new' });
    assert.deepEqual(h.searched, ['new']);
    assert.equal(h.node('SuggestionList').props.selectedBoxId, 1);
    h.key('ArrowDown');
    assert.equal(h.key('Escape').defaultPrevented, true);
    assert.deepEqual(h.searched, ['new', '']);
    h.view.setProps({ search: '' });
    assert.equal(h.key('ArrowDown').defaultPrevented, false);
    assert.equal(h.key('ArrowUp').defaultPrevented, false);
    assert.equal(h.node('SearchField').props.activeDescendant, undefined);
  });

  test(`actual ${device} module retains loader, collection status and retry callbacks`, () => {
    const h = pilotageHarness({
      isPhoneLayout,
      isLoading: true,
      search: 'box',
    });
    assert.equal(h.node('PageLoader').props.variant, 'pilotage');
    assert.equal(h.node('PageLoader').props.label, 'pilotageTitle');
    assert.equal(h.node('SearchField'), undefined);
    assert.equal(h.node('RecentAccessList'), undefined);
    h.view.setProps({ isLoading: false });
    h.manual();
    for (const status of ['idle', 'loading', 'error']) {
      h.view.setProps({ boxCollectionStatus: status });
      assert.equal(h.node('SuggestionList'), undefined);
      if (status === 'error') h.node('BoxSearchStatus').props.onRetry();
      else assert.equal(h.node('SearchField').props.progressLabel, 'loading');
    }
    assert.equal(h.retries, 1);
    h.view.setProps({ boxCollectionStatus: 'ready' });
    assert.equal(h.node('BoxSearchStatus'), undefined);
    assert.equal(h.node('SuggestionList').props.boxes.length, 0);
    h.node('SuggestionList').props.onClear();
    assert.deepEqual(h.searched, ['']);
  });
}

for (const isPhoneLayout of [false, true]) {
  test(`partial rows retain keyboard identity when a later match outranks them (phone=${isPhoneLayout})`, () => {
    const first = searchBox(12);
    const late = searchBox(1);
    const h = pilotageHarness({
      isPhoneLayout,
      search: 'BOX-1',
      searchResults: [first],
      boxCollectionStatus: 'loading',
    });
    h.manual();
    assert.deepEqual(
      Array.from(h.node('SuggestionList').props.boxes, (box) => box.id),
      [12],
    );
    assert.equal(h.node('SuggestionList').props.selectedBoxId, null);
    h.key('ArrowDown');
    h.view.setProps({
      searchResults: [late, first],
      boxCollectionStatus: 'ready',
    });
    assert.deepEqual(
      Array.from(h.node('SuggestionList').props.boxes, (box) => box.id),
      [1, 12],
    );
    assert.equal(h.node('SuggestionList').props.selectedBoxId, 12);
    h.node('SearchField').props.onSubmit();
    assert.deepEqual(h.selected, [12]);
  });

  test(`early exact Enter never opens a partial prefix match (phone=${isPhoneLayout})`, () => {
    const h = pilotageHarness({
      isPhoneLayout,
      search: 'BOX-1',
      searchResults: [searchBox(12)],
      boxCollectionStatus: 'loading',
    });
    h.manual();
    h.node('SearchField').props.onSubmit();
    h.view.flush();
    assert.deepEqual(h.selected, []);
    h.view.setProps({ searchResults: [searchBox(1), searchBox(12)] });
    assert.deepEqual(h.selected, [1]);
    assert.deepEqual(h.resolved, [], 'no scan resolver or unfiltered fallback');
  });

  test(`typed search applies status before the cap and resets keyboard selection (phone=${isPhoneLayout})`, () => {
    const h = pilotageHarness({
      isPhoneLayout,
      search: 'box-42',
      searchResults: [searchBox(42, 'inactive'), searchBox(420, 'inactive')],
      boxCollectionStatus: 'loading',
    });
    h.manual();
    assert.equal(h.node('BoxSearchFilterControl').props.value, 'active');
    h.node('SearchField').props.onSubmit();
    assert.deepEqual(
      h.resolved,
      [],
      'typed Enter must not bypass the filter through the scan resolver',
    );
    assert.deepEqual(h.selected, []);

    h.view.setProps({ boxCollectionStatus: 'ready' });
    assert.equal(
      h.node('SuggestionList').props.emptyMessage,
      'searchNoFilteredResults',
    );
    h.node('SearchField').props.onSubmit();
    assert.deepEqual(h.selected, []);
    h.node('BoxSearchFilterControl').props.onChange('inactive');
    h.view.flush();
    h.key('ArrowDown');
    h.node('SearchField').props.onSubmit();
    assert.deepEqual(h.selected, [420]);
    h.node('BoxSearchFilterControl').props.onChange('all');
    h.view.flush();
    assert.equal(h.node('SuggestionList').props.selectedBoxId, 42);
    h.node('SearchField').props.onSubmit();
    assert.deepEqual(h.selected, [420, 42]);
  });
}

test('desktop/tablet Home renders recent access before Today and forwards navigation', () => {
  const h = pilotageHarness({
    activeOrganizationId: 7,
    recentBoxes: [searchBox(1)],
    onOpenBoxByCode() {},
    onOpenZone() {},
  });
  const Today = h.env.load('../src/components/PilotageToday.tsx').default;
  const recent = h.node('RecentAccessList');
  const today = h.node(Today);
  assert.ok(recent);
  assert.ok(today);
  assert.ok(h.nodes.indexOf(recent) < h.nodes.indexOf(today));
  assert.equal(today.props.activeOrganizationId, h.props.activeOrganizationId);
  assert.equal(today.props.onOpenBox, h.props.onSelectBox);
  assert.equal(today.props.onOpenBoxByCode, h.props.onOpenBoxByCode);
  assert.equal(today.props.onOpenZone, h.props.onOpenZone);
  assert.equal(typeof today.props.onOpenPersonalJournal, 'function');

  h.view.setProps({ activeOrganizationId: null });
  assert.equal(h.node(Today), undefined);
});

test('actual phone module switches QR/manual mode without mounting Today', () => {
  const boxes = [searchBox(1)];
  const h = pilotageHarness({
    isPhoneLayout: true,
    search: 'box',
    boxes,
    searchResults: boxes,
  });
  const Today = h.env.load('../src/components/PilotageToday.tsx').default;
  // The QR code tab is a clear button that opens the full-screen reader.
  const scanner = scanAction(h);
  assert.ok(scanner);
  assert.equal(h.node(Today), undefined);
  assert.equal(h.node('SearchField'), undefined);
  assert.equal(h.node('SuggestionList'), undefined);
  assert.ok(h.node('RecentAccessList'));
  scanner.props.onClick();
  assert.deepEqual(h.readerOpens, [true]);
  assert.deepEqual(h.selected, []);
  h.manual();
  assert.equal(scanAction(h), undefined);
  assert.ok(h.node('SearchField'));
  assert.ok(h.node('SuggestionList'));
  assert.ok(h.node('RecentAccessList'));
  assert.equal(h.node(Today), undefined);
  h.view.setProps({ search: '' });
  assert.ok(h.node('RecentAccessList'));
  assert.equal(h.node(Today), undefined);
  h.view.click(
    h.nodes.find(
      (node) => node.props.role === 'tab' && node.props.children === 'qrCode',
    ),
  );
  assert.ok(scanAction(h));
  assert.equal(h.node('SearchField'), undefined);
});

test('actual create permission retains active-membership and superuser semantics', () => {
  const profile = {
    is_superuser: false,
    active_organization: { id: 1 },
    memberships: [{ organization: { id: 2 }, role: 'admin' }],
  };
  const cases = [
    [null, false],
    [profile, false],
    [{ ...profile, active_organization: null }, false],
    [{ ...profile, is_superuser: true, active_organization: null }, true],
    ...['admin', 'lab_technician', 'viewer'].map((role) => [
      {
        ...profile,
        memberships: [
          ...profile.memberships,
          { organization: { id: 1 }, role },
        ],
      },
      role !== 'viewer',
    ]),
  ];
  for (const [candidate, expected] of cases) {
    const h = pilotageHarness({ profile: candidate });
    const { userCanCreateBoxes } = h.env.load(
      '../src/utils/profilePermissions.ts',
    );
    assert.equal(userCanCreateBoxes(candidate), expected);
    const panel = h.nodes.find(
      (node) =>
        node.type ===
        h.env.load('../src/components/CreateBoxPanel.tsx').default,
    );
    assert.equal(Boolean(panel), expected);
  }
});

for (const isPhoneLayout of [false, true])
  test(`actual create panel forwards readiness and callbacks for phone=${isPhoneLayout}`, () => {
    const h = pilotageHarness({
      isPhoneLayout,
      activeOrganizationId: 7,
      isCreateBoxOpen: true,
      isOptionsLoading: true,
      boxCollectionStatus: 'loading',
      profile: { is_superuser: true },
    });
    const panel = () =>
      h.nodes.find(
        (node) =>
          node.type ===
          h.env.load('../src/components/CreateBoxPanel.tsx').default,
      );
    assert.equal(panel().key, 'none:7');
    assert.equal(
      panel().props.presentation,
      isPhoneLayout ? 'inline' : 'modal',
    );
    assert.equal(panel().props.isOpen, isPhoneLayout ? undefined : true);
    assert.equal(
      panel().props.onOpenChange,
      isPhoneLayout ? undefined : h.props.onCreateBoxOpenChange,
    );
    assert.equal(panel().props.isBoxCollectionReady, undefined);
    assert.equal(panel().props.onRequestBoxCollection, undefined);
    assert.equal(panel().props.boxes, undefined);
    for (const prop of [
      'exportOptions',
      'isOptionsLoading',
      'profile',
      't',
      'onCreateBox',
      'onResolveBoxCreation',
      'isOperationCurrent',
      'onRequestOptions',
      'onSelectBox',
    ]) {
      assert.equal(panel().props[prop], h.props[prop], prop);
    }
    for (const prop of ['confirmAction', 'onManageSpeciesCodes'])
      assert.equal(panel().props[prop], undefined, prop);
    h.view.setProps({ boxCollectionStatus: 'ready' });
    assert.equal(panel().props.isBoxCollectionReady, undefined);
  });

test('App imports the actual default module once and wires Pilotage props', () => {
  const imports = ast.statements.filter(
    (node) =>
      ts.isImportDeclaration(node) &&
      node.moduleSpecifier.text === './components/PilotageView',
  );
  assert.equal(imports.length, 1);
  assert.equal(imports[0].importClause.name.text, 'PilotageView');
  assert.doesNotMatch(
    appSource,
    /function PilotageView\(|function userCanCreateBoxes\(|const (?:PHONE_RESULT_LIMIT|PILOTAGE_RESULT_LIMIT)\s*=/,
  );
  const elements = [];
  function visit(node) {
    if (
      ts.isJsxSelfClosingElement(node) &&
      node.tagName.getText(ast) === 'PilotageView'
    )
      elements.push(node);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.equal(elements.length, 1);

  const h = pilotageHarness();
  const PilotageView = h.env.load('../src/components/PilotageView.tsx').default;
  const names = [
    'activeOrganizationId',
    'requestBoxCollection',
    'requestBoxCollectionRetry',
    'findBoxIdByCode',
    'isLoading',
    'isCreateBoxOpen',
    'isPhoneLayout',
    'isExportOptionsLoading',
    'defaultBoxSearchFilter',
    'search',
    'filteredBoxes',
    'recentBoxes',
    'pendingRecentBoxCount',
    'zones',
    'createBox',
    'resolveBoxCreation',
    'setIsCreateBoxOpen',
    'setSearch',
    'openBox',
    'openBoxByCode',
    'openZone',
    'openTab',
    't',
  ];
  const bindings = Object.fromEntries(names.map((name) => [name, { name }]));
  const zones = [];
  const calls = [];
  Object.assign(bindings, {
    PilotageView,
    zones,
    restoredSearch: { surface: 'pilotage', filter: 'inactive' },
    data: { boxes: [], exportOptions: {}, profile: {}, zones },
    boxCollection: { status: 'ready' },
    operationGeneration: 7,
    organizationRequestGenerationRef: { current: 7 },
    isDesktopApp: true,
    setIsCreateBoxOpen: (value) => calls.push(['open', value]),
    openAdminSection: (value) => calls.push(['admin', value]),
    openTab: (value) => calls.push(['tab', value]),
    setExportOptionsRequested: (value) => calls.push(['options', value]),
    React: { createElement: (type, props) => ({ type, props }) },
  });
  const context = vm.createContext(bindings);
  vm.runInContext(
    ts.transpileModule(`const result = (${elements[0].getText(ast)});`, {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
      },
    }).outputText,
    context,
  );
  const result = vm.runInContext('result', context);
  assert.equal(result.type, PilotageView);
  assert.equal(result.props.restoredSearchFilter, 'inactive');
  const mapping = {
    activeOrganizationId: 'activeOrganizationId',
    onRequestBoxCollection: 'requestBoxCollection',
    onRetryBoxCollection: 'requestBoxCollectionRetry',
    isLoading: 'isLoading',
    isCreateBoxOpen: 'isCreateBoxOpen',
    isPhoneLayout: 'isPhoneLayout',
    isOptionsLoading: 'isExportOptionsLoading',
    defaultSearchFilter: 'defaultBoxSearchFilter',
    search: 'search',
    searchResults: 'filteredBoxes',
    recentBoxes: 'recentBoxes',
    pendingRecentBoxCount: 'pendingRecentBoxCount',
    zones: 'zones',
    onCreateBox: 'createBox',
    onResolveBoxCreation: 'resolveBoxCreation',
    onCreateBoxOpenChange: 'setIsCreateBoxOpen',
    onSearch: 'setSearch',
    onSelectBox: 'openBox',
    onOpenBoxByCode: 'openBoxByCode',
    onOpenZone: 'openZone',
    t: 't',
  };
  for (const [prop, binding] of Object.entries(mapping))
    assert.equal(result.props[prop], bindings[binding], prop);
  assert.equal(Object.hasOwn(result.props, 'boxes'), false);
  assert.equal(typeof result.props.onOpenQrReader, 'function');
  for (const prop of ['exportOptions', 'profile'])
    assert.equal(result.props[prop], bindings.data[prop], prop);
  assert.equal(result.props.boxCollectionStatus, 'ready');
  assert.equal(result.props.isOperationCurrent(), true);
  bindings.organizationRequestGenerationRef.current++;
  assert.equal(result.props.isOperationCurrent(), false);
  result.props.onRequestOptions();
  assert.equal(typeof result.props.onOpenOverview, 'function');
  result.props.onOpenOverview();
  assert.deepEqual(calls, [
    ['options', true],
    ['tab', 'overview'],
  ]);
  for (const prop of ['confirmAction', 'onManageSpeciesCodes'])
    assert.equal(result.props[prop], undefined, prop);
});
