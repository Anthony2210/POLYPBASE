// From frontend/: node scripts/qa-locations-css-browser.mjs [--ref REVISION] [--output NEW_DIRECTORY]
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { emptyProfilePhotoResponse } from './fixtures/profile-photo.mjs';
import { verifyLocationEntryMenu } from './qa-location-entry-menu.mjs';
import { comparePixels } from './visual-pixels.mjs';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const repo = resolve(frontend, '..');
const runFile = promisify(execFile);
const now = Date.parse('2026-10-15T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const org = { id: 51, name: 'Synthetic Location Lab', slug: 'synthetic-loc' };
const blocks = [
  { id: 1, name: 'Synthetic Block A' },
  { id: 2, name: 'Synthetic Block B' },
];
const species = [
  {
    id: 11,
    scientific_name: 'Synthetica alpha',
    common_name: 'Synthetic jelly',
    genus_species_code: 'SYAL',
  },
  {
    id: 12,
    scientific_name: 'Synthetica beta',
    common_name: '',
    genus_species_code: 'SYBE',
  },
];
const strains = [
  { id: 21, code: 'QA-STR-01', name: 'Synthetic strain 1', species: 11 },
  { id: 22, code: 'QA-STR-02', name: 'Synthetic strain 2', species: 11 },
  { id: 23, code: 'QA-STR-03', name: 'Synthetic strain 3', species: 12 },
];
const probe = {
  id: 501,
  code: 'QA-PROBE-1',
  probe_type: 'temperature',
  location: 'Synthetic rack',
  is_active: true,
  is_collected: true,
};

function zone(id, name, block, target, boxCount, probes) {
  const connected = probes.length > 0;
  return {
    id,
    name,
    block,
    zone_type: 'aquarium',
    organization: org,
    target_temperature_c: target,
    capacity: 12,
    salinity_psu: null,
    is_active: true,
    box_count: boxCount,
    box_codes: [],
    current_polyp_totals: { polyp_count: boxCount * 10, unknown_box_count: 0 },
    latest_temperature: null,
    latest_salinity: null,
    probes,
    probe_monitoring: {
      has_collected_probes: connected,
      last_reading_at: connected
        ? new Date(now - HOUR / 6).toISOString()
        : null,
      manual_entry_available: !connected,
      fallback_after_hours: 6,
    },
    thermal_monitoring: {
      zone_id: id,
      mean_temperature_c: connected ? 15.2 : null,
      target_temperature_c: target,
      rounded_deviation_c: connected ? '0.2' : null,
      deviation_level: connected ? 'normal' : null,
      series: [],
    },
  };
}

const zones = [
  zone(31, 'Synthetic Cool Zone', blocks[0], '15.0', 3, [probe]),
  zone(32, 'Synthetic Warm Zone', blocks[1], '22.0', 0, []),
  zone(33, 'Synthetic Spare Zone', blocks[0], '15.0', 0, []),
];
const summaryZone = (id) => ({ id, name: zones.find((z) => z.id === id).name });
const boxes = [
  [901, 11, 21, 0, 0],
  [902, 11, 22, 24, 3],
  [903, 12, 23, 8, 0],
].map(([id, speciesId, strainId, polyps, ephyrae], index) => {
  const boxSpecies = species.find(({ id }) => id === speciesId);
  const strain = strains.find(({ id }) => id === strainId);
  return {
    id,
    global_id: null,
    global_code: `QA-LOC-${id}`,
    local_code: `Rack ${index + 1}`,
    box_number: String(index + 1).padStart(3, '0'),
    status: 'active',
    organization: org,
    species: boxSpecies,
    strain: { ...strain, species: boxSpecies },
    thermal_zone: summaryZone(31),
    entered_on: '2026-09-01',
    current_location_started_at: `2026-09-0${index + 2}T09:00:00Z`,
    first_measurement_on: '2026-09-01',
    last_measurement_on: '2026-10-12',
    latest_measurement: {
      id: id * 10,
      measured_on: '2026-10-12',
      polyp_count: polyps,
      polyp_count_estimated: false,
      ephyrae_count: ephyrae,
      ephyrae_count_estimated: false,
      salinity_psu: null,
      notes: '',
      user_identity: null,
    },
    current_polyp_state: { polyp_count: polyps, measured_on: '2026-10-12' },
    latest_salinity_psu: null,
    planned_weekday: null,
  };
});

function movement(direction, index, relatedZone) {
  const box = boxes[index % boxes.length];
  return {
    location_id: 7000 + index,
    event_type: direction,
    occurred_at: new Date(now - (index + 1) * 26 * HOUR).toISOString(),
    box_id: box.id,
    box_code: box.global_code,
    box_status: 'active',
    related_zone_id: relatedZone?.id ?? null,
    related_zone_name: relatedZone?.name ?? null,
  };
}

const weeks = ['2026-09-21', '2026-09-28', '2026-10-05', '2026-10-12'].map(
  (week_start, index) => ({
    week_start,
    iso_year: 2026,
    iso_week: 39 + index,
    entry_count: [2, 0, 1, 3][index],
    exit_count: [0, 1, 1, 0][index],
  }),
);
const summaries = {
  31: {
    recent_arrivals: [0, 1, 2].map((index) =>
      movement('arrival', index, summaryZone(32)),
    ),
    recent_departures: [movement('departure', 3, summaryZone(33))],
    weeks,
  },
  32: {
    recent_arrivals: [],
    recent_departures: [],
    weeks: weeks.map((week) => ({ ...week, entry_count: 0, exit_count: 0 })),
  },
};
const histories = {
  31: {
    arrival: summaries[31].recent_arrivals,
    departure: summaries[31].recent_departures,
  },
  32: { arrival: [], departure: [] },
};

const pageOf = (results) => ({
  count: results.length,
  next: null,
  previous: null,
  results,
});
const devices = {
  desktop: { width: 1440, height: 1000 },
  tablet: { width: 960, height: 600 },
  phone: { width: 390, height: 844 },
};

function profileFor(grouping, language = 'en', role = 'lab_technician') {
  return {
    id: 1,
    email: 'locations@example.test',
    first_name: '',
    last_name: '',
    is_superuser: false,
    interface_language: language,
    locations_grouping: grouping,
    active_organization: org,
    organizations: [org],
    available_languages: [],
    memberships: [
      {
        organization: org,
        role,
        role_label: role === 'viewer' ? 'Viewer' : 'Technician',
        is_responsable: false,
      },
    ],
  };
}

// Raw observations every 15 minutes, the shape the 24-hour default requests.
function probeReadings(zoneId, params) {
  const start = Date.parse(params.get('start'));
  const end = Date.parse(params.get('end'));
  const step = 15 * 60_000;
  const points = [];
  const sources = [];
  for (let time = Math.ceil(start / step) * step; time <= end; time += step) {
    const value = Number((15 + Math.sin(time / (3 * HOUR)) * 0.6).toFixed(2));
    points.push([time, value, null, null]);
    sources.push([[time, null, value.toFixed(2), 1, value, value, time]]);
  }
  const current = zones.find(({ id }) => id === zoneId);
  return {
    zone_id: zoneId,
    start: params.get('start'),
    end: params.get('end'),
    resolution_minutes: 1,
    coverage_complete: true,
    target_temperature_c: current.target_temperature_c,
    monitoring: current.probe_monitoring,
    probes: current.probes.length
      ? [
          {
            id: probe.id,
            code: probe.code,
            location: probe.location,
            is_active: true,
            external_channel: 1,
            sampling_interval_seconds: 900,
            points,
            point_sources: sources,
          },
        ]
      : [],
  };
}

// A one-shot response gate avoids racing a timer when capturing busy states.
function responseGates() {
  const pending = new Map();
  return {
    hold(key) {
      assert(!pending.has(key), `Already holding ${key}`);
      const { promise, resolve: release } = Promise.withResolvers();
      pending.set(key, { promise, release });
      return release;
    },
    async take(key) {
      const gate = pending.get(key);
      if (!gate) return undefined;
      try {
        return await gate.promise;
      } finally {
        pending.delete(key);
      }
    },
    releaseAll() {
      for (const { release } of pending.values()) release();
    },
  };
}

function gateKey(url) {
  const path = url.pathname;
  if (
    path === '/api/thermal-zones/' &&
    url.searchParams.has('include_box_codes')
  )
    return 'locations';
  if (/\/history\/summary\/$/.test(path)) return 'summary';
  if (/\/history\/$/.test(path)) return 'history';
  return path;
}

async function mockRequests(context, page, origin, state, gates, diagnostics) {
  const expectedErrors = new Set();
  page.on('pageerror', (error) => diagnostics.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (
      expectedErrors.has(message.location().url) &&
      message.text().includes('503')
    )
      return;
    diagnostics.push(message.text());
  });
  await context.routeWebSocket('**/*', (route) => {
    if (new URL(route.url()).origin === origin.replace(/^http:/, 'ws:'))
      return route.connectToServer();
    diagnostics.push(`Unexpected WebSocket: ${route.url()}`);
    return route.close();
  });
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    const reject = () => {
      diagnostics.push(
        `Unexpected request: ${request.method()} ${request.url()}`,
      );
      return route.abort();
    };
    if (url.origin !== origin) return reject();
    if (!path.startsWith('/api/')) {
      return request.method() === 'GET' ? route.continue() : reject();
    }
    if (
      request.method() === 'POST' &&
      /^\/api\/boxes\/\d+\/access\/$/.test(path)
    )
      return json({});
    const write = /^\/api\/thermal-zones\/31\/(temperature|salinity)\/$/.exec(
      path,
    );
    if (request.method() === 'POST' && write && state.writes) {
      if (request.headers()['x-organization-id'] !== String(org.id))
        return reject();
      state.writes.push({ kind: write[1], payload: request.postDataJSON() });
      return json(zones[0]);
    }
    if (request.method() !== 'GET') return reject();
    if (path === '/api/auth/session/') return json({ demo_mode: false });
    if (path === '/api/profile/')
      return json(profileFor(state.grouping, state.language, state.role));
    const photo = emptyProfilePhotoResponse(route, path);
    if (photo) return photo;
    if (request.headers()['x-organization-id'] !== String(org.id))
      return reject();
    const error = await gates.take(gateKey(url));
    if (error) {
      expectedErrors.add(url.href);
      return json({ detail: error }, 503);
    }
    const zoneMatch = path.match(/^\/api\/thermal-zones\/(\d+)\//);
    const zoneId = zoneMatch ? Number(zoneMatch[1]) : null;
    if (path === '/api/thermal-zones/')
      return json(
        pageOf(state.stress ? [state.stress.zone, ...zones.slice(1)] : zones),
      );
    if (path === '/api/location-blocks/') return json(pageOf(blocks));
    if (path === '/api/boxes/' && url.searchParams.get('view') === 'occupancy')
      return json({ 31: { active: 3, total: 3 } });
    if (path === '/api/boxes/')
      return json(pageOf(state.stress?.boxes ?? boxes));
    if (path === '/api/dashboard/')
      return json({ stats: {}, latest_entries: [], recent_accesses: [] });
    if (path === '/api/profile/journal/') return json(pageOf([]));
    if (zoneId && path === `/api/thermal-zones/${zoneId}/`) {
      const current = zones.find(({ id }) => id === zoneId);
      return json(
        zoneId === state.stress?.zone.id ? state.stress.zone : current,
      );
    }
    if (zoneId && path.endsWith('/probe-assignments/')) {
      return json({
        probes: zones
          .find(({ id }) => id === zoneId)
          .probes.map((item) => ({
            id: item.id,
            code: item.code,
            locations: [summaryZone(zoneId)],
            assignment_id: 800 + item.id,
            valid_from: '2026-09-01T00:00:00Z',
            valid_to: null,
            placed_in: summaryZone(zoneId),
            last_reading_at: new Date(now - HOUR / 6).toISOString(),
            last_temperature_c: '15.2',
          })),
      });
    }
    if (zoneId && path.endsWith('/probe-readings/')) {
      const readings = probeReadings(zoneId, url.searchParams);
      if (state.allowTemperature !== undefined)
        readings.monitoring = {
          ...readings.monitoring,
          manual_entry_available: state.allowTemperature,
        };
      return json(readings);
    }
    if (zoneId && path.endsWith('/history/summary/'))
      return json(summaries[zoneId]);
    if (zoneId && path.endsWith('/history/')) {
      const direction = url.searchParams.get('direction');
      return json(pageOf(histories[zoneId][direction]));
    }
    return reject();
  });
}

async function captureDevice(browser, origin, directory, device) {
  const context = await browser.newContext({
    viewport: devices[device],
    hasTouch: device !== 'desktop',
    isMobile: device === 'phone',
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'Europe/Paris',
    colorScheme: 'light',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const diagnostics = [];
  const gates = responseGates();
  const state = { grouping: 'temperature' };
  const files = [];
  let page;
  try {
    page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await page.clock.setFixedTime(new Date(now));
    await mockRequests(context, page, origin, state, gates, diagnostics);
    const capture = async (name, target) => {
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const align = () =>
        target?.evaluate((element) =>
          element.scrollIntoView({
            behavior: 'instant',
            block: 'start',
            inline: 'nearest',
          }),
        );
      const file = `${device}-${name}.png`;
      let previous;
      for (let attempt = 0; attempt < 6; attempt++) {
        await align();
        const png = await (target ?? page).screenshot({
          animations: 'disabled',
          caret: 'hide',
        });
        if (previous?.equals(png)) {
          await writeFile(join(directory, file), png);
          files.push(file);
          return;
        }
        previous = png;
      }
      throw new Error(`Chromium did not settle for ${file}`);
    };
    const go = async (path) => {
      await page.goto(`${origin}${path}`, { waitUntil: 'commit' });
    };
    const settle = () => page.waitForLoadState('networkidle');

    // Directory: loading, error and retry, then each grouping.
    let finish = gates.hold('locations');
    await go('/zones');
    await page
      .locator('.zone-overview-shell .page-loader.is-visible')
      .waitFor();
    await capture('directory-loading');
    finish('Synthetic locations request failed.');
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await retry.waitFor();
    await capture('directory-error');
    await retry.click();
    await page
      .locator('.zone-overview')
      .getByText(/^15(\.0)? °C \(2\)$/)
      .waitFor();
    await settle();
    await capture('directory-temperature');
    state.grouping = 'block';
    await go('/zones');
    await page
      .locator('.zone-overview')
      .getByText('Synthetic Block A (2)', { exact: true })
      .waitFor();
    await settle();
    await capture('directory-block');

    // Location sheet with boxes and probes; movement summary loading and error.
    finish = gates.hold('summary');
    await go('/zones/31');
    const chart = page.locator('.zone-probe-chart-section');
    await chart.locator('.probe-series-line').waitFor();
    const recent = page.locator('.zone-recent-movements');
    await recent.waitFor();
    await capture('sheet-summary-loading', recent);
    finish('Synthetic summary request failed.');
    await recent.locator('.zone-movement-state button').waitFor();
    await capture('sheet-summary-error', recent);
    await recent.locator('.zone-movement-state button').click();
    await recent.locator('.zone-movement-flow-chart').waitFor();
    await settle();
    await page.evaluate(() => window.scrollTo(0, 0));
    await capture('sheet');
    const entryButton = page.getByRole('button', {
      name: 'Record',
      exact: true,
    });
    if (await entryButton.isVisible()) await entryButton.click();
    await capture('sheet-entry');
    if (await entryButton.isVisible()) await page.keyboard.press('Escape');
    // A shorter phone header moves the chart vertically. Compare the same chart
    // at a common document origin so Chromium uses the same SVG raster phase.
    await chart.evaluate((element) => {
      const y = window.scrollY + element.getBoundingClientRect().top;
      element.style.marginBlockStart = `${Math.ceil(y / innerHeight) * innerHeight - y}px`;
    });
    try {
      await capture('sheet-chart', chart);
    } finally {
      await chart.evaluate((element) => {
        element.style.marginBlockStart = '';
      });
    }
    await capture('sheet-movements', recent);
    await chart.locator('.zone-probe-range-button').click();
    const popover = page.locator('.zone-probe-range-popover');
    await popover.waitFor();
    await capture('picker-open', popover);
    const [startInput, endInput] = await popover.locator('input').all();
    await startInput.fill('2026-10-14T10:00');
    await endInput.fill('2026-10-13T10:00');
    await popover.locator('button[type="submit"]').click();
    await popover.locator('.inline-error').waitFor();
    await capture('picker-error', popover);
    await page.keyboard.press('Escape');
    await popover.waitFor({ state: 'detached' });

    // Location sheet without boxes, probes or movements.
    await go('/zones/32');
    await page.locator('.zone-probe-chart-section').waitFor();
    await page.locator('.zone-recent-movements .muted').first().waitFor();
    await settle();
    await capture('sheet-empty');
    await capture(
      'sheet-empty-chart',
      page.locator('.zone-probe-chart-section'),
    );
    await capture(
      'sheet-empty-movements',
      page.locator('.zone-recent-movements'),
    );

    // The box link is stable across the old directory and the new table.
    await go('/zones/31/boxes');
    await page.getByRole('link', { name: boxes[0].global_code }).waitFor();
    await settle();
    await capture('boxes');

    // Movement history: loading, error, both directions, empty.
    finish = gates.hold('history');
    await go('/zones/31/history?direction=arrival');
    const history = page.locator('.zone-movement-history-section');
    await history.waitFor();
    await capture('history-loading');
    finish('Synthetic history request failed.');
    await history.locator('.zone-movement-state button').waitFor();
    await capture('history-error');
    await history.locator('.zone-movement-state button').click();
    await history.locator('.zone-movement-row').first().waitFor();
    await settle();
    await capture('history-arrival');
    await history
      .locator('.zone-movement-direction-switch button.is-departure')
      .click();
    await history.locator('.zone-movement-row.is-departure').first().waitFor();
    await settle();
    await capture('history-departure');
    await go('/zones/32/history?direction=departure');
    await page.locator('.zone-movement-history-section .muted').waitFor();
    await settle();
    await capture('history-empty');
  } catch (error) {
    // Keep the failing state as local evidence; it is never compared.
    await page
      ?.screenshot({ path: join(directory, `${device}-failure.png`) })
      .catch(() => undefined);
    throw error;
  } finally {
    gates.releaseAll();
    await context.close();
    if (diagnostics.length) console.error(diagnostics.join('\n'));
  }
  assert.deepEqual(diagnostics, [], 'Unexpected browser errors or requests');
  return files;
}

async function verifyBoxList(browser, origin, directory) {
  const viewports = [
    { width: 390, height: 844 },
    { width: 468, height: 844 },
    { width: 768, height: 600 },
    { width: 1024, height: 800 },
    { width: 1440, height: 1000 },
  ];
  const copy = {
    fr: { title: 'Boîtes présentes', polyps: 'Polypes', sortBy: 'Trier par' },
    ja: {
      title: 'この設置場所にある容器',
      polyps: 'ポリプ',
      sortBy: '並べ替え',
    },
  };
  for (const language of Object.keys(copy)) {
    for (const viewport of viewports) {
      const phone = viewport.width <= 468;
      const hasTouch = viewport.width <= 1024;
      const context = await browser.newContext({
        viewport,
        hasTouch,
        isMobile: phone,
        locale: language,
        timezoneId: 'Europe/Paris',
        serviceWorkers: 'block',
      });
      const diagnostics = [];
      const gates = responseGates();
      const title =
        language === 'ja'
          ? '合成標本を保管する非常に長い設置場所の名称'.repeat(4)
          : 'Armoire de contrôle des spécimens synthétiques '
              .repeat(4)
              .trimEnd();
      const stress = {
        zone: { ...zones[0], name: title },
        boxes: [
          boxes[0],
          {
            ...boxes[1],
            global_code: 'QA-LOC-LONG-CODE-'.repeat(4),
            species: {
              ...boxes[1].species,
              scientific_name:
                language === 'ja'
                  ? '合成標本の非常に長い種名'.repeat(5)
                  : 'Synthetica '.concat('Longunbrokensyntheticname'.repeat(4)),
            },
            current_polyp_state: { polyp_count: 2147483647 },
            latest_measurement: {
              ...boxes[1].latest_measurement,
              ephyrae_count: 2147483647,
            },
          },
          {
            ...boxes[2],
            current_polyp_state: { polyp_count: null },
            latest_measurement: null,
            current_location_started_at: null,
          },
        ],
      };
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(15_000);
        await page.clock.setFixedTime(new Date(now));
        const state = { grouping: 'temperature', language, stress };
        await mockRequests(context, page, origin, state, gates, diagnostics);
        const url = `${origin}/zones/31/boxes`;
        if (viewport.width === 1440 && language === 'fr') {
          const failBoxes = gates.hold('/api/boxes/');
          await page.goto(url, { waitUntil: 'commit' });
          await page.locator('.zone-page .page-loader.is-visible').waitFor();
          failBoxes('Synthetic Box list request failed.');
          const retry = page.getByRole('button', {
            name: 'Réessayer',
            exact: true,
          });
          await retry.click();
        } else {
          await page.goto(url);
        }
        const table = page.getByRole('table', { name: copy[language].title });
        const rows = table.getByRole('row');
        await table
          .getByRole('link', { name: stress.boxes[1].global_code })
          .waitFor();
        assert.equal(await rows.count(), 4);
        assert.equal(await table.getByRole('columnheader').count(), 5);
        assert.equal(
          await table.getAttribute('data-layout'),
          phone ? 'cards' : 'table',
        );
        assert.equal(
          await page.getByRole('heading', { name: title, exact: true }).count(),
          1,
        );
        const overflow = await page.locator('.zone-page').evaluate((root) => {
          const nodes = [
            root,
            ...root.querySelectorAll(
              'h1, [role="table"], [role="row"]:not(.sr-only), [role="rowheader"], [role="cell"], [role="row"]:not(.sr-only) [role="columnheader"], [role="rowheader"] a',
            ),
          ];
          return nodes
            .filter((node) => node.scrollWidth > node.clientWidth + 1)
            .map((node) => node.textContent.slice(0, 100));
        });
        assert.deepEqual(
          overflow,
          [],
          `Overflow in ${language} at ${viewport.width}px`,
        );
        const sort = table.getByRole('button', {
          name: copy[language].polyps,
          exact: true,
        });
        const code = table.getByRole('link', { name: boxes[0].global_code });
        await code.scrollIntoViewIfNeeded();
        const identity = await code.evaluate((link, touch) => {
          const bounds = link.getBoundingClientRect();
          const species = link.nextElementSibling.getBoundingClientRect();
          const x = bounds.left + Math.min(bounds.width / 2, 22);
          const touchPoints = [bounds.top - 6, species.bottom + 5];
          return {
            gap: species.top - bounds.bottom,
            height: species.bottom - bounds.top + 11,
            hit:
              !touch ||
              touchPoints.every(
                (y) => document.elementFromPoint(x, y)?.closest('a') === link,
              ),
          };
        }, hasTouch);
        assert(identity.gap <= 2, 'Code and species stay together');
        if (hasTouch) {
          assert(
            identity.hit && identity.height >= 44,
            'The touch target includes the identity and its padding',
          );
        }
        if (phone) {
          const select = page.getByRole('combobox', {
            name: copy[language].sortBy,
          });
          assert.equal(await select.inputValue(), 'species');
          assert.equal(await table.getByRole('button').count(), 0);
          assert(
            (await select.boundingBox()).height >= 44,
            'Select touch target',
          );
          await select.selectOption('polyps');
        } else if (hasTouch) {
          assert((await sort.boundingBox()).height >= 44, 'Sort touch target');
          await sort.tap();
        } else {
          await table.getByRole('button').first().focus();
          await page.keyboard.press('Tab');
          assert(
            await sort.evaluate((button) => {
              const style = getComputedStyle(button);
              return (
                button === document.activeElement &&
                button.matches(':focus-visible') &&
                style.boxShadow !== 'none'
              );
            }),
            'Sort focus indicator',
          );
          await page.keyboard.press('Space');
        }
        assert.equal(
          await rows
            .nth(1)
            .getByRole('cell')
            .first()
            .getByText('2147483647', { exact: true })
            .count(),
          1,
        );
        if (phone) {
          const reverse = page.getByRole('button', {
            name:
              language === 'fr'
                ? 'Passer au tri croissant'
                : '昇順に切り替える',
          });
          assert(
            (await reverse.boundingBox()).height >= 44,
            'Reverse touch target',
          );
          await reverse.tap();
        } else await sort.press('Space');
        assert.equal(
          await rows.nth(1).getByRole('link').textContent(),
          boxes[0].global_code,
        );
        assert.equal(
          await rows.last().getByRole('link').textContent(),
          boxes[2].global_code,
        );
        state.stress = undefined;
        await page.goto(url);
        await table.getByRole('link', { name: boxes[0].global_code }).waitFor();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        await page.screenshot({
          path: join(directory, `${language}-${viewport.width}-box-list.png`),
          animations: 'disabled',
        });
        if (viewport.width === 1440) {
          await page.goto(`${origin}/zones/32/boxes`);
          await page.locator('.zone-page [role="status"]').waitFor();
          assert.equal(await page.getByRole('table').count(), 0);
        }
        await verifyLocationEntryMenu({
          page,
          origin,
          state,
          gates,
          language,
          viewport,
          hasTouch,
          directory,
        });
      } finally {
        gates.releaseAll();
        await context.close();
      }
      assert.deepEqual(
        diagnostics,
        [],
        'Unexpected browser errors or requests',
      );
      console.log(`Box list: ${language} ${viewport.width}px passed`);
    }
  }
}

async function captureProject(
  browser,
  root,
  outDir,
  directory,
  verify = false,
) {
  // Exercise the emitted lazy CSS chunks, not the development style injection order.
  await build({
    root,
    envDir: false,
    build: { outDir, emptyOutDir: true },
    logLevel: 'warn',
  });
  const server = await preview({
    root,
    configFile: false,
    envDir: false,
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0 },
  });
  try {
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    const files = [];
    for (const device of Object.keys(devices)) {
      files.push(...(await captureDevice(browser, origin, directory, device)));
    }
    if (verify) await verifyBoxList(browser, origin, directory);
    return files;
  } finally {
    await server.close();
  }
}

async function main(output, ref = 'origin/main') {
  const mainRef = (
    await runFile(
      'git',
      ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
      { cwd: repo },
    )
  ).stdout.trim();
  const evidence = output
    ? resolve(output)
    : await mkdtemp(join(tmpdir(), 'polypbase-locations-pixels-'));
  if (output) await mkdir(evidence);
  console.log(`Locations pixel evidence: ${evidence}`);
  const temp = await mkdtemp(join(tmpdir(), 'polypbase-locations-source-'));
  let browser;
  try {
    const archive = join(temp, 'main.tar');
    const tree = join(temp, 'main');
    await mkdir(tree);
    await runFile(
      'git',
      ['archive', '--output', archive, mainRef, 'frontend'],
      { cwd: repo },
    );
    await runFile('tar', ['-xf', '../main.tar'], { cwd: tree });
    const reference = join(tree, 'frontend');
    const lock = 'package-lock.json';
    assert(
      (await readFile(join(reference, lock))).equals(
        await readFile(join(frontend, lock)),
      ),
      'Archived main and the checkout must use the same frontend lockfile',
    );
    await symlink(
      join(frontend, 'node_modules'),
      join(reference, 'node_modules'),
      'junction',
    );

    const [before, after, diff] = ['main', 'branch', 'diff'].map((name) =>
      join(evidence, name),
    );
    await Promise.all(
      [before, after, diff].map((directory) => mkdir(directory)),
    );
    browser = await chromium.launch({
      args: [
        '--disable-background-networking',
        '--proxy-server=http://127.0.0.1:1',
        '--disable-gpu',
        '--disable-gpu-rasterization',
        '--disable-partial-raster',
        '--disable-skia-runtime-opts',
        '--num-raster-threads=1',
        '--force-color-profile=srgb',
        '--run-all-compositor-stages-before-draw',
      ],
    });
    console.log(`Chromium ${browser.version()}; archived main ${mainRef}`);
    const baseline = await captureProject(
      browser,
      reference,
      join(temp, 'vite-main'),
      before,
    );
    const current = await captureProject(
      browser,
      frontend,
      join(temp, 'vite-branch'),
      after,
      true,
    );
    assert.deepEqual(current, baseline, 'Capture lists must match');
    const decoder = await browser.newPage();
    const changedSurfaces =
      /^(?:desktop|tablet|phone)-(?:boxes|sheet|sheet-entry|sheet-empty)\.png$/;
    let changed = 0;
    for (const file of baseline) {
      const count = await comparePixels(
        decoder,
        join(before, file),
        join(after, file),
        join(diff, file),
      );
      if (count && !changedSurfaces.test(file)) changed++;
      console.log(`${file}: ${count} different pixels`);
    }
    assert.equal(
      changed,
      0,
      `${changed} unrelated captures differ; see ${diff}`,
    );
    console.log(
      `${baseline.filter((file) => !changedSurfaces.test(file)).length} unrelated captures match exactly`,
    );
  } finally {
    await browser?.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

const { values } = parseArgs({
  options: {
    help: { type: 'boolean' },
    ref: { type: 'string' },
    output: { type: 'string' },
  },
});
if (values.help) {
  console.log(
    'Usage: node scripts/qa-locations-css-browser.mjs [--ref REVISION] [--output NEW_DIRECTORY]',
  );
  console.log(
    'Captures archived main and the current checkout serially, then compares every RGBA pixel.',
  );
} else {
  await main(values.output, values.ref);
}
