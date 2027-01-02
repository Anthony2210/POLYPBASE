// From frontend/: node --test scripts/qa-overview-movements-browser.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { chromium, firefox } from 'playwright';
import { createServer } from 'vite';
import { emptyProfilePhotoResponse } from './fixtures/profile-photo.mjs';
import {
  assertChartWindow,
  assertCompactLegend,
} from './chart-window-browser.mjs';

const alpha = { id: 41, name: 'Synthetic Alpha Lab', slug: 'synthetic-alpha' };
const beta = { id: 42, name: 'Synthetic Beta Lab', slug: 'synthetic-beta' };
const today = '2026-10-03';
const cutoff = '2026-07-03';
const earliest = '2026-01-03';
const emptyPage = { count: 0, next: null, previous: null, results: [] };
const startupTimeout = 15_000;

function zone(id, name) {
  return {
    id,
    name,
    zone_type: 'stabilized',
    target_temperature_c: null,
    capacity: null,
    is_active: true,
  };
}

const oldZone = zone(1, 'Synthetic Intake');
const originZone = zone(2, 'Synthetic Origin');
const transferZone = zone(3, 'Synthetic Transfer');
const destinationZone = zone(4, 'Synthetic Destination');
const derivedZone = zone(5, 'Synthetic Location Only');

function move(
  id,
  moved_at,
  from_thermal_zone,
  to_thermal_zone,
  kind = 'ordinary',
) {
  return {
    id,
    kind,
    revision: 1,
    from_thermal_zone,
    to_thermal_zone,
    moved_at,
    notes: '',
    user: null,
    user_identity: null,
  };
}

const initialPlacement = move(
  30,
  '2026-01-04T09:00:00Z',
  null,
  originZone,
  'initial_location',
);
const olderMove = move(
  31,
  '2026-03-04T10:00:00Z',
  null,
  oldZone,
  'reactivation',
);
const morningMove = move(32, '2026-09-09T06:00:00Z', originZone, transferZone);
const eveningMove = move(
  33,
  '2026-09-09T18:00:00Z',
  transferZone,
  destinationZone,
  'unclassified',
);
const qualification = move(
  34,
  '2026-08-28T11:00:00Z',
  null,
  originZone,
  'qualification',
);
const fullyMaskedMove = move(35, '2026-09-16T13:14:15Z', null, null);
const recentMoves = [eveningMove, morningMove, qualification];
const movements = [...recentMoves, olderMove, initialPlacement];
const measurements = [earliest, cutoff, '2026-09-01', '2026-10-01'].map(
  (date, index) => ({
    date,
    polyp_count: index * 3,
    ephyrae_count: 0,
    salinity_psu: null,
  }),
);
const locations = [
  {
    id: 51,
    thermal_zone: oldZone,
    starts_at: olderMove.moved_at,
    ends_at: '2026-08-25T10:00:00Z',
  },
  {
    id: 52,
    thermal_zone: derivedZone,
    starts_at: '2026-08-25T10:00:00Z',
    ends_at: null,
  },
].map((location) => ({ ...location, end_date_unknown: false, notes: '' }));

// Synthetic reconstructed move between ISO weeks 7 and 12 of 2026 (December 7,
// 2026 decision: the Overview draws the box page's markers).
const observation = (reading_id, iso_week, week_start, temperature) => ({
  reading_id,
  biological_measurement_id: reading_id,
  iso_year: 2026,
  iso_week,
  week_start,
  environment_temperature_c: temperature,
  association_status: 'confirmed',
  sources: [],
});
const historicalTransition = {
  id: 'historical-transition:synthetic',
  policy: 'synthetic',
  provenance: 'historical_tracking_environment_observations',
  status: 'established',
  box_id: 901,
  box_code: 'QA-ALPHA-901',
  box_status: 'active',
  source_box_labels: [],
  from_environment_c: '15.0',
  to_environment_c: '20.0',
  from_thermal_zone: { id: oldZone.id, name: oldZone.name },
  to_thermal_zone: { id: originZone.id, name: originZone.name },
  origin_observation: observation(7001, 7, '2026-02-09', '15.0'),
  destination_observation: observation(7002, 12, '2026-03-16', '20.0'),
  interval: {
    starts_on: '2026-02-09',
    ends_before: '2026-03-23',
    observation_week_gap: 5,
  },
  physical_occurrence_known: false,
  representation: null,
  blockers: [],
  adds_location_history: true,
};

// Box history deactivation event, as GET /history/ returns it.
const deactivationEvent = {
  id: 'lifecycle:9001',
  kind: 'deactivation',
  temporal_precision: 'exact',
  occurred_at: '2026-02-20T08:00:00Z',
  iso_year: 2026,
  iso_week: 8,
  from_thermal_zone: { id: oldZone.id, name: oldZone.name },
  to_thermal_zone: null,
  actor: null,
  provenance: 'lifecycle_audit',
  evidence: { paired_movement_id: null, lifecycle_pairing_reliable: false },
  reconciliation_status: 'recorded',
  recorded_movement_id: null,
  can_correct: false,
  notes: '',
};

function overviewBox(isAlpha, partial, redacted, historical = false) {
  const visibleMoves = (partial ? recentMoves : movements).map((movement) => {
    if (!redacted) return movement;
    if (movement === morningMove) return { ...movement, to_thermal_zone: null };
    if (movement === eveningMove)
      return { ...movement, from_thermal_zone: null };
    return movement;
  });
  if (redacted) visibleMoves.unshift(fullyMaskedMove);
  return {
    // Reuse the box id across synthetic contexts to catch id-keyed client state.
    id: 901,
    earliest_biological_measurement_on: earliest,
    latest_biological_measurement_on: measurements.at(-1).date,
    global_code: isAlpha ? 'QA-ALPHA-901' : 'QA-BETA-901',
    species_name: 'Synthetic species',
    species_id: 14,
    strain_code: 'QA-STRAIN',
    planned_weekday: null,
    weekly_status: 'no_day',
    recorded_current_week: true,
    missed_weeks: [],
    tracked_in_app: true,
    current_polyp_state: {
      polyp_count: 9,
      revision: 'synthetic',
      source: null,
    },
    thermal_zone: isAlpha ? derivedZone : null,
    locations: isAlpha ? locations : [],
    movements: isAlpha ? visibleMoves : [],
    historical_transitions: isAlpha && historical ? [historicalTransition] : [],
    lifecycle_events: isAlpha && historical ? [deactivationEvent] : [],
    measurements: partial ? measurements.slice(1) : measurements,
    temperatures: [],
  };
}

function weeklyBox(
  template,
  id,
  planned_weekday,
  weekly_status,
  missed_weeks = [],
) {
  return {
    ...template,
    id,
    global_code: `QA-ALPHA-${id}`,
    planned_weekday,
    weekly_status,
    missed_weeks,
    recorded_current_week: false,
    earliest_biological_measurement_on: null,
    latest_biological_measurement_on: null,
    thermal_zone: null,
    locations: [],
    movements: [],
    measurements: [],
  };
}

let vite, server, cacheDir, evidenceDir, browser, origin;
before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'polypbase-overview-vite-'));
  if (process.env.POLYPBASE_OVERVIEW_EVIDENCE_DIR) {
    evidenceDir = process.env.POLYPBASE_OVERVIEW_EVIDENCE_DIR;
    await mkdir(evidenceDir, { recursive: true });
  } else if (process.env.POLYPBASE_OVERVIEW_SCREENSHOTS === '1') {
    evidenceDir = await mkdtemp(join(tmpdir(), 'polypbase-overview-evidence-'));
    console.log(`Overview screenshots: ${evidenceDir}`);
  }
  server = createHttpServer();
  // Use neither the project's .env files nor its Vite API proxy.
  vite = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)),
    cacheDir,
    configFile: false,
    envDir: false,
    plugins: [react()],
    define: { __API_PROXY_ORIGIN__: 'null' },
    server: {
      middlewareMode: true,
      host: '127.0.0.1',
      ws: { server },
      watch: null,
    },
  });
  server.on('request', vite.middlewares);
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  origin = `http://127.0.0.1:${server.address().port}`;
  // The org picker can be usable before Vite has transformed the lazy Overview route.
  await vite.transformRequest('/src/components/OverviewView.tsx');
  await vite.waitForRequestsIdle();
  browser =
    process.env.POLYPBASE_OVERVIEW_FIREFOX === '1'
      ? await firefox.launch({
          proxy: { server: 'http://127.0.0.1:1', bypass: '127.0.0.1' },
        })
      : await chromium.launch({
          args: [
            '--disable-background-networking',
            '--proxy-server=http://127.0.0.1:1',
          ],
        });
});

after(async () => {
  await browser?.close();
  await vite?.close();
  if (server?.listening)
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  if (cacheDir) await rm(cacheDir, { recursive: true, force: true });
});

async function openOverview(
  t,
  {
    tablet = false,
    phone = false,
    width = phone ? 390 : tablet ? 960 : 1440,
    partial = false,
    redacted = false,
    historical = false,
    weekly = false,
    printVolume = false,
    admin = false,
    scopedDelayMs = 0,
    storedOrganizationId = null,
    planningGate,
    plannedWeekday = null,
    beforeWeekdayPatch,
    chartBatchGate,
    failFirstChartBatch = false,
    noActiveBoxes = false,
    expiredPlanningDate = null,
    waitForChart = true,
  } = {},
) {
  const context = await browser.newContext({
    viewport: { width, height: phone ? 844 : tablet ? 600 : 1000 },
    hasTouch: tablet || phone,
    locale: 'en-US',
    timezoneId: 'Europe/Paris',
    serviceWorkers: 'block',
  });
  if (storedOrganizationId != null)
    await context.addInitScript(
      ([key, value]) => window.localStorage.setItem(key, value),
      ['polypbase.activeOrganizationId', String(storedOrganizationId)],
    );
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await page.clock.setFixedTime(new Date(`${today}T12:00:00Z`));
  const unexpected = [],
    errors = [],
    overviewRequests = [],
    planningRefreshes = [],
    chartBatchRequests = [],
    detailRequests = [],
    weekdayPatches = [];
  let allowPlanningPreviewTemperatures = false;
  let observeChartBatchRequest;
  const chartBatchStarted = new Promise((resolve) => {
    observeChartBatchRequest = resolve;
  });
  const plannedDays = new Map();
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (
      failFirstChartBatch &&
      message.location().url.includes('chart_batch=1') &&
      message.text().includes('503 (Service Unavailable)')
    )
      return;
    if (
      expiredPlanningDate &&
      message
        .location()
        .url.includes(`reference_date=${expiredPlanningDate}`) &&
      message.text().includes('400 (Bad Request)')
    )
      return;
    errors.push(message.text());
  });
  t.after(async () => {
    await context.close();
    assert.deepEqual(unexpected, [], 'Unexpected requests were blocked');
    assert.deepEqual(errors, [], 'Browser errors');
  });
  await context.routeWebSocket('**/*', (route) => {
    if (new URL(route.url()).origin === origin.replace(/^http:/, 'ws:'))
      return route.connectToServer();
    unexpected.push(`WebSocket ${route.url()}`);
    return route.close();
  });
  function overviewSetpoints(orgId) {
    if (!redacted || orgId !== alpha.id) return [];
    const localFill = (
      zone,
      intervalStart,
      intervalEnd,
      temperature,
      bounds,
    ) => ({
      id: `synthetic-fill-${zone.id}`,
      source_kind: 'zone_setpoint',
      zone_id: zone.id,
      zone_name: zone.name,
      iso_year: 2026,
      iso_week: 37,
      interval_start: intervalStart,
      interval_end: intervalEnd,
      temperature_c: temperature,
      ...bounds,
    });
    return [
      localFill(originZone, '2026-09-07', '2026-09-09', '0', {
        display_ends_at: morningMove.moved_at,
      }),
      localFill(destinationZone, '2026-09-09', '2026-09-13', '15', {
        display_starts_at: eveningMove.moved_at,
      }),
    ];
  }
  function overviewSnapshot(orgId) {
    const box = overviewBox(orgId === alpha.id, partial, redacted, historical);
    if (plannedWeekday != null && orgId === alpha.id) {
      box.planned_weekday = plannedWeekday;
      box.weekly_status = 'recorded';
    }
    const results = noActiveBoxes ? [] : [box];
    const counters = {
      to_record: 0,
      done: noActiveBoxes ? 0 : 1,
      anomalies: 0,
    };
    if (weekly && orgId === alpha.id) {
      results.push(
        weeklyBox(box, 902, 6, 'due_today'),
        weeklyBox(box, 903, null, 'missed', ['2026-W40', '2026-W39']),
        weeklyBox(box, 904, 7, 'upcoming'),
      );
      counters.to_record = 1;
      counters.anomalies = 2;
      for (const entry of results) {
        if (!plannedDays.has(entry.id)) continue;
        entry.planned_weekday = plannedDays.get(entry.id);
        if (entry.recorded_current_week) entry.weekly_status = 'recorded';
        else if (entry.planned_weekday === 6) {
          entry.weekly_status = 'due_today';
          counters.to_record++;
        } else if (entry.missed_weeks.length) entry.weekly_status = 'missed';
      }
    }
    if (printVolume && orgId === alpha.id) {
      for (let location = 1; location <= 3; location++) {
        for (let index = 1; index <= 42; index++) {
          const id = 1000 + location * 100 + index;
          results.push({
            ...weeklyBox(box, id, index === 42 ? 7 : 6, 'upcoming'),
            global_code: `DEMO-${location}-${String(index).padStart(2, '0')}`,
            thermal_zone: zone(20 + location, `Demo Rack ${location}`),
          });
        }
      }
    }
    return {
      planning: {
        reference_date: today,
        current_week: '2026-W40',
        previous_week: '2026-W39',
        counters,
      },
      results,
    };
  }
  function compactPlanning(planning, results) {
    return {
      planning,
      results: results.map(
        ({
          id,
          planned_weekday,
          weekly_status,
          missed_weeks,
          recorded_current_week,
        }) => ({
          id,
          planned_weekday,
          weekly_status,
          missed_weeks,
          recorded_current_week,
        }),
      ),
    };
  }
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    // Hold the scoped bootstrap reads so the overview response can land first,
    // reproducing the concurrent load the organization switch starts.
    const delayScoped = () =>
      scopedDelayMs > 0
        ? new Promise((resolve) => setTimeout(resolve, scopedDelayMs))
        : Promise.resolve();
    const orgId = Number(request.headers()['x-organization-id']);
    const reject = () => {
      unexpected.push(
        `${request.method()} ${request.url()} (organization ${orgId})`,
      );
      return route.abort();
    };
    if (url.origin !== origin) return reject();
    const weekdayPatch = /^\/api\/boxes\/(90[1-4])\/planned-weekday\/$/.exec(
      path,
    );
    if (
      weekdayPatch &&
      request.method() === 'PATCH' &&
      admin &&
      orgId === alpha.id
    ) {
      const boxId = Number(weekdayPatch[1]);
      const payload = request.postDataJSON();
      weekdayPatches.push({ boxId, payload });
      assert.equal(url.searchParams.get('return'), 'minimal');
      await beforeWeekdayPatch?.(boxId, payload.planned_weekday);
      plannedDays.set(boxId, payload.planned_weekday);
      return route.fulfill({ status: 204 });
    }
    if (request.method() !== 'GET') return reject();
    const photo = emptyProfilePhotoResponse(route, path);
    if (photo) return photo;
    if (path === '/api/auth/session/') return json({ demo_mode: true });
    if (path === '/api/profile/')
      return json({
        id: 1,
        email: 'overview@example.test',
        first_name: '',
        last_name: '',
        is_superuser: false,
        interface_language: 'en',
        active_organization: alpha,
        organizations: [alpha, beta],
        available_languages: [],
        memberships: [alpha, beta].map((organization) => ({
          organization,
          role: admin ? 'admin' : 'lab_technician',
          role_label: admin ? 'Admin' : 'Technician',
          is_responsable: false,
        })),
      });
    if (path.startsWith('/api/')) {
      if (orgId !== alpha.id && orgId !== beta.id) return reject();
      if (path === '/api/institution/settings/')
        return json({ time_zone: 'Europe/Paris' });
      if (path === '/api/dashboard/')
        return delayScoped().then(() =>
          json({ stats: {}, latest_entries: [], recent_accesses: [] }),
        );
      if (path === '/api/thermal-zones/')
        return delayScoped().then(() => json(emptyPage));
      if (path === '/api/overview/active-boxes/') {
        const planningOnly = url.searchParams.get('planning_only') === '1';
        const chartBatch = url.searchParams.get('chart_batch') === '1';
        if (url.search === '?planning_only=1') {
          planningRefreshes.push(orgId);
          const { planning, results } = overviewSnapshot(orgId);
          return json(compactPlanning(planning, results));
        }
        if (
          url.searchParams.get('months') !== '3' ||
          url.searchParams.get('history') !== 'full'
        )
          return reject();
        const { planning, results } = overviewSnapshot(orgId);
        if (planningOnly) {
          overviewRequests.push(orgId);
          assert.equal(url.searchParams.get('projection'), 'page');
          const stale = expiredPlanningDate && overviewRequests.length === 1;
          const referenceDate = stale ? expiredPlanningDate : today;
          await planningGate;
          return json({
            months: 3,
            history_start_date: stale ? '2026-07-01' : cutoff,
            history_end_date: referenceDate,
            complete_history: !partial,
            planning: { ...planning, reference_date: referenceDate },
            results: results.map((box) => ({
              id: box.id,
              earliest_biological_measurement_on:
                box.earliest_biological_measurement_on,
              latest_biological_measurement_on:
                box.latest_biological_measurement_on,
              global_code: box.global_code,
              species_id: box.species_id,
              species_name: box.species_name,
              strain_code: box.strain_code,
              planned_weekday: box.planned_weekday,
              weekly_status: box.weekly_status,
              recorded_current_week: box.recorded_current_week,
              missed_weeks: box.missed_weeks,
              thermal_zone: box.thermal_zone,
            })),
          });
        }
        if (chartBatch) {
          assert.equal(url.searchParams.get('projection'), 'charts');
          assert.equal(url.searchParams.get('temperature_format'), 'shared');
          const referenceDate = url.searchParams.get('reference_date');
          if (expiredPlanningDate && chartBatchRequests.length === 0) {
            assert.equal(referenceDate, expiredPlanningDate);
          } else {
            assert.equal(referenceDate, today);
          }
          const boxIds = url.searchParams
            .get('box_ids')
            .split(',')
            .map((id) => Number(id));
          const knownZoneIds = (url.searchParams.get('known_zone_ids') ?? '')
            .split(',')
            .filter(Boolean)
            .map(Number);
          chartBatchRequests.push({
            orgId,
            boxIds,
            knownZoneIds,
            referenceDate,
          });
          observeChartBatchRequest();
          if (expiredPlanningDate && referenceDate === expiredPlanningDate)
            return json({ reference_date: 'Invalid reference date.' }, 400);
          await chartBatchGate;
          if (failFirstChartBatch && chartBatchRequests.length === 1)
            return json({ detail: 'Synthetic chart load failure' }, 503);
          const ids = new Set(boxIds);
          const chartBoxes = results
            .filter((box) => ids.has(box.id))
            .map((box) => ({
              id: box.id,
              earliest_biological_measurement_on:
                box.earliest_biological_measurement_on,
              locations: box.locations,
              movements: box.movements,
              measurements: box.measurements,
              historical_transitions: box.historical_transitions,
              lifecycle_events: box.lifecycle_events,
              temperature_periods: box.locations.map((location) => ({
                zone_id: location.thermal_zone.id,
                zone_name: location.thermal_zone.name,
                start: location.starts_at.slice(0, 10),
                end: location.ends_at?.slice(0, 10) ?? today,
              })),
              historical_temperatures: [],
              temperature_setpoints:
                box.id === 901 ? overviewSetpoints(orgId) : [],
            }));
          const temperaturesByZone = {};
          for (const box of chartBoxes) {
            for (const { zone_id } of box.temperature_periods) {
              if (!knownZoneIds.includes(zone_id))
                temperaturesByZone[zone_id] =
                  zone_id === derivedZone.id
                    ? [
                        {
                          date: today,
                          average_temperature_c: 0,
                          min_temperature_c: 0,
                          max_temperature_c: 0,
                          computed_from_probes: true,
                          probe_started: true,
                        },
                      ]
                    : [];
            }
          }
          return json({
            months: 3,
            history_start_date: cutoff,
            history_end_date: today,
            complete_history: !partial,
            results: chartBoxes,
            temperatures_by_zone: temperaturesByZone,
          });
        }
        return json({
          months: 3,
          history_start_date: cutoff,
          history_end_date: today,
          complete_history: !partial,
          planning,
          results,
        });
      }
      if (
        path === '/api/boxes/901/' &&
        (partial || admin) &&
        orgId === alpha.id
      ) {
        detailRequests.push(orgId);
        return json({
          id: 901,
          species: { scientific_name: 'Synthetic species' },
          lineage: { parents: [], children: [] },
          biological_measurements: (partial ? measurements : []).map(
            ({ date, ...point }, index) => ({
              id: index + 1,
              measured_on: date,
              ...point,
            }),
          ),
          locations,
          movements,
          temperature_history: [],
        });
      }
      if (path === '/api/boxes/901/history/' && admin && orgId === alpha.id)
        return json({ events: [] });
      if (path === '/api/boxes/901/modifications/' && orgId === alpha.id)
        return json({
          results: [],
          limit: 40,
          total_count: 0,
          has_more: false,
          next_cursor: null,
        });
      // The planning hover preview is a box chart even while the URL is /overview.
      if (
        new URL(page.url()).pathname !== '/overview' ||
        (allowPlanningPreviewTemperatures && orgId === alpha.id)
      ) {
        if (path === '/api/boxes/901/temperature-setpoints/')
          return json({ results: overviewSetpoints(orgId) });
        if (/^\/api\/boxes\/901\/(historical-)?temperatures\/$/.test(path))
          return json(emptyPage);
      }
      return reject();
    }
    if (/^\/(accounts|bac|boites)(\/|$)/.test(path)) return reject();
    return route.continue();
  });
  // `load` also waits for Vite's on-demand module transforms and dependency
  // pre-bundling, which can exceed the default navigation timeout on a cold CI
  // runner. Commit the navigation, then wait for the app's own first render.
  await page.goto(`${origin}/overview`, { waitUntil: 'commit' });
  await page
    .locator('main.app-shell, main.organization-choice-page')
    .first()
    .waitFor({ timeout: startupTimeout });
  const card = page
    .getByRole('article')
    .filter({ hasText: printVolume ? 'DEMO-1-01' : 'QA-ALPHA-901' });
  try {
    await Promise.all([
      partial
        ? page.waitForResponse(`${origin}/api/boxes/901/`, {
            timeout: startupTimeout,
          })
        : undefined,
      storedOrganizationId == null
        ? page
            .getByRole('button', { name: /^Synthetic Alpha Lab/ })
            .click({ timeout: startupTimeout })
        : undefined,
    ]);
    if (noActiveBoxes)
      await page
        .getByText('No active box tracked in the application.')
        .waitFor();
    else if (waitForChart) {
      await card.evaluate(
        (article) =>
          article.scrollIntoView({ block: 'center', behavior: 'instant' }),
        undefined,
        { timeout: startupTimeout },
      );
      await plot(card).waitFor({ timeout: startupTimeout });
    } else if (!planningGate)
      await card.getByText('Loading chart…', { exact: true }).waitFor();
  } catch (error) {
    throw new Error(
      `Overview startup did not complete (Overview requests for orgs: ${overviewRequests.join(', ') || 'none'}). Page: ${await page.locator('body').textContent()}`,
      { cause: error },
    );
  }
  return {
    page,
    card,
    overviewRequests,
    planningRefreshes,
    chartBatchRequests,
    chartBatchStarted,
    detailRequests,
    weekdayPatches,
    async withPlanningPreviewTemperatures(interact) {
      allowPlanningPreviewTemperatures = true;
      try {
        await interact();
      } finally {
        allowPlanningPreviewTemperatures = false;
      }
    },
  };
}

const plot = (card) =>
  card
    .locator('svg')
    .and(card.getByRole('group', { name: 'Record trend', exact: true }));
const markers = (card) =>
  plot(card).getByRole('button', { name: /^(Movement|Reactivation) - / });
const markerName = (timestamp, label = 'Movement') =>
  new RegExp(`^${label} - .*${timestamp} UTC$`);
const marker = (card, timestamp, label) =>
  plot(card).getByRole('button', { name: markerName(timestamp, label) });

async function expectMoves(card, count) {
  if (count > 0) await markers(card).first().waitFor();
  assert.equal(
    await markers(card).count(),
    count,
    'Visible recorded movement controls',
  );
}

async function screenshot(card, name) {
  if (evidenceDir)
    await card.screenshot({
      animations: 'disabled',
      path: join(evidenceDir, `${name}.png`),
    });
}

for (const width of [1440, 1024, 820, 390]) {
  test(`Overview planning and compact chart work at ${width}px`, async (t) => {
    const tablet = width === 820 || width === 1024;
    const phone = width === 390;
    const planning = Promise.withResolvers();
    const charts = Promise.withResolvers();
    t.after(() => {
      planning.resolve();
      charts.resolve();
    });
    const { page, card, chartBatchRequests, chartBatchStarted } =
      await openOverview(t, {
        width,
        tablet,
        phone,
        admin: true,
        planningGate: planning.promise,
        plannedWeekday: 6,
        chartBatchGate: charts.promise,
        waitForChart: false,
      });
    const skeleton = page.locator('.page-loader-overview.is-visible');
    await skeleton.waitFor();
    assert.equal(await card.count(), 0);
    planning.resolve();
    await skeleton.waitFor({ state: 'detached' });
    await page
      .getByRole('heading', { name: 'Overview', exact: true })
      .waitFor();
    await page.getByRole('button', { name: 'Done: 1' }).waitFor();
    await page.getByRole('searchbox').waitFor();
    await page.getByRole('combobox', { name: 'Group by' }).waitFor();
    await page
      .locator('.overview-list')
      .getByRole('heading', { level: 2 })
      .first()
      .waitFor();
    await card
      .getByRole('link', { name: 'QA-ALPHA-901', exact: true })
      .waitFor();
    await card
      .getByRole('link', { name: 'Synthetic species', exact: true })
      .waitFor();
    await card
      .getByRole('button', { name: derivedZone.name, exact: true })
      .waitFor();
    await card.getByText('Loading chart…', { exact: true }).waitFor();
    if (!tablet && !phone) {
      await page.getByRole('button', { name: 'Edit planning' }).waitFor();
      await page.getByRole('button', { name: 'Print' }).waitFor();
    }
    assert.equal(await plot(card).count(), 0);
    await chartBatchStarted;
    assert.deepEqual(chartBatchRequests[0], {
      orgId: alpha.id,
      boxIds: [901],
      knownZoneIds: [],
      referenceDate: today,
    });
    const start = card.getByRole('slider', {
      name: 'Start of displayed period',
    });
    const initialDate = await start.getAttribute('aria-valuetext');
    await start.press('ArrowRight');
    const pendingDate = await start.getAttribute('aria-valuetext');
    assert.notEqual(pendingDate, initialDate);
    await start.evaluate((node) => node.blur());
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const identity = card.locator('.overview-box-identity');
    assert.equal(
      await identity.evaluate((node) => getComputedStyle(node).rowGap),
      '4px',
    );
    const loadingHeight = (await card.boundingBox()).height;
    await screenshot(card, `overview-loading-${width}`);
    charts.resolve();
    await plot(card).waitFor({ timeout: startupTimeout });
    assert.equal(await start.getAttribute('aria-valuetext'), pendingDate);
    const loadedHeight = (await card.boundingBox()).height;
    t.diagnostic(
      `Card height at ${width}px: ${loadingHeight}px loading, ${loadedHeight}px loaded`,
    );
    assert.ok(
      Math.abs(loadedHeight - loadingHeight) < 1,
      'Chart arrival must not move the card',
    );
    await assertCompactLegend(card);
    await screenshot(card, `overview-compact-${width}`);
    await assertChartWindow(page, card, {
      touch: (tablet || phone) && browser.browserType().name() === 'chromium',
    });
  });
}

for (const [width, device] of [
  [1440, 'desktop'],
  [820, 'tablet'],
  [390, 'phone'],
]) {
  test(`Overview movement toggle works at ${width}px (${device})`, async (t) => {
    const tablet = device === 'tablet';
    const phone = device === 'phone';
    const { page, card } = await openOverview(t, {
      width,
      tablet,
      phone,
      historical: true,
    });
    const chart = plot(card);
    const toggle = card.getByRole('button', {
      name: 'Movements',
      exact: true,
    });
    const movementMarkers = chart.getByRole('button', {
      name: /^Movement - /,
    });
    const reconstructed = chart.getByRole('button', {
      name: /^Move - .*weeks 7 and 12 of 2026/,
    });
    const reactivation = chart.getByRole('button', {
      name: /^Reactivation - /,
    });
    const deactivation = chart.getByRole('button', {
      name: /^Deactivation - /,
    });
    await toggle.waitFor();
    const initialMovementCount = await movementMarkers.count();
    assert.ok(initialMovementCount > 0, 'Synthetic movement markers render');
    await reactivation.waitFor();
    await deactivation.waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');

    if (phone || tablet) await toggle.tap();
    else await toggle.click();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(await movementMarkers.count(), 0);
    assert.equal(await reconstructed.count(), 0);
    await reactivation.waitFor();
    await deactivation.waitFor();

    if (phone || tablet) await toggle.tap();
    else await toggle.click();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    assert.equal(await movementMarkers.count(), initialMovementCount);
    await reconstructed.waitFor();
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
      'The chart remains within the viewport',
    );
  });
}

for (const [device, options] of [
  ['desktop', {}],
  ['tablet', { tablet: true }],
  ['phone', { phone: true }],
]) {
  test(`Overview groups weekly status without replacing its charts on ${device}`, async (t) => {
    const { page, card } = await openOverview(t, { ...options, weekly: true });
    assert.equal(
      await page.getByRole('heading', { name: /^No day/ }).count(),
      0,
    );
    await page.getByRole('heading', { name: /^Sunday/ }).waitFor();
    const summary = page.getByRole('group', { name: 'Filters' });
    await summary.getByRole('button', { name: 'To record: 1' }).waitFor();
    await summary.getByRole('button', { name: 'Done: 1' }).waitFor();
    const anomalies = summary.getByRole('button', { name: 'Anomalies: 2' });
    const toRecord = page.locator('article.is-to-record');
    await plot(toRecord).waitFor();
    await screenshot(page, `weekly-${device}`);
    await screenshot(toRecord, `to-record-${device}`);
    if (device === 'desktop') await anomalies.press('Enter');
    else await anomalies.tap();
    const missed = page.locator('article.is-missed');
    await plot(missed).waitFor();
    await screenshot(missed, `missed-${device}`);
    assert.equal(await page.getByText(/Missing records?:/).count(), 0);
    assert.equal(await page.getByText(/\d{4}-W\d{2}/).count(), 0);
    assert.equal(
      await page.getByRole('button', { name: 'Edit planning' }).count(),
      0,
    );
    assert.equal(
      await page.getByRole('button', { name: 'Print', exact: true }).count(),
      0,
    );
    assert.equal(await page.locator('.overview-print-plan').count(), 0);
    assert.equal(await page.getByRole('article').count(), 1);
    const grouping = page.getByRole('combobox', { name: 'Group by' });
    await grouping.selectOption('species');
    await page.getByRole('heading', { name: 'Synthetic species' }).waitFor();
    await grouping.selectOption('none');
    assert.equal(
      await page.getByRole('heading', { name: 'Synthetic species' }).count(),
      0,
    );
    await summary.getByRole('button', { name: 'Anomalies: 2' }).click();
    await card.scrollIntoViewIfNeeded();
    await plot(card).waitFor();
    assert.equal(await page.getByRole('article').count(), 4);
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    );
  });
}

for (const [device, options] of [
  ['tablet', { tablet: true }],
  ['wide touch tablet', { tablet: true, width: 1024 }],
  ['phone', { phone: true }],
]) {
  test(`Overview hides planning actions but keeps species links for admins on ${device}`, async (t) => {
    const { page, card } = await openOverview(t, {
      ...options,
      admin: true,
      weekly: true,
    });
    const heading = page.locator('.overview-heading');
    assert.equal(
      await heading.getByRole('button', { name: 'Edit planning' }).count(),
      0,
    );
    assert.equal(
      await heading.getByRole('button', { name: 'Print' }).count(),
      0,
    );
    assert.equal(await page.locator('.overview-print-plan').count(), 0);
    // Admins are members too, so the shared species page remains available.
    assert.equal(await cardSpeciesLinks(page), 4);
    assert.ok(await card.isVisible());
    if (device === 'tablet') await screenshot(page, 'planning-tablet');
  });
}

test('Overview assigns directly without a popup on desktop', async (t) => {
  const {
    page,
    overviewRequests,
    weekdayPatches,
    withPlanningPreviewTemperatures,
  } = await openOverview(t, { admin: true, weekly: true });
  const heading = page.locator('.overview-heading');
  const toggle = heading.getByRole('button', { name: 'Edit planning' });
  await heading.getByRole('heading', { level: 1 }).waitFor();
  await heading.getByRole('button', { name: 'Print' }).waitFor();
  await toggle.waitFor();
  assert.equal(await cardSpeciesLinks(page), 4);
  await screenshot(page, 'planning-desktop');
  await toggle.press('Enter');
  const picker = page.getByRole('group', {
    name: 'Record day: QA-ALPHA-901',
  });
  await picker.waitFor();
  const filters = page.getByRole('region', { name: 'Filters' });
  await filters.getByRole('searchbox').waitFor();
  assert.equal(await page.getByRole('article').count(), 0);
  await withPlanningPreviewTemperatures(async () => {
    const dialog = page.getByRole('dialog', { name: 'QA-ALPHA-901' });
    const sources = [
      'temperatures',
      'historical-temperatures',
      'temperature-setpoints',
    ];
    await Promise.all([
      ...sources.map((source) =>
        page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === `/api/boxes/901/${source}/` &&
            response.ok(),
        ),
      ),
      page.getByRole('link', { name: 'QA-ALPHA-901', exact: true }).hover(),
    ]);
    await dialog.waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await page.mouse.move(0, 0);
  });
  assert.equal(await page.getByRole('checkbox').count(), 0);
  assert.equal(await page.getByRole('article').count(), 0);
  const requestsBefore = overviewRequests.length;
  await picker
    .getByRole('button', { name: 'No record day' })
    .press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  assert.deepEqual(weekdayPatches, []);
  const planningRead = page.waitForResponse(
    (response) =>
      response.ok() &&
      new URL(response.url()).searchParams.get('projection') === 'page',
  );
  await page.keyboard.press('Enter');
  await picker
    .getByRole('button', { name: 'Saturday', pressed: true })
    .and(page.locator('button:enabled'))
    .waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  assert.deepEqual(weekdayPatches, [
    { boxId: 901, payload: { planned_weekday: 6 } },
  ]);
  await planningRead;
  assert.ok(overviewRequests.length > requestsBefore);
  const secondPicker = page.getByRole('group', {
    name: 'Record day: QA-ALPHA-903',
  });
  const saturday = secondPicker.getByRole('button', { name: 'Saturday' });
  await saturday.press('Enter');
  await secondPicker
    .getByRole('button', { name: 'Saturday', pressed: true })
    .and(page.locator('button:enabled'))
    .waitFor();
  await toggle.click();
  await page.getByRole('button', { name: 'To record: 2' }).waitFor();
  await page
    .getByRole('combobox', { name: 'Group by' })
    .selectOption('location');
  const groupedCard = page
    .locator('article.is-missed')
    .filter({ hasText: 'QA-ALPHA-903' });
  await groupedCard.getByText('Saturday', { exact: true }).waitFor();
  assert.equal(
    await groupedCard
      .getByRole('group', { name: 'Record day: QA-ALPHA-903' })
      .count(),
    0,
  );
  await toggle.click();
  await secondPicker.getByRole('button', { name: 'No record day' }).click();
  await secondPicker
    .getByRole('button', { name: 'No record day', pressed: true })
    .and(page.locator('button:enabled'))
    .waitFor();
  await toggle.click();
  await page.getByRole('button', { name: 'To record: 1' }).waitFor();
  await groupedCard.getByText('no day', { exact: true }).waitFor();
  assert.equal(weekdayPatches.length, 3);
  assert.ok(overviewRequests.length > requestsBefore);
  await verifyPlanningPdf(page);
});

test('Overview keeps weekday controls and species ink steady during queued saves', async (t) => {
  const firstWrite = Promise.withResolvers();
  const latestWrite = Promise.withResolvers();
  const { page, weekdayPatches, planningRefreshes } = await openOverview(t, {
    admin: true,
    weekly: true,
    beforeWeekdayPatch: (boxId, day) => {
      if (boxId === 901)
        return day === 1 ? firstWrite.promise : latestWrite.promise;
    },
  });
  await page.getByRole('button', { name: 'Edit planning' }).click();
  const first = page.getByRole('group', { name: 'Record day: QA-ALPHA-901' });
  const second = page.getByRole('group', { name: 'Record day: QA-ALPHA-903' });
  await first.waitFor();
  const groupOf = (picker) =>
    picker.evaluate(
      (node) =>
        node.closest('li').closest('section').querySelector('h2').textContent,
    );
  const originalGroup = await groupOf(first);
  const species = page.locator('li .box-species-name');
  const speciesPresentation = () =>
    species.evaluateAll((links) =>
      links.map((link) => {
        const layers = [];
        for (let node = link; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (style.opacity !== '1' || style.filter !== 'none')
            layers.push([style.opacity, style.filter]);
        }
        return {
          color: getComputedStyle(link).color,
          ink: getComputedStyle(link.parentElement).color,
          layers,
        };
      }),
    );
  const assertUndimmed = async () => {
    assert.equal(
      await page
        .locator('fieldset[aria-label^="Record day:"]:disabled')
        .count(),
      0,
    );
    assert.ok(
      await page
        .locator('fieldset[aria-label^="Record day:"] button')
        .evaluateAll((buttons) =>
          buttons.every((button) => getComputedStyle(button).opacity === '1'),
        ),
    );
    const names = await speciesPresentation();
    assert.equal(names.length, 4);
    for (const { color, ink, layers } of names) {
      assert.equal(color, ink);
      assert.deepEqual(layers, []);
    }
    return names.map(({ color }) => color);
  };
  // Ignore the route's initial entrance, not any opacity changes during saves.
  await page.waitForFunction(() => {
    const workspace = document.querySelector('.workspace-page');
    return workspace && getComputedStyle(workspace).opacity === '1';
  });
  const inkBefore = await assertUndimmed();
  await first.getByRole('button', { name: 'Monday' }).click();
  await first.getByRole('button', { name: 'Tuesday' }).click();
  await first.getByRole('button', { name: 'Wednesday' }).click();
  await second.getByRole('button', { name: 'Thursday' }).click();
  await first
    .getByRole('button', { name: 'Wednesday', pressed: true })
    .waitFor();
  const firstStatus = first.locator('..').getByRole('status');
  await firstStatus.getByText('Saving...').waitFor({ state: 'attached' });
  assert.deepEqual(await assertUndimmed(), inkBefore);
  assert.equal(await groupOf(first), originalGroup);
  assert.equal(planningRefreshes.length, 0);
  await screenshot(page, 'weekday-saving');
  assert.deepEqual(
    weekdayPatches
      .filter(({ boxId }) => boxId === 901)
      .map(({ payload }) => payload.planned_weekday),
    [1],
  );
  const latestStarted = page.waitForRequest(
    (request) =>
      request.method() === 'PATCH' &&
      request.postDataJSON()?.planned_weekday === 3,
  );
  firstWrite.resolve();
  await latestStarted;
  assert.equal(await groupOf(first), originalGroup);
  assert.equal(planningRefreshes.length, 0);
  latestWrite.resolve();
  await firstStatus.getByText('Day saved.').waitFor({ state: 'attached' });
  await page.getByRole('heading', { name: 'Wednesday', exact: true }).waitFor();
  assert.equal(await groupOf(first), 'Wednesday');
  assert.equal(await groupOf(second), 'Thursday');
  assert.deepEqual(await assertUndimmed(), inkBefore);
  assert.equal(planningRefreshes.length, 1);
  await screenshot(page, 'weekday-saved');
  await firstStatus.getByText('Day saved.').waitFor({ state: 'detached' });
  assert.deepEqual(await assertUndimmed(), inkBefore);
});

function cardSpeciesLinks(page) {
  return page
    .getByRole('article')
    .getByRole('link', { name: 'Synthetic species' })
    .count();
}

test('Overview distinguishes no results from no active boxes', async (t) => {
  const { page } = await openOverview(t);
  await page.getByRole('searchbox').fill('NO-MATCH-000');
  await page.getByText('No living box to display.').waitFor();
  assert.equal(await page.getByRole('article').count(), 0);
  await screenshot(page, 'no-results');

  const empty = await openOverview(t, { noActiveBoxes: true });
  assert.equal(await empty.page.getByRole('article').count(), 0);
  await screenshot(empty.page, 'no-active-boxes');
});

test('Overview shows an inline chart error and retries the failed batch', async (t) => {
  const gate = Promise.withResolvers();
  t.after(() => gate.resolve());
  const { card, page } = await openOverview(t, {
    waitForChart: false,
    failFirstChartBatch: true,
    chartBatchGate: gate.promise,
  });
  gate.resolve();
  const error = card
    .getByRole('alert')
    .filter({ hasText: 'Could not load this chart.' });
  await error.waitFor();
  assert.equal(
    await error.evaluate((node) => getComputedStyle(node).position),
    'absolute',
  );
  await screenshot(page, 'chart-error');
  await error.getByRole('button', { name: 'Retry' }).click();
  await plot(card).waitFor();
  await error.waitFor({ state: 'detached' });
});

async function openPlanningPrint(page) {
  await page.evaluate(() => {
    document.body.removeAttribute('data-print-called');
    window.print = () => document.body.setAttribute('data-print-called', 'yes');
  });
  await page.getByRole('button', { name: 'Print', exact: true }).click();
  await page.locator('body[data-print-called="yes"]').waitFor();
  await page.emulateMedia({ media: 'print' });
  const sheet = page.locator('.overview-print-plan');
  await sheet
    .getByRole('heading', { name: 'Weekly record schedule' })
    .waitFor();
  return sheet;
}

async function verifyPlanningPdf(page) {
  const sheet = await openPlanningPrint(page);
  assert.deepEqual(await sheet.getByRole('columnheader').allTextContents(), [
    'Saturday',
    'Sunday',
  ]);
  assert.deepEqual(await sheet.getByRole('rowheader').allTextContents(), [
    'Synthetic Location Only',
    'No location',
  ]);
  const [located, unlocated] = (await sheet.getByRole('row').all()).slice(1);
  assert.deepEqual(await located.getByRole('listitem').allTextContents(), [
    'QA-ALPHA-901',
  ]);
  assert.deepEqual(await unlocated.getByRole('listitem').allTextContents(), [
    'QA-ALPHA-902',
    'QA-ALPHA-904',
  ]);
  assert.equal(await located.getByRole('cell').last().textContent(), '');
  assert.equal(
    await sheet.locator('header p').textContent(),
    'Synthetic Alpha Lab',
  );
  assert.doesNotMatch(await sheet.textContent(), /28 September|4 October 2026/);
  assert.equal(await sheet.getByText('QA-ALPHA-903').count(), 0);
  assert.equal(await sheet.getByText('QA-ALPHA-901').count(), 1);
  assert.equal(await page.getByRole('article').count(), 0);
  const footer = sheet
    .locator('footer')
    .filter({ hasText: /^Printed on 3 Oct 2026$/ });
  await footer.waitFor();
  assert.equal(
    await footer.evaluate((node) => getComputedStyle(node).position),
    'fixed',
  );
  await screenshot(page, 'overview-print');
  assert.equal(await planningPdfPages(page, 'planning-print.pdf'), 1);
  await page.emulateMedia({ media: 'screen' });
}

async function planningPdfPages(page, filename) {
  const pdf = await page.pdf({
    preferCSSPageSize: true,
    displayHeaderFooter: true,
    ...(evidenceDir ? { path: join(evidenceDir, filename) } : {}),
  });
  const source = pdf.toString('latin1');
  const sizes = [...source.matchAll(/\/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/g)];
  const pages = (source.match(/\/Type\s+\/Page\b/g) ?? []).length;
  assert.equal(sizes.length, pages);
  for (const [, width, height] of sizes) {
    assert.ok(
      Math.abs(Number(width) - 842) < 3 && Math.abs(Number(height) - 595) < 3,
      `Expected A4 landscape, got ${width} × ${height} pt`,
    );
  }
  return pages;
}

test('Overview print paginates a dense planning on A4 landscape', async (t) => {
  const { page } = await openOverview(t, { admin: true, printVolume: true });
  const sheet = await openPlanningPrint(page);
  assert.deepEqual(await sheet.getByRole('columnheader').allTextContents(), [
    'Saturday',
    'Sunday',
  ]);
  assert.deepEqual(await sheet.getByRole('rowheader').allTextContents(), [
    'Demo Rack 1',
    'Demo Rack 2',
    'Demo Rack 3',
  ]);
  for (const row of (await sheet.getByRole('row').all()).slice(1)) {
    assert.equal(
      await row.getByRole('cell').first().getByRole('listitem').count(),
      41,
    );
    assert.equal(
      await row.evaluate((node) => getComputedStyle(node).breakInside),
      'avoid',
    );
  }
  assert.equal(
    await sheet
      .locator('thead')
      .evaluate((node) => getComputedStyle(node).display),
    'table-header-group',
  );
  // Paper layout can cross the desktop breakpoint while print media is active.
  await page.setViewportSize({ width: 960, height: 600 });
  assert.equal(await planningPdfPages(page, 'planning-print-multipage.pdf'), 3);
  await page.emulateMedia({ media: 'screen' });
  await sheet.waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: 'Print', exact: true }).waitFor();
});

test('Overview reloads planning and restarts charts after its reference date expires', async (t) => {
  const expiredPlanningDate = '2026-10-01';
  const { card, overviewRequests, chartBatchRequests } = await openOverview(t, {
    expiredPlanningDate,
  });
  await plot(card).waitFor();
  assert.deepEqual(overviewRequests, [alpha.id, alpha.id]);
  assert.deepEqual(
    chartBatchRequests.map(({ referenceDate }) => referenceDate),
    [expiredPlanningDate, today],
  );
  assert.deepEqual(chartBatchRequests[1].knownZoneIds, []);
});

test('Overview desktop shows recorded moves and filters them with the range control', async (t) => {
  const { page, card } = await openOverview(t);
  const start = card.getByRole('slider', { name: 'Start of displayed period' });
  const initialStart = await start.getAttribute('aria-valuenow');
  await screenshot(card, 'desktop-full-range');
  for (let week = 0; week < 28; week += 1)
    await start.press('Shift+ArrowRight');
  assert.notEqual(await start.getAttribute('aria-valuenow'), initialStart);
  await screenshot(card, 'desktop-narrowed-range');
  await expectMoves(card, 2);
  assert.equal(await marker(card, '10:00:00', 'Reactivation').count(), 0);
  assert.equal(
    await plot(card)
      .getByRole('button', { name: /^Period change/ })
      .count(),
    0,
  );

  await marker(card, '06:00:00').press('Enter');
  const morning = page.getByRole('group', { name: markerName('06:00:00') });
  await morning
    .getByText('Synthetic Origin → Synthetic Transfer', { exact: true })
    .waitFor();
  await marker(card, '18:00:00').press('Enter');
  const evening = page.getByRole('group', { name: markerName('18:00:00') });
  await evening
    .getByText('Synthetic Transfer → Synthetic Destination', { exact: true })
    .waitFor();
  await screenshot(card, 'desktop-movement-detail');

  await start.press('Home');
  assert.equal(await start.getAttribute('aria-valuenow'), initialStart);
  await marker(card, '10:00:00', 'Reactivation').waitFor();
  await expectMoves(card, 3);
  assert.equal(
    await plot(card)
      .getByRole('button', { name: /09:00:00 UTC$/ })
      .count(),
    0,
    'The recorded initial placement is not a chart marker',
  );
  assert.equal(
    await plot(card)
      .getByRole('button', { name: /11:00:00 UTC$/ })
      .count(),
    0,
    'The recorded qualification is not a chart marker',
  );
});

test('Overview keeps cross-organization markers even when both endpoints are hidden', async (t) => {
  const { page, card } = await openOverview(t, { redacted: true });
  await expectMoves(card, 4);

  const curve = plot(card).locator('path.bio-trend-line.is-temperature');
  await curve.waitFor({ state: 'attached' });
  const path = await curve.getAttribute('d');
  const spans = [...path.matchAll(/M([\d.]+),[\d.]+H([\d.]+)/g)];
  assert.equal(spans.length, 2);
  assert.doesNotMatch(path, /[LV]/, 'The path must not bridge the masked stay');
  const markerX = async (timestamp) =>
    marker(card, timestamp).evaluate(
      (node) => node.transform.baseVal.getItem(0).matrix.e,
    );
  assert.ok(
    Math.abs(Number(spans[0][2]) - (await markerX('06:00:00'))) < 0.001,
  );
  assert.ok(
    Math.abs(Number(spans[1][1]) - (await markerX('18:00:00'))) < 0.001,
  );
  assert.ok(Number(spans[0][2]) < Number(spans[1][1]));

  for (const [timestamp, visibleZone] of [
    ['06:00:00', originZone.name],
    ['18:00:00', destinationZone.name],
  ]) {
    const control = marker(card, timestamp);
    assert.equal(await control.count(), 1);
    await control.press('Enter');
    const tooltip = page.getByRole('group', { name: markerName(timestamp) });
    await tooltip.getByText(visibleZone, { exact: true }).waitFor();
    assert.doesNotMatch(await tooltip.textContent(), /Synthetic Transfer|→/);
    assert.doesNotMatch(
      await control.getAttribute('aria-label'),
      /Synthetic Transfer/,
    );
  }
  const hidden = marker(card, '13:14:15');
  await hidden.press('Enter');
  const tooltip = page.getByRole('group', { name: markerName('13:14:15') });
  await tooltip.waitFor();
  assert.match(await tooltip.textContent(), /^Move on /);
  assert.doesNotMatch(await tooltip.textContent(), /Synthetic|→/);
});

test('Overview touch tablet reveals a recorded move without an origin', async (t) => {
  const { page, card } = await openOverview(t, { tablet: true });
  assert.equal(
    await page.evaluate(() => matchMedia('(pointer: coarse)').matches),
    true,
  );
  await screenshot(card, 'tablet-full-range');
  await expectMoves(card, 3);
  await plot(card).scrollIntoViewIfNeeded();
  const hitArea = marker(card, '10:00:00', 'Reactivation').locator(
    '.bio-trend-event-hit-area',
  );
  const point = await hitArea.evaluate((line) => {
    const y = (line.y1.baseVal.value + line.y2.baseVal.value) / 2;
    const { x, y: screenY } = new DOMPoint(0, y).matrixTransform(
      line.getScreenCTM(),
    );
    return { x, y: screenY };
  });
  await page.touchscreen.tap(point.x, point.y);
  const tooltip = page.getByRole('group', {
    name: markerName('10:00:00', 'Reactivation'),
  });
  await tooltip
    .getByText('Entry into Synthetic Intake', { exact: true })
    .waitFor();
  await screenshot(card, 'tablet-movement-detail');
});

test('Overview movement controls follow the selected organization', async (t) => {
  const { page, card, overviewRequests } = await openOverview(t);
  await page
    .getByRole('button', { name: /Polypbase Synthetic Alpha Lab/ })
    .click();
  await page.getByRole('menuitem', { name: /Synthetic Beta Lab/ }).click();
  const betaCard = page.getByRole('article').filter({ hasText: 'QA-BETA-901' });
  await plot(betaCard).waitFor();
  assert.equal(await card.count(), 0);
  await expectMoves(betaCard, 0);
  await page
    .getByRole('button', { name: /Polypbase Synthetic Beta Lab/ })
    .click();
  await page.getByRole('menuitem', { name: /Synthetic Alpha Lab/ }).click();
  await plot(card).waitFor();
  assert.deepEqual(overviewRequests, [alpha.id, beta.id, alpha.id]);
  await expectMoves(card, 3);
});

test('Overview partial history restores older moves from box detail', async (t) => {
  const { card, detailRequests } = await openOverview(t, { partial: true });
  assert.deepEqual(detailRequests, [alpha.id]);
  await marker(card, '10:00:00', 'Reactivation').waitFor();
  await expectMoves(card, 3);
});

test('Overview keeps its data across the organization switch', async (t) => {
  // The switch loads the scoped reads and the overview concurrently. Holding the
  // scoped reads back makes the overview response land first, so the switch must
  // not discard it and force a second read.
  const { card, overviewRequests } = await openOverview(t, {
    scopedDelayMs: 400,
  });
  await expectMoves(card, 3);
  assert.deepEqual(overviewRequests, [alpha.id]);
});

test('Overview keeps its data on a resolved first load', async (t) => {
  // A stored active organization resolves the first load directly, so the
  // overview and the scoped reads run concurrently without the chooser.
  const { card, overviewRequests } = await openOverview(t, {
    storedOrganizationId: alpha.id,
    scopedDelayMs: 400,
  });
  await expectMoves(card, 3);
  assert.deepEqual(overviewRequests, [alpha.id]);
});

test('Overview draws the reconstructed historical move like the box page', async (t) => {
  const { page, card } = await openOverview(t, { historical: true });
  const reconstructed = plot(card).getByRole('button', {
    name: /^Move - .*weeks 7 and 12 of 2026/,
  });
  await reconstructed.waitFor();
  assert.equal(await reconstructed.count(), 1);
  await screenshot(card, 'desktop-historical-movement');
  // Recorded markers are unchanged next to the reconstructed one.
  await marker(card, '10:00:00', 'Reactivation').waitFor();
  // The box page deactivation marker is drawn on the Overview too.
  await plot(card)
    .getByRole('button', { name: /^Deactivation - .*08:00:00 UTC$/ })
    .waitFor();
  await reconstructed.press('Enter');
  await page
    .getByRole('group', { name: /^Move - .*weeks 7 and 12 of 2026/ })
    .getByText('Synthetic Intake → Synthetic Origin', { exact: true })
    .first()
    .waitFor();
});
