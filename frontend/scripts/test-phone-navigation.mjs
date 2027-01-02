import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

import * as React from 'react';
import ts from 'typescript';
import {
  boxAst as ast,
  createHistoryFixture,
  deferred,
  functionNode,
  tick,
} from './app-operation-test-harness.mjs';
import {
  elements,
  hookRuntime,
  moduleLoader,
  read,
} from './sharing-test-harness.mjs';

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

test('phone menu omits Move for inactive boxes and gates Subculture to active boxes', () => {
  for (const path of [
    '../components/BoxPage.module.css',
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
    /\{isPhone && actions\.length > 0 \? \(\s*<RowActionMenu\s+actions=\{actions\}\s+onAction=\{onAction\}\s+ariaLabel=\{`\$\{t\('boxInventoryActions'\)\} \$\{code\}`\}/,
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
      canEditDetails: false,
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
          : [],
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
          : [],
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
});

const sessionUrl = '/api/auth/session/';
const profileUrl = '/api/profile/';
const photoUrl = '/api/profile/photo/';
const boxCollectionUrl = '/api/boxes/?limit=100';
const zonesUrl = '/api/thermal-zones/?limit=80';
const dashboardUrl = '/api/dashboard/';
const scopedUrls = [zonesUrl, dashboardUrl];

function navigationFixture(
  path,
  {
    device = 'desktop',
    role = 'admin',
    otherRole = 'admin',
    superuser = false,
    adminOrganizationIds,
    preferredOrganizationId = 1,
  } = {},
) {
  const browser = createHistoryFixture(path);
  const requests = [];
  const runtime = hookRuntime();
  const entryRuntime = hookRuntime();
  const organization = { id: 1, name: 'Test aquarium' };
  const otherOrganization = { id: 2, name: 'Other test aquarium' };
  const organizations = [organization, otherOrganization];
  const memberships = superuser
    ? []
    : [
        { role, organization },
        { role: otherRole, organization: otherOrganization },
      ];
  const profile = {
    id: 1,
    username: 'test-member',
    first_name: 'Test',
    last_name: 'Member',
    email: 'member@example.test',
    interface_language: 'en',
    available_languages: [{ code: 'en', label: 'English' }],
    active_organization: organization,
    is_superuser: superuser,
    organizations,
    memberships,
    admin_organization_ids:
      adminOrganizationIds ??
      (superuser
        ? organizations.map(({ id }) => id)
        : memberships
            .filter((membership) => membership.role === 'admin')
            .map((membership) => membership.organization.id)),
  };
  const responses = {
    [sessionUrl]: { detail: 'CSRF cookie set' },
    [profileUrl]: profile,
    [photoUrl]: { url: null },
    [boxCollectionUrl]: { count: 0, results: [], next: null },
    [zonesUrl]: { results: [], next: null },
    [dashboardUrl]: { recent_accesses: [] },
  };
  const heldResponses = new Map();
  function holdResponse(url) {
    const response = deferred();
    heldResponses.set(url, response);
    return () => {
      heldResponses.delete(url);
      response.resolve(responses[url]);
    };
  }
  const scopedRequests = [];
  let organizationContext = null;
  const popstateListeners = new Set();
  const window = {
    location: browser.location,
    history: browser.history,
    navigator: { language: 'en' },
    setInterval() {
      return 1;
    },
    clearInterval() {},
    addEventListener(type, listener) {
      if (type === 'popstate') popstateListeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'popstate') popstateListeners.delete(listener);
    },
  };
  const hooks = {
    'src/hooks/useIsDesktopApp.ts': {
      useIsDesktopApp: () => device === 'desktop',
    },
    'src/hooks/useIsTabletLayout.ts': {
      useIsTabletLayout: () => device === 'tablet',
    },
    'src/hooks/useIsPhoneLayout.ts': {
      useIsPhoneLayout: () => device === 'phone',
    },
    'src/hooks/useRecentBoxLimit.ts': { useRecentBoxLimit: () => 5 },
  };
  const globals = {
    window,
    document: {
      documentElement: {},
      addEventListener() {},
      removeEventListener() {},
    },
  };
  const loadWith = (componentRuntime) =>
    moduleLoader(
      {
        ...hooks,
        react: { ...React, ...componentRuntime.hooks },
        'src/api/client.ts': {
          ApiError: class extends Error {},
          getStoredActiveOrganizationId: () => preferredOrganizationId,
          setActiveOrganizationContext(id) {
            organizationContext = id;
          },
          async apiGet(url) {
            requests.push(url);
            if (scopedUrls.includes(url))
              scopedRequests.push([organizationContext, url]);
            assert.ok(
              Object.hasOwn(responses, url),
              `Unexpected request: ${url}`,
            );
            return heldResponses.get(url)?.promise ?? responses[url];
          },
        },
      },
      globals,
      (file) =>
        file.endsWith('.css.ts')
          ? 'export default new Proxy({}, { get: (_, name) => name });'
          : read(file),
    );
  const load = loadWith(runtime);
  const renderWorkspace = () => {
    const tree = render();
    runtime.commit();
    return tree;
  };
  const loadEntry = moduleLoader(
    {
      ...hooks,
      react: { ...React, ...entryRuntime.hooks, lazy: () => renderWorkspace },
    },
    globals,
    (file) =>
      file.endsWith('.css.ts')
        ? 'export default new Proxy({}, { get: (_, name) => name });'
        : read(file),
  );
  const render = () => runtime.render(load('src/App.tsx').default);
  return {
    browser,
    requests,
    scopedRequests,
    holdResponse,
    holdScopedResponses() {
      const releases = scopedUrls.map(holdResponse);
      return () => {
        for (const release of releases) release();
      };
    },
    load,
    renderComponent(file, props) {
      const componentRuntime = hookRuntime();
      const Component = loadWith(componentRuntime)(file).default;
      return componentRuntime.render(() => Component(props));
    },
    render,
    runtime,
    renderWorkspace,
    entryRuntime,
    travel(delta) {
      browser.travel(delta, () => {
        for (const listener of popstateListeners) listener();
      });
    },
    renderEntry({ mountWorkspace = true } = {}) {
      const tree = entryRuntime.render(loadEntry('src/AppEntry.tsx').default);
      if (
        mountWorkspace &&
        elements(tree, (node) => node.type === renderWorkspace).length
      )
        renderWorkspace();
      return tree;
    },
    async boot() {
      render();
      runtime.commit();
      await tick();
      const tree = render();
      runtime.commit();
      return tree;
    },
  };
}

// App renders the hook-free SidebarNavigation component; expand it in place.
const mainNavigation = (tree) =>
  elements(
    [
      tree,
      ...elements(
        tree,
        (node) =>
          typeof node.type === 'function' &&
          node.type.name === 'SidebarNavigation',
      ).map((node) => node.type(node.props)),
    ],
    (node) =>
      node.type === 'nav' && node.props['aria-label'] === 'Main navigation',
  )[0];

function visibleText(node) {
  if (typeof node === 'string') return node;
  if (Array.isArray(node)) return node.map(visibleText).join('');
  return node?.props && !node.props['aria-hidden']
    ? visibleText(node.props.children)
    : '';
}

const namedControl = (tree, name) =>
  elements(
    tree,
    (node) =>
      ['button', 'a'].includes(node.type) &&
      (node.props['aria-label'] ?? visibleText(node.props.children)) === name,
  );

const sectionLinks = [
  ['Team', '/administration/team'],
  ['Inventory', '/administration/box-inventory'],
  ['Species', '/administration/species'],
  ['Locations', '/administration/laboratory'],
  ['Sending and receiving', '/administration/transfers'],
  ['History', '/administration/history'],
  ['Institution settings', '/administration/settings'],
];

test('desktop administrators can open Administration in primary navigation', async (t) => {
  const app = navigationFixture('/');
  t.after(() => app.runtime.unmount());
  const home = await app.boot();
  const admin = namedControl(mainNavigation(home), 'Administration');
  assert.equal(
    admin.length,
    1,
    'one Administration control in primary navigation',
  );
  admin[0].props.onClick();
  assert.equal(app.browser.path, '/administration/team');
});

test('desktop administrators can still reach Profile without an Administration shortcut', async (t) => {
  const app = navigationFixture('/');
  t.after(() => app.runtime.unmount());
  const account = namedControl(mainNavigation(await app.boot()), 'Profile');
  assert.equal(account.length, 1);
  account[0].props.onClick();
  assert.equal(app.browser.path, '/profile');

  const ProfileView = app.load('src/components/ProfileView.tsx').default;
  const [profilePage] = elements(
    app.render(),
    (node) => node.type === ProfileView,
  );
  assert.ok(profilePage, 'Profile is rendered from primary navigation');
  const profileTree = app.renderComponent(
    'src/components/ProfileView.tsx',
    profilePage.props,
  );
  assert.equal(namedControl(profileTree, 'Open admin panel').length, 0);
  assert.equal(namedControl(profileTree, 'Administration').length, 0);
  assert.equal(
    elements(
      profileTree,
      (node) =>
        node.type === 'a' && node.props.href?.startsWith('/administration'),
    ).length,
    0,
  );
  assert.equal(
    elements(
      profileTree,
      (node) => node.type === 'h2' && node.props.children === 'Test MEMBER',
    ).length,
    1,
  );
});

test('Administration exposes ordered section anchors and marks only the current page', async (t) => {
  const app = navigationFixture('/administration');
  t.after(() => app.runtime.unmount());
  await app.boot();
  const AdminView = app.load('src/components/AdminView.tsx').default;
  function links(currentIndex) {
    const [page] = elements(
      app.render(),
      (node) => node.props?.activeSection != null,
    );
    assert.ok(page, 'Administration section is rendered');
    const tree = AdminView(page.props);
    const [sectionNavigation] = elements(
      tree,
      (node) =>
        typeof node.type === 'function' && node.props.activeSection != null,
    );
    const navigationTree = sectionNavigation
      ? sectionNavigation.type(sectionNavigation.props)
      : tree;
    const [nav] = elements(navigationTree, (node) => node.type === 'nav');
    assert.ok(nav, 'section links are in a navigation landmark');
    const anchors = elements(nav, (node) => node.type === 'a');
    assert.deepEqual(
      anchors.map(({ props }) => [visibleText(props.children), props.href]),
      sectionLinks,
    );
    assert.equal(
      elements(nav, (node) => ['tab', 'tablist'].includes(node.props.role))
        .length,
      0,
    );
    assert.deepEqual(
      anchors.map(({ props }) => props['aria-current']),
      sectionLinks.map((_, index) =>
        index === currentIndex ? 'page' : undefined,
      ),
    );
    return anchors;
  }
  const inventory = links(0)[1];
  let prevented = false;
  inventory.props.onClick({
    button: 0,
    currentTarget: {
      href: new URL(inventory.props.href, app.browser.location.origin).href,
    },
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true, 'An ordinary click stays in the app history');
  assert.equal(app.browser.path, '/administration/box-inventory');
  links(1);
  app.travel(-1);
  assert.equal(app.browser.path, '/administration');
  links(0);
  app.travel(1);
  assert.equal(app.browser.path, '/administration/box-inventory');
  links(1);
});

test('desktop users without admin access in the active institution cannot open Administration', async (t) => {
  const app = navigationFixture('/administration/species', { role: 'viewer' });
  t.after(() => app.runtime.unmount());
  await app.boot();
  assert.equal(app.browser.path, '/');
  assert.equal(app.browser.pushCalls, 0);
  const nav = mainNavigation(app.render());
  assert.ok(nav);
  assert.equal(namedControl(nav, 'Administration').length, 0);
  assert.equal(namedControl(nav, 'Profile').length, 1);
  assert.deepEqual(app.requests, [
    sessionUrl,
    profileUrl,
    ...scopedUrls,
    photoUrl,
  ]);
});

function administrationCount(tree) {
  const nav = mainNavigation(tree);
  return nav ? namedControl(nav, 'Administration').length : null;
}

for (const role of ['admin', 'viewer', 'lab_technician', 'superuser']) {
  test(`desktop ${role}: first primary navigation uses the profile while scoped data is pending`, async (t) => {
    const app = navigationFixture('/', {
      role,
      superuser: role === 'superuser',
    });
    t.after(() => app.runtime.unmount());
    const releaseProfile = app.holdResponse(profileUrl);
    const releaseScoped = app.holdScopedResponses();
    const expectedAdministration = ['admin', 'superuser'].includes(role)
      ? 1
      : 0;

    const firstRender = app.renderWorkspace();
    await tick();
    const afterSession = app.renderWorkspace();
    assert.deepEqual(app.requests, [sessionUrl, profileUrl]);

    releaseProfile();
    await tick();
    const afterProfile = app.renderWorkspace();
    assert.deepEqual(
      app.scopedRequests,
      scopedUrls.map((url) => [1, url]),
    );
    releaseScoped();
    await tick();
    const afterScoped = app.renderWorkspace();
    assert.deepEqual(
      {
        menuBeforeProfile: Boolean(mainNavigation(firstRender)),
        menuAfterCsrf: Boolean(mainNavigation(afterSession)),
        administrationInFirstMenu: administrationCount(afterProfile),
        administrationAfterScopedData: administrationCount(afterScoped),
      },
      {
        menuBeforeProfile: false,
        menuAfterCsrf: false,
        administrationInFirstMenu: expectedAdministration,
        administrationAfterScopedData: expectedAdministration,
      },
    );
  });
}

function administrationUi(tree) {
  return elements(
    tree,
    (node) =>
      node.props?.activeSection != null ||
      (node.type === 'h1' &&
        visibleText(node.props.children) === 'Administration'),
  ).length;
}

for (const role of ['viewer', 'lab_technician']) {
  for (const path of [
    '/administration',
    '/administration/species?source=bookmark#catalogue',
    '/administration/species-strains/historical/7/',
    '/administration/unknown',
  ]) {
    test(`desktop ${role}: ${path} redirects silently as soon as the profile commits`, async (t) => {
      const app = navigationFixture(path, { role });
      t.after(() => app.runtime.unmount());
      const releaseProfile = app.holdResponse(profileUrl);
      app.holdScopedResponses();

      const firstRender = app.renderWorkspace();
      await tick();
      const afterSession = app.renderWorkspace();
      const pathWhileWaiting = app.browser.path;

      releaseProfile();
      await tick();
      const profileCommit = app.renderWorkspace();
      const pathAfterProfileCommit = app.browser.path;
      const afterRedirect = app.renderWorkspace();
      const ErrorNotice = app.load(
        'src/components/ApplicationErrorNotice.tsx',
      ).default;

      assert.deepEqual(app.requests, [
        sessionUrl,
        profileUrl,
        ...scopedUrls,
        photoUrl,
      ]);
      assert.deepEqual(
        {
          pathWhileWaiting,
          pathAfterProfileCommit,
          historyPushes: app.browser.pushCalls,
          administrationUi: [
            firstRender,
            afterSession,
            profileCommit,
            afterRedirect,
          ].map(administrationUi),
          notices: [
            firstRender,
            afterSession,
            profileCommit,
            afterRedirect,
          ].map(
            (tree) =>
              elements(
                tree,
                (node) =>
                  node.type === ErrorNotice || node.props.role === 'alert',
              ).length,
          ),
          administrationInMenu: administrationCount(afterRedirect),
        },
        {
          pathWhileWaiting: path,
          pathAfterProfileCommit: '/',
          historyPushes: 0,
          administrationUi: [0, 0, 0, 0],
          notices: [0, 0, 0, 0],
          administrationInMenu: 0,
        },
      );
    });
  }
}

test('desktop viewer with no admin institution is redirected before choosing an institution', async (t) => {
  const app = navigationFixture('/administration', {
    role: 'viewer',
    otherRole: 'lab_technician',
    preferredOrganizationId: null,
  });
  t.after(() => app.runtime.unmount());
  app.renderWorkspace();
  await tick();
  assert.equal(app.renderWorkspace(), null);
  assert.equal(app.browser.path, '/');
  assert.deepEqual(app.requests, [sessionUrl, profileUrl, photoUrl]);
});

test('desktop superuser is denied outside the server-provided administration scope', async (t) => {
  const app = navigationFixture('/administration', {
    superuser: true,
    adminOrganizationIds: [2],
  });
  t.after(() => app.runtime.unmount());
  const firstRender = app.renderWorkspace();
  assert.equal(administrationUi(firstRender), 0);
  assert.equal(administrationCount(firstRender), null);
  await tick();
  assert.equal(administrationUi(app.renderWorkspace()), 0);
  assert.equal(app.browser.path, '/');
  assert.equal(administrationCount(app.renderWorkspace()), 0);
});

test('desktop organization navigation updates Administration immediately in both directions', async (t) => {
  const app = navigationFixture('/', { otherRole: 'viewer' });
  t.after(() => app.runtime.unmount());
  const home = await app.boot();
  assert.equal(administrationCount(home), 1);
  app.holdScopedResponses();

  function selectOrganization(tree, name) {
    const [switcher] = elements(
      tree,
      (node) =>
        node.type === 'button' && node.props['aria-haspopup'] === 'menu',
    );
    assert.ok(switcher, 'institution switcher is available');
    switcher.props.onClick();
    const [option] = elements(
      app.renderWorkspace(),
      (node) =>
        node.props.role === 'menuitem' &&
        elements(
          node,
          (label) =>
            label.type === 'strong' &&
            visibleText(label.props.children) === name,
        ).length > 0,
    );
    assert.ok(option, `institution is selectable: ${name}`);
    option.props.onClick();
    return app.renderWorkspace();
  }

  const viewer = selectOrganization(home, 'Other test aquarium');
  assert.equal(administrationCount(viewer), 0);
  await tick();
  assert.equal(administrationCount(app.renderWorkspace()), 0);

  const admin = selectOrganization(viewer, 'Test aquarium');
  assert.equal(administrationCount(admin), 1);
  await tick();
  assert.equal(administrationCount(app.renderWorkspace()), 1);
  assert.deepEqual(
    app.scopedRequests,
    [1, 2, 1].flatMap((id) => scopedUrls.map((url) => [id, url])),
  );
  assert.deepEqual(app.requests, [
    sessionUrl,
    profileUrl,
    ...scopedUrls,
    photoUrl,
    boxCollectionUrl,
    ...scopedUrls,
    ...scopedUrls,
  ]);
});

for (const device of ['tablet', 'phone']) {
  test(`${device} replaces Administration deep links before mounting the workspace`, async (t) => {
    for (const path of [
      '/administration',
      '/administration/species/12?source=bookmark#catalogue',
      '/administration/species-strains/historical/7/',
      '/administration/settings',
      '/administration/unknown',
    ]) {
      const app = navigationFixture(path, { device });
      t.after(() => {
        app.entryRuntime.unmount();
        app.runtime.unmount();
      });
      assert.equal(
        app.renderEntry(),
        null,
        `${path}: no intermediate UI or workspace mount`,
      );
      assert.equal(app.browser.path, path);
      app.entryRuntime.commit();
      assert.equal(app.browser.path, '/');
      assert.equal(app.browser.replaceCalls, 1);
      assert.equal(app.browser.pushCalls, 0);
      assert.deepEqual(
        app.requests,
        [],
        `${path}: no API work before the redirect`,
      );
      const entry = app.renderEntry({ mountWorkspace: false });
      assert.equal(
        elements(entry, (node) => node.type === app.renderWorkspace).length,
        1,
      );

      if (path === '/administration') {
        const tree = await app.boot();
        let nav = mainNavigation(tree);
        if (device === 'phone') {
          const [bottomNav] = elements(
            tree,
            (node) =>
              typeof node.props.onOpenQr === 'function' &&
              typeof node.props.onSelectTab === 'function',
          );
          assert.ok(bottomNav, 'phone navigation is rendered');
          nav = mainNavigation(bottomNav.type(bottomNav.props));
        }
        assert.ok(nav);
        assert.equal(namedControl(nav, 'Administration').length, 0);
        const account = namedControl(nav, 'Profile');
        assert.equal(account.length, 1);
        account[0].props.onClick();
        assert.equal(app.browser.path, '/profile');
      }
    }
  });
}
