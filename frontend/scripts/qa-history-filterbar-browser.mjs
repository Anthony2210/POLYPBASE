// From frontend/: node --test scripts/qa-history-filterbar-browser.mjs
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
let vite;
let server;
let cacheDir;
let browser;
let origin;

const sampleJournalPayload = {
  results: [
    {
      created_at: '2026-12-14T13:15:00+01:00',
      person: { name: 'Camille Admin' },
      action_code: 'institution_temperature_thresholds_updated',
      group: 'environment',
      sentence_key: 'auditActionInstitutionTemperatureThresholdsUpdatedText',
      facts: {},
      details: {
        temperature_watch_threshold_c: { before: '1.5', after: '1.9' },
        temperature_out_threshold_c: 0.5,
      },
      box: null,
      location: null,
      comparison: null,
      proof_link: null,
    },
    {
      created_at: '2026-12-14T12:00:00+01:00',
      person: { name: 'Camille Admin' },
      action_code: 'biological_measurement_recorded',
      group: 'measurements',
      sentence_key: 'auditActionBiologicalMeasurementRecordedText',
      facts: { boxCode: 'AAU-1.002-ATL' },
      details: {},
      box: {
        code: 'AAU-1.002-ATL',
        href: '/boxes/AAU-1.002-ATL',
        formerly: null,
        species: 'Aurelia aurita',
      },
      location: null,
      comparison: null,
      proof_link: null,
    },
  ],
  limit: 40,
  total_count: 2,
  has_more: false,
  next_cursor: null,
  period: '7d',
  timezone: 'Europe/Paris',
  types: [
    {
      code: 'biological_measurement_recorded',
      group: 'measurements',
      sentence_key: 'auditActionBiologicalMeasurementRecordedText',
      count: 1,
    },
    {
      code: 'institution_temperature_thresholds_updated',
      group: 'environment',
      sentence_key: 'auditActionInstitutionTemperatureThresholdsUpdatedText',
      count: 1,
    },
  ],
  shortcuts: ['all', 'all_except_recorded_measurements', 'corrections_only'],
  people: [{ name: 'Camille Admin' }],
};

function respondJson(res, payload, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'polypbase-history-filterbar-qa-'));
  server = createHttpServer();
  vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    cacheDir,
    configFile: false,
    envDir: false,
    plugins: [react()],
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { holdUntilCrawlEnd: false },
  });

  const fixtures = adminFixtures(1);
  fixtures['/api/auth/session/'] = {
    authenticated: true,
    demo_mode: true,
  };
  fixtures['/api/boxes/'] = {
    count: 1,
    next: null,
    previous: null,
    results: [
      {
        id: 101,
        global_code: 'AAU-1.002-ATL',
        local_code: 'AAU-1.002',
        status: 'active',
        is_active: true,
        planned_weekday: 1,
        organization,
        species: { id: 1, scientific_name: 'Aurelia aurita' },
        strain: {
          id: 1,
          code: 'AAU-1',
          name: 'Demo strain',
          species: { id: 1, scientific_name: 'Aurelia aurita' },
        },
        thermal_zone: {
          id: 1,
          name: 'Cabinet 15 C',
          target_temperature_c: '15.0',
        },
        to_print: true,
        to_print_reason: 'new_box',
        latest_measurement: null,
      },
    ],
  };
  server.on('request', (req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (!apiPath.test(pathname)) {
      vite.middlewares(req, res);
      return;
    }
    if (pathname === '/api/accounts/audit-journal/') {
      respondJson(res, sampleJournalPayload);
      return;
    }
    if (pathname === '/api/profile/journal/') {
      respondJson(res, sampleJournalPayload);
      return;
    }
    if (pathname === '/api/overview/active-boxes/') {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.searchParams.get('today_only') === '1') {
        respondJson(res, {
          reference_date: '2026-12-14',
          results: [],
          next_planned_day: null,
        });
        return;
      }
      if (reqUrl.searchParams.get('chart_batch') === '1') {
        respondJson(res, {
          months: 3,
          history_start_date: '2026-09-14',
          history_end_date: '2026-12-14',
          complete_history: true,
          zones: {},
          results: [
            {
              id: 101,
              biological_measurements: [],
              subculture_events: [],
              movements: [],
            },
          ],
        });
        return;
      }
      respondJson(res, {
        months: 3,
        history_start_date: '2026-09-14',
        history_end_date: '2026-12-14',
        complete_history: true,
        planning: {
          reference_date: '2026-12-14',
          current_week: '2026-W51',
          previous_week: '2026-W50',
          counters: { missed: 0, to_record: 0, done: 1 },
        },
        results: [
          {
            id: 101,
            earliest_biological_measurement_on: '2026-12-01',
            latest_biological_measurement_on: '2026-12-14',
            global_code: 'AAU-1.002-ATL',
            species_id: 1,
            species_name: 'Aurelia aurita',
            strain_code: 'AAU-1',
            planned_weekday: 1,
            weekly_status: 'done',
            recorded_current_week: true,
            missed_weeks: 0,
            thermal_zone: {
              id: 1,
              name: 'Cabinet 15 C',
              zone_type: 'stabilized',
              target_temperature_c: '15.0',
              capacity: null,
              is_active: true,
            },
          },
        ],
      });
      return;
    }
    if (pathname === '/api/pilotage/today/') {
      respondJson(res, {
        date: '2026-12-14',
        locations: [],
        next_planned_day: null,
      });
      return;
    }
    if (pathname === '/api/pilotage/recent-access/') {
      respondJson(res, { results: [] });
      return;
    }
    if (pathname in fixtures) {
      respondJson(res, fixtures[pathname]);
      return;
    }
    respondJson(res, { results: [] });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await vite?.close();
  if (server?.listening) {
    await new Promise((resolve) => server.close(resolve));
  }
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
});

async function measureFilterBar(page, rootSelector) {
  return page.evaluate((sel) => {
    const root = document.querySelector(sel);
    if (!root) throw new Error(`Missing FilterBar root: ${sel}`);
    const header = root.querySelector('header');
    const headerTitle = header?.querySelector('strong');
    const label = root.querySelector('label');
    const search = root.querySelector('input[type="search"]');
    const select = root.querySelector('select');
    if (!header || !headerTitle || !label || !search || !select) {
      throw new Error(`Incomplete FilterBar inside ${sel}`);
    }
    const pickText = (style) => ({
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      lineHeight: style.lineHeight,
    });
    const pickControl = (el) => {
      const style = getComputedStyle(el);
      return {
        ...pickText(style),
        height: style.height,
        paddingTop: style.paddingTop,
        paddingRight: style.paddingRight,
        paddingBottom: style.paddingBottom,
        paddingLeft: style.paddingLeft,
      };
    };
    const headerStyle = getComputedStyle(header);
    const placeholderStyle = getComputedStyle(search, '::placeholder');
    const typeButton = root.querySelector('button[aria-haspopup="dialog"]');
    return {
      header: {
        ...pickText(getComputedStyle(headerTitle)),
        height: headerStyle.height,
        paddingTop: headerStyle.paddingTop,
        paddingRight: headerStyle.paddingRight,
        paddingBottom: headerStyle.paddingBottom,
        paddingLeft: headerStyle.paddingLeft,
      },
      label: pickText(getComputedStyle(label)),
      search: pickControl(search),
      placeholder: pickText(placeholderStyle),
      select: pickControl(select),
      typeButton: typeButton ? pickControl(typeButton) : null,
    };
  }, rootSelector);
}

test('Journal FilterBar matches Overview computed typography, height, and padding, and renders personal rows full width with white admin card', async () => {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    locale: 'fr-FR',
  });
  await context.addInitScript((id) => {
    localStorage.setItem('polypbase.activeOrganizationId', String(id));
  }, organization.id);
  const page = await context.newPage();

  // 1. Measure Overview FilterBar (type a query so Reset is rendered on both)
  await page.goto(`${origin}/overview`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.overview-filters input[type="search"]', {
    timeout: 10000,
  });
  await page.locator('.overview-filters input[type="search"]').fill('AAU');
  const overviewMetrics = await measureFilterBar(page, '.overview-filters');

  // 2. Measure Administration > History FilterBar and white card
  await page.goto(`${origin}/administration/history`, {
    waitUntil: 'networkidle',
  });
  await page.waitForSelector('.admin-audit-page-body .admin-audit-row', {
    timeout: 15000,
  });
  const { typeButton: adminTypeButton, ...adminMetrics } =
    await measureFilterBar(page, 'section[aria-label="Filtres"]');
  const { typeButton: _unusedOverviewType, ...overviewExpected } =
    overviewMetrics;
  assert.deepEqual(
    adminMetrics,
    overviewExpected,
    'Administration > History FilterBar styles must match Overview',
  );
  assert.deepEqual(
    {
      fontFamily: adminTypeButton?.fontFamily,
      fontSize: adminTypeButton?.fontSize,
      fontWeight: adminTypeButton?.fontWeight,
      height: adminTypeButton?.height,
      paddingTop: adminTypeButton?.paddingTop,
      paddingRight: adminTypeButton?.paddingRight,
      paddingBottom: adminTypeButton?.paddingBottom,
      paddingLeft: adminTypeButton?.paddingLeft,
    },
    {
      fontFamily: overviewExpected.select.fontFamily,
      fontSize: overviewExpected.select.fontSize,
      fontWeight: overviewExpected.select.fontWeight,
      height: overviewExpected.select.height,
      paddingTop: overviewExpected.select.paddingTop,
      paddingRight: overviewExpected.select.paddingRight,
      paddingBottom: overviewExpected.select.paddingBottom,
      paddingLeft: overviewExpected.select.paddingLeft,
    },
    'Journal Type trigger must match Overview select typography, height, and padding',
  );

  const adminCardBg = await page.evaluate(() => {
    const body = document.querySelector('.admin-audit-page-body');
    return body ? getComputedStyle(body).backgroundColor : null;
  });
  assert.equal(adminCardBg, 'rgb(255, 255, 255)');

  // 3. Measure Personal Journal dialog FilterBar and row layout
  await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Voir tout' }).click();
  await page.waitForSelector('[role="dialog"] .admin-audit-row.is-personal', {
    timeout: 15000,
  });

  const { typeButton: _personalType, ...personalMetrics } =
    await measureFilterBar(
      page,
      '[role="dialog"] section[aria-label="Filtres"]',
    );
  assert.deepEqual(
    personalMetrics,
    overviewExpected,
    'Personal journal FilterBar styles must match Overview',
  );

  const personalRowCheck = await page.evaluate(() => {
    const rows = Array.from(
      document.querySelectorAll('[role="dialog"] .admin-audit-row.is-personal'),
    );
    const first = rows[0];
    const second = rows[1];
    const firstMain = first?.querySelector('.admin-audit-main');
    const items = Array.from(
      first?.querySelectorAll('p:not(.admin-audit-summary) > span') ?? [],
    );
    return {
      count: rows.length,
      firstCols: first
        ? getComputedStyle(first).gridTemplateColumns.split(' ').length
        : 0,
      firstMainWidth: firstMain
        ? Math.round(firstMain.getBoundingClientRect().width)
        : 0,
      firstRowText: first?.textContent ?? '',
      factTops: items.map((el) => Math.round(el.getBoundingClientRect().top)),
      noDetailRowHeight: second
        ? Math.round(second.getBoundingClientRect().height)
        : 0,
    };
  });

  assert.equal(personalRowCheck.count, 2);
  assert.equal(personalRowCheck.firstCols, 3);
  assert.ok(
    personalRowCheck.firstMainWidth > 450,
    `Expected full-width personal main column (>450px), got ${personalRowCheck.firstMainWidth}px`,
  );
  assert.equal(
    new Set(personalRowCheck.factTops).size,
    1,
    `Expected personal detail facts on one line, got tops ${JSON.stringify(personalRowCheck.factTops)}`,
  );
  assert.ok(personalRowCheck.firstRowText.includes('1,5'));
  assert.ok(personalRowCheck.firstRowText.includes('1,9'));
  assert.ok(personalRowCheck.firstRowText.includes('0,5 °C'));
  assert.ok(
    personalRowCheck.noDetailRowHeight < 64,
    `Expected compact row height without details (<64px), got ${personalRowCheck.noDetailRowHeight}px`,
  );

  // 4. Measure Labels FilterBar styles against Overview and verify no layout shift
  await page.goto(`${origin}/labels`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.label-filter-bar input[type="search"]', {
    timeout: 15000,
  });
  const { typeButton: _labelsType, ...labelsMetrics } = await measureFilterBar(
    page,
    '.label-filter-bar',
  );
  assert.deepEqual(
    labelsMetrics,
    overviewExpected,
    'Labels FilterBar styles must match Overview',
  );

  const labelsLayoutBefore = await page.evaluate(() => {
    const filterBar = document.querySelector('.label-filter-bar');
    const segmented = filterBar?.querySelector('fieldset');
    const search = filterBar?.querySelector('input[type="search"]');
    const listHeader = document.querySelector('.label-list-header');
    const reset = filterBar?.querySelector('header button');
    return {
      filterBarHeight: filterBar
        ? Math.round(filterBar.getBoundingClientRect().height)
        : 0,
      segmentedHeight: segmented
        ? Math.round(segmented.getBoundingClientRect().height)
        : 0,
      searchHeight: search
        ? Math.round(search.getBoundingClientRect().height)
        : 0,
      listHeaderTop: listHeader
        ? Math.round(listHeader.getBoundingClientRect().top)
        : 0,
      resetDisabled: reset ? reset.disabled : null,
    };
  });
  assert.equal(labelsLayoutBefore.resetDisabled, true);
  assert.equal(
    labelsLayoutBefore.segmentedHeight,
    labelsLayoutBefore.searchHeight,
    'Labels segmented control must match the search field height',
  );

  await page.getByRole('button', { name: 'À imprimer (1)' }).click();
  const labelsLayoutAfter = await page.evaluate(() => {
    const filterBar = document.querySelector('.label-filter-bar');
    const listHeader = document.querySelector('.label-list-header');
    const reset = filterBar?.querySelector('header button');
    return {
      filterBarHeight: filterBar
        ? Math.round(filterBar.getBoundingClientRect().height)
        : 0,
      listHeaderTop: listHeader
        ? Math.round(listHeader.getBoundingClientRect().top)
        : 0,
      resetDisabled: reset ? reset.disabled : null,
    };
  });
  assert.equal(labelsLayoutAfter.resetDisabled, false);
  assert.equal(
    labelsLayoutAfter.filterBarHeight,
    labelsLayoutBefore.filterBarHeight,
    'FilterBar height must not shift when filtering',
  );
  assert.equal(
    labelsLayoutAfter.listHeaderTop,
    labelsLayoutBefore.listHeaderTop,
    'List header must not shift when filtering',
  );

  await context.close();
});
