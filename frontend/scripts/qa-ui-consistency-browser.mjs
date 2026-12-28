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
  { width, height, touch = false, forcedColors } = {},
) {
  const fixtures = buildFixtures();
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
  await context.route('**/*', (route) => {
    const request = route.request();
    const { origin: target, pathname } = new URL(request.url());
    if (target === origin) {
      if (!apiPath.test(pathname)) return route.continue();
      if (Object.hasOwn(fixtures, pathname)) {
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
