// From frontend/: node --test scripts/qa-ui-consistency-browser.mjs
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { adminFixtures, organization } from './fixtures/admin-desktop.mjs';
import { emptyProfilePhotoResponse } from './fixtures/profile-photo.mjs';

const apiPath = /^\/(?:api|boites|accounts|bac)(?:\/|$)/;
let vite, server, cacheDir, browser, origin;

function buildFixtures() {
  const base = adminFixtures(4);
  const zones = base['/api/thermal-zones/'].results.map((zone, index) => ({
    ...zone,
    box_count: index < 2 ? 1 : 0,
    box_codes:
      index === 0 ? ['SYN-AAU-001'] : index === 1 ? ['SYN-AAU-002'] : [],
  }));
  const overviewBoxes = [
    {
      id: 901,
      earliest_biological_measurement_on: '2026-01-03',
      latest_biological_measurement_on: '2026-10-01',
      global_code: 'SYN-AAU-001',
      species_name: 'Aurelia aurita',
      species_id: 7,
      strain_code: 'AAU-SYN-1',
      planned_weekday: 1,
      weekly_status: 'due_today',
      recorded_current_week: false,
      missed_weeks: [],
      tracked_in_app: true,
      current_polyp_state: { polyp_count: 14, revision: 'v1', source: null },
      thermal_zone: { id: zones[0].id, name: zones[0].name },
      locations: [],
      movements: [],
      historical_transitions: [],
      lifecycle_events: [],
      measurements: [
        {
          date: '2026-09-01',
          polyp_count: 10,
          ephyrae_count: 0,
          salinity_psu: null,
        },
        {
          date: '2026-10-01',
          polyp_count: 14,
          ephyrae_count: 2,
          salinity_psu: null,
        },
      ],
      temperatures: [],
    },
    {
      id: 902,
      earliest_biological_measurement_on: '2026-01-03',
      latest_biological_measurement_on: '2026-10-01',
      global_code: 'SYN-AAU-002',
      species_name: 'Aurelia aurita',
      species_id: 7,
      strain_code: 'AAU-SYN-1',
      planned_weekday: 3,
      weekly_status: 'recorded',
      recorded_current_week: true,
      missed_weeks: [],
      tracked_in_app: true,
      current_polyp_state: { polyp_count: 0, revision: 'v1', source: null },
      thermal_zone: { id: zones[1].id, name: zones[1].name },
      locations: [],
      movements: [],
      historical_transitions: [],
      lifecycle_events: [],
      measurements: [
        {
          date: '2026-09-01',
          polyp_count: 4,
          ephyrae_count: 0,
          salinity_psu: null,
        },
        {
          date: '2026-10-01',
          polyp_count: 0,
          ephyrae_count: 0,
          salinity_psu: null,
        },
      ],
      temperatures: [],
    },
  ];
  const labelBoxes = [
    {
      id: 901,
      global_code: 'SYN-AAU-001',
      local_code: 'AAU-001',
      box_number: '1',
      status: 'active',
      organization,
      species: { id: 7, scientific_name: 'Aurelia aurita' },
      strain: { id: 11, code: 'AAU-SYN-1', name: 'Souche 1' },
      thermal_zone: { id: zones[0].id, name: zones[0].name },
      needs_label_print: true,
      label_print_reason: 'never_printed',
      latest_measurement: { measured_on: '2026-10-01', polyp_count: 14 },
    },
    {
      id: 902,
      global_code: 'SYN-AAU-002',
      local_code: 'AAU-002',
      box_number: '2',
      status: 'active',
      organization,
      species: { id: 7, scientific_name: 'Aurelia aurita' },
      strain: { id: 11, code: 'AAU-SYN-1', name: 'Souche 1' },
      thermal_zone: { id: zones[1].id, name: zones[1].name },
      needs_label_print: false,
      label_print_reason: null,
      latest_measurement: { measured_on: '2026-10-01', polyp_count: 0 },
    },
  ];

  return {
    ...base,
    '/api/profile/': {
      ...base['/api/profile/'],
      box_search_filter_desktop: 'active',
      box_search_filter_tablet: 'active',
      box_search_filter_phone: 'all',
      locations_grouping: 'block',
      overview_grouping: 'weekday',
    },
    '/api/profile/actions/': {
      results: [],
      has_more: false,
      next_offset: null,
      total_count: 0,
    },
    '/api/thermal-zones/': {
      ...base['/api/thermal-zones/'],
      results: zones,
    },
    '/api/overview/active-boxes/': {
      reference_date: '2026-10-03',
      history_end_date: '2026-10-03',
      complete_history: true,
      planning: {
        reference_date: '2026-10-03',
        current_week: '2026-W40',
        previous_week: '2026-W39',
        counters: { missed: 0, to_record: 1, recorded: 1 },
      },
      results: overviewBoxes,
      next_planned_day: null,
      thermal_monitoring: {
        start: '2026-10-03T08:00:00Z',
        end: '2026-10-03T12:00:00Z',
        zones: {},
      },
    },
    '/api/boxes/': {
      count: labelBoxes.length,
      next: null,
      previous: null,
      results: labelBoxes,
    },
  };
}

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'polypbase-ui-consistency-qa-'));
  server = createHttpServer();
  vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    cacheDir,
    configFile: false,
    envDir: false,
    plugins: [react()],
    define: { __API_PROXY_ORIGIN__: 'null', __LABO_STYLEGUIDE__: 'false' },
    server: {
      middlewareMode: true,
      host: '127.0.0.1',
      ws: { server },
      watch: null,
    },
  });
  server.on('request', (request, response) => {
    if (apiPath.test(new URL(request.url, 'http://127.0.0.1').pathname)) {
      response.writeHead(500).end('API requests must be intercepted');
      return;
    }
    vite.middlewares(request, response);
  });
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({
    args: [
      '--disable-background-networking',
      '--proxy-server=http://127.0.0.1:1',
    ],
  });
});

after(async () => {
  await browser?.close();
  await vite?.close();
  if (server?.listening) {
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
});

async function openApp(
  t,
  path,
  {
    width,
    height,
    touch = false,
    forcedColors,
    boxPage,
    viewer = false,
    banner = true,
    dashboardGate,
  } = {},
) {
  const fixtures = buildFixtures();
  fixtures['/api/auth/session/'] = { demo_mode: banner };
  if (viewer) {
    const profile = fixtures['/api/profile/'];
    profile.memberships = profile.memberships.map((member) => ({
      ...member,
      role: 'viewer',
    }));
    profile.admin_organization_ids = [];
  }
  const context = await browser.newContext({
    viewport: { width, height },
    locale: 'fr-FR',
    hasTouch: touch,
    isMobile: touch && width < 760,
    reducedMotion: 'reduce',
    forcedColors,
    serviceWorkers: 'block',
  });
  const unexpected = [];
  const errors = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(unexpected, [], 'Unexpected requests were blocked');
    assert.deepEqual(errors, [], 'Uncaught browser errors');
  });
  await context.routeWebSocket('**/*', (route) => {
    if (new URL(route.url()).origin === origin.replace('http:', 'ws:')) {
      route.connectToServer();
    } else {
      unexpected.push(route.url());
      return route.close();
    }
  });
  await context.route('**/*', async (route) => {
    const request = route.request();
    const { origin: target, pathname } = new URL(request.url());
    if (target === origin) {
      if (!apiPath.test(pathname)) return route.continue();
      const photo = emptyProfilePhotoResponse(route, pathname);
      if (photo) return photo;
      if (boxPage && pathname === '/api/boxes/') {
        return boxPage(route, fixtures[pathname].results);
      }
      if (Object.hasOwn(fixtures, pathname)) {
        if (pathname === '/api/dashboard/' && dashboardGate)
          await dashboardGate;
        return route.fulfill({ json: fixtures[pathname] });
      }
      if (
        request.method() === 'PATCH' &&
        (pathname === '/api/profile/' ||
          /^\/api\/boxes\/\d+\/planned-weekday\/$/.test(pathname))
      ) {
        return route.fulfill({ json: {} });
      }
    }
    unexpected.push(`${request.method()} ${target}${pathname}`);
    return route.abort();
  });
  await context.addInitScript((id) => {
    localStorage.setItem('polypbase.activeOrganizationId', String(id));
  }, organization.id);
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(10_000);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'pointer', value: touch ? 'coarse' : 'fine' },
      { name: 'hover', value: touch ? 'none' : 'hover' },
    ],
  });
  await page.goto(`${origin}${path}`, { waitUntil: 'domcontentloaded' });
  await page.locator('h1').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  return page;
}

test('a later search page cannot move the row under a held pointer', async (t) => {
  const { promise: releasePage, resolve } = Promise.withResolvers();
  t.after(resolve);
  const offsets = [];
  const page = await openApp(t, '/', {
    width: 1440,
    height: 900,
    async boxPage(route, boxes) {
      const offset = new URL(route.request().url()).searchParams.get('offset');
      offsets.push(offset);
      if (offset) await releasePage;
      return route.fulfill({
        json: {
          count: 101,
          results: offset
            ? [{ ...boxes[1], global_code: 'SYN-AAU' }]
            : [boxes[0]],
        },
      });
    },
  });
  const field = page.locator('.pilotage-flow input[type=search]');
  await field.waitFor();
  await page.waitForFunction(() => document.querySelector('.pilotage-flow'));
  // The second request starts even before the field is focused.
  await expectOffsets();
  await field.fill('SYN-AAU');
  const rows = page.getByRole('option');
  await rows.first().waitFor();
  assert.match(await rows.first().textContent(), /SYN-AAU-001/);
  const { x, y, width, height } = await rows.first().boundingBox();
  await page.mouse.move(x + width / 2, y + height / 2);
  await page.mouse.down();
  const second = page.waitForResponse((response) =>
    response.url().includes('offset=100'),
  );
  resolve();
  await second;
  // The total has updated, but the result under the pointer is still the first one.
  await page
    .locator('.suggestion-panel .section-title span')
    .getByText('2', { exact: true })
    .waitFor();
  assert.match(await rows.first().textContent(), /SYN-AAU-001/);
  assert.equal((await rows.first().boundingBox()).y, y);
  await page.mouse.move(1, 1);
  await page.mouse.up();
  await page
    .locator('.suggestion-row')
    .first()
    .getByText('SYN-AAU', { exact: true })
    .waitFor();
  assert.deepEqual(offsets, [null, '100']);

  async function expectOffsets() {
    const deadline = Date.now() + 5000;
    while (offsets.length < 2 && Date.now() < deadline) {
      await new Promise((done) => setTimeout(done, 20));
    }
    assert.deepEqual(offsets, [null, '100']);
  }
});

test('Overview heading matches the shared page-heading size across phone, tablet and desktop', async (t) => {
  const cases = [
    {
      label: 'phone 390px',
      width: 390,
      height: 844,
      touch: true,
      expectedGap: 12,
    },
    {
      label: 'tablet 768px',
      width: 768,
      height: 600,
      touch: true,
      expectedGap: 16,
    },
    {
      label: 'desktop 1024px',
      width: 1024,
      height: 800,
      touch: false,
      expectedFontSize: '36px',
    },
    {
      label: 'desktop 1440px',
      width: 1440,
      height: 1000,
      touch: false,
      expectedFontSize: '36px',
    },
  ];

  for (const scenario of cases) {
    const labelsPage = await openApp(t, '/labels', scenario);
    const sharedSize = await labelsPage
      .locator('.page-heading h1')
      .evaluate((el) => getComputedStyle(el).fontSize);

    const overviewPage = await openApp(t, '/overview', scenario);
    await overviewPage.locator('.overview-heading h1').waitFor();
    const overviewMetrics = await overviewPage.evaluate(() => {
      const h1 = document.querySelector('.overview-heading h1');
      const header = h1.closest('header');
      const next = header.nextElementSibling;
      return {
        fontSize: getComputedStyle(h1).fontSize,
        marginBottom: getComputedStyle(h1).marginBottom,
        gapBelowHeader: Math.round(
          next.getBoundingClientRect().top -
            header.getBoundingClientRect().bottom,
        ),
      };
    });

    assert.equal(
      overviewMetrics.fontSize,
      sharedSize,
      `${scenario.label}: Overview h1 must share .page-heading h1 font-size`,
    );
    if (scenario.expectedFontSize) {
      assert.equal(
        overviewMetrics.fontSize,
        scenario.expectedFontSize,
        `${scenario.label}: desktop Overview h1 stays at 2.25rem`,
      );
    }
    assert.equal(
      overviewMetrics.marginBottom,
      '0px',
      `${scenario.label}: Overview h1 must not double .overview-page grid gap`,
    );
    if (scenario.expectedGap !== undefined) {
      assert.equal(
        overviewMetrics.gapBelowHeader,
        scenario.expectedGap,
        `${scenario.label}: Overview header keeps single grid-gap spacing`,
      );
    }
  }
});

test('Lab Tracking shares title geometry with other pages, even with its action or loading banner', async (t) => {
  const cases = [
    { width: 1024, height: 768, touch: true, button: 44 },
    { width: 768, height: 1024, touch: true, button: 0 },
    { width: 390, height: 844, touch: true, button: 0 },
    { width: 844, height: 390, touch: true, button: 44 },
    { width: 1440, height: 900, touch: false, button: 40 },
  ];
  for (const { button, ...scenario } of cases) {
    for (const banner of [false, true]) {
      const options = { ...scenario, banner };
      const labels = await openApp(t, '/labels', options);
      if (banner) await labels.locator('.demo-mode-banner').waitFor();
      const reference = await measureHeading(labels);
      await labels.context().close();

      for (const viewer of [false, true]) {
        const { promise: dashboardGate, resolve } = Promise.withResolvers();
        t.after(resolve);
        const page = await openApp(t, '/', {
          ...options,
          viewer,
          dashboardGate,
        });
        if (banner) await page.locator('.demo-mode-banner').waitFor();
        const action = page.locator('.pilotage-create-action');
        try {
          await page
            .locator('.page-loader-pilotage')
            .waitFor({ state: 'attached' });
          if (!viewer && button) await action.waitFor();
          assert.deepEqual(
            await measureHeading(page),
            reference,
            `loading ${scenario.width}x${scenario.height}, viewer=${viewer}, banner=${banner}`,
          );
        } finally {
          resolve();
        }
        await page.locator('.pilotage-flow').waitFor();
        assert.deepEqual(
          await measureHeading(page),
          reference,
          `ready ${scenario.width}x${scenario.height}, viewer=${viewer}, banner=${banner}`,
        );
        if (viewer || !button) {
          assert.equal(await action.count(), 0);
        } else {
          const box = await action.boundingBox();
          assert.equal(box.height, button);
          if (scenario.touch) {
            assert.equal(box.y, reference.titleY);
          } else {
            const alignment = await page
              .locator('.pilotage-page-heading')
              .evaluate((heading) => getComputedStyle(heading).alignItems);
            // Baseline alignment depends on the platform's font metrics.
            assert.equal(alignment, 'baseline');
          }
        }
        await page.context().close();
      }
    }
  }
});

function measureHeading(page) {
  return page.evaluate(() => {
    const title = document
      .querySelector('.page-heading h1')
      .getBoundingClientRect();
    const content = document
      .querySelector('.workspace-page')
      .getBoundingClientRect();
    return {
      titleY: title.y,
      titleHeight: title.height,
      gap: content.top - title.bottom,
    };
  });
}

async function measureGroupRects(group) {
  return group.evaluate((fieldset) => {
    const rect = (el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    };
    const buttons = [...fieldset.querySelectorAll('button')];
    return {
      tray: rect(fieldset),
      buttons: buttons.map((button) => ({
        label: button.textContent?.trim() ?? '',
        pressed: button.getAttribute('aria-pressed'),
        rect: rect(button),
        style: {
          bg: getComputedStyle(button).backgroundColor,
          borderColor: getComputedStyle(button).borderTopColor,
          borderWidth: getComputedStyle(button).borderTopWidth,
          fontWeight: Number(getComputedStyle(button).fontWeight),
        },
      })),
      trayBg: getComputedStyle(fieldset).backgroundColor,
    };
  });
}

function assertNoLayoutShift(before, after, context) {
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(
      Math.abs(after.tray[key] - before.tray[key]) < 0.25,
      `${context}: tray ${key} shifted (${before.tray[key]} -> ${after.tray[key]})`,
    );
  }
  assert.equal(after.buttons.length, before.buttons.length);
  for (let i = 0; i < before.buttons.length; i++) {
    for (const key of ['x', 'y', 'width', 'height']) {
      assert.ok(
        Math.abs(after.buttons[i].rect[key] - before.buttons[i].rect[key]) <
          0.25,
        `${context}: button[${i}] (${before.buttons[i].label}) ${key} shifted (${before.buttons[i].rect[key]} -> ${after.buttons[i].rect[key]})`,
      );
    }
  }
}

test('SegmentedControl uses one unified style, stays still on selection change, and matches FilterBar height', async (t) => {
  const desktop = { width: 1440, height: 1000, touch: false };

  // 1. Labels (FilterBar height + zero shift + non-color selected state)
  const labelsPage = await openApp(t, '/labels', desktop);
  const labelsGroup = labelsPage.locator('.label-to-print-control fieldset');
  await labelsGroup.waitFor();
  const labelsSelectHeight = await labelsPage
    .locator('.label-filter-fields select')
    .evaluate((el) => el.getBoundingClientRect().height);
  const labelsBefore = await measureGroupRects(labelsGroup);
  assert.ok(
    Math.abs(labelsBefore.tray.height - labelsSelectHeight) <= 1,
    `Labels tray height (${labelsBefore.tray.height}) must match FilterBar select (${labelsSelectHeight})`,
  );
  const labelsSelected = labelsBefore.buttons.find((b) => b.pressed === 'true');
  const labelsIdle = labelsBefore.buttons.find((b) => b.pressed === 'false');
  assert.notEqual(labelsSelected.style.bg, labelsIdle.style.bg);
  assert.notEqual(
    labelsSelected.style.borderColor,
    labelsIdle.style.borderColor,
    'Selected pill must have a visible border distinct from unselected segments',
  );
  assert.ok(
    labelsSelected.style.fontWeight > labelsIdle.style.fontWeight,
    'Selected pill must use heavier font weight as a non-color cue',
  );
  await labelsGroup.locator('button').nth(1).click();
  const labelsAfter = await measureGroupRects(labelsGroup);
  assertNoLayoutShift(labelsBefore, labelsAfter, 'Labels desktop');

  // 2. Locations (FilterBar height + same tray look + zero shift)
  const zonesPage = await openApp(t, '/zones', desktop);
  const zonesGroup = zonesPage.locator('.zone-overview fieldset');
  await zonesGroup.waitFor();
  const zonesSelectHeight = await zonesPage
    .locator('.zone-overview select')
    .first()
    .evaluate((el) => el.getBoundingClientRect().height);
  const zonesBefore = await measureGroupRects(zonesGroup);
  assert.equal(zonesBefore.trayBg, labelsBefore.trayBg);
  assert.ok(
    Math.abs(zonesBefore.tray.height - zonesSelectHeight) <= 1,
    `Locations tray height (${zonesBefore.tray.height}) must match FilterBar select (${zonesSelectHeight})`,
  );
  await zonesGroup.locator('button').nth(1).click();
  const zonesAfter = await measureGroupRects(zonesGroup);
  assertNoLayoutShift(zonesBefore, zonesAfter, 'Locations desktop');

  // 3. Profile preferences (same tray look + zero shift)
  const profilePage = await openApp(t, '/profile', desktop);
  const profileGroup = profilePage.locator('.profile-page fieldset').first();
  await profileGroup.waitFor();
  const profileBefore = await measureGroupRects(profileGroup);
  assert.equal(profileBefore.trayBg, labelsBefore.trayBg);
  await profileGroup.locator('button').nth(1).click();
  const profileAfter = await measureGroupRects(profileGroup);
  assertNoLayoutShift(profileBefore, profileAfter, 'Profile desktop');

  // 4. Home search filter (same tray look + keyboard + zero shift)
  const homePage = await openApp(t, '/', desktop);
  const searchGroup = homePage.locator('.box-search-controls fieldset');
  await searchGroup.waitFor();
  const searchBefore = await measureGroupRects(searchGroup);
  assert.equal(searchBefore.trayBg, labelsBefore.trayBg);
  await searchGroup.locator('button[aria-pressed="true"]').focus();
  await homePage.keyboard.press('ArrowRight');
  const searchAfter = await measureGroupRects(searchGroup);
  assertNoLayoutShift(searchBefore, searchAfter, 'Home search desktop');
  assert.equal(searchAfter.buttons[1].pressed, 'true');

  // 5. Overview weekday picker (same tray look + compact inline + zero shift)
  const overviewPage = await openApp(t, '/overview', desktop);
  await overviewPage.locator('.overview-edit-action').click();
  const weekdayGroup = overviewPage.locator('.overview-page fieldset').first();
  await weekdayGroup.waitFor();
  const weekdayBefore = await measureGroupRects(weekdayGroup);
  assert.equal(weekdayBefore.trayBg, labelsBefore.trayBg);
  await weekdayGroup.locator('button').nth(3).click();
  const weekdayAfter = await measureGroupRects(weekdayGroup);
  assertNoLayoutShift(weekdayBefore, weekdayAfter, 'Overview weekday picker');
});

test('SegmentedControl reaches 44 px touch targets on phone and tablet', async (t) => {
  const phone = { width: 390, height: 844, touch: true };
  const tablet = { width: 768, height: 600, touch: true };

  for (const [label, path, setup] of [
    ['phone Profile', '/profile'],
    ['phone Labels', '/labels'],
    ['phone Locations', '/zones'],
    [
      'phone Search',
      '/',
      async (page) => {
        await page.getByText('Recherche', { exact: true }).first().click();
      },
    ],
  ]) {
    const page = await openApp(t, path, phone);
    if (setup) await setup(page);
    const group = page.locator('fieldset').first();
    await group.waitFor();
    const metrics = await measureGroupRects(group);
    for (const button of metrics.buttons) {
      assert.ok(
        button.rect.height >= 44,
        `${label}: button "${button.label}" height is ${button.rect.height}px, expected >= 44px`,
      );
    }
  }

  for (const [label, path] of [
    ['tablet Labels', '/labels'],
    ['tablet Locations', '/zones'],
    ['tablet Search', '/'],
  ]) {
    const page = await openApp(t, path, tablet);
    const group = page.locator('fieldset').first();
    await group.waitFor();
    const metrics = await measureGroupRects(group);
    for (const button of metrics.buttons) {
      assert.ok(
        button.rect.height >= 44,
        `${label}: button "${button.label}" height is ${button.rect.height}px, expected >= 44px`,
      );
    }
  }
});

test('Navigation uses label-sticker for Labels and keeps qr-scan for scanning across desktop, tablet and phone', async (t) => {
  const inspectIcon = async (locator) =>
    locator.evaluate((svg) => {
      const box = svg.getBoundingClientRect();
      const outline = svg.querySelector('path')?.getBBox();
      return {
        width: Math.round(box.width),
        height: Math.round(box.height),
        markup: svg.innerHTML,
        rects: svg.querySelectorAll('rect').length,
        paths: svg.querySelectorAll('path').length,
        outlineWidth: outline ? outline.width : 0,
        outlineHeight: outline ? outline.height : 0,
      };
    });

  // Desktop sidebar (19 px)
  const desktopPage = await openApp(t, '/labels', {
    width: 1440,
    height: 1000,
    touch: false,
  });
  const desktopLabels = await inspectIcon(
    desktopPage.getByRole('button', { name: 'Étiquettes' }).locator('svg'),
  );
  assert.equal(desktopLabels.width, 19);
  assert.equal(desktopLabels.height, 19);
  assert.equal(desktopLabels.rects, 1, 'label-sticker has one QR block');
  assert.equal(
    desktopLabels.paths,
    3,
    'label-sticker has outline, peeled corner, and text lines',
  );
  assert.ok(
    desktopLabels.outlineHeight > desktopLabels.outlineWidth,
    'label-sticker must stay taller than wide',
  );

  // Tablet rail (22 px) + distinct scanner action
  const tabletPage = await openApp(t, '/labels', {
    width: 768,
    height: 600,
    touch: true,
  });
  const tabletLabels = await inspectIcon(
    tabletPage.getByRole('button', { name: 'Étiquettes' }).locator('svg'),
  );
  const tabletScanner = await inspectIcon(
    tabletPage.locator('.tablet-qr-action svg'),
  );
  assert.equal(tabletLabels.width, 22);
  assert.equal(tabletLabels.height, 22);
  assert.equal(tabletLabels.markup, desktopLabels.markup);
  assert.notEqual(tabletScanner.markup, desktopLabels.markup);
  assert.equal(tabletScanner.rects, 3, 'scanner retains qr-scan icon');

  // Phone bottom navigation (24 px) + distinct central QR scanner action
  const phonePage = await openApp(t, '/labels', {
    width: 390,
    height: 844,
    touch: true,
  });
  const phoneLabels = await inspectIcon(
    phonePage.getByRole('button', { name: 'Étiquettes' }).locator('svg'),
  );
  const phoneScanner = await inspectIcon(
    phonePage.getByRole('button', { name: 'Recherche ou scan' }).locator('svg'),
  );
  assert.equal(phoneLabels.width, 24);
  assert.equal(phoneLabels.height, 24);
  assert.equal(phoneLabels.markup, desktopLabels.markup);
  assert.equal(phoneScanner.markup, tabletScanner.markup);
});
