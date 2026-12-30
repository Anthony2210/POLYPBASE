// From frontend/: node scripts/qa-exports-css-browser.mjs [--ref REVISION] [--output NEW_DIRECTORY]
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
import { comparePixels } from './visual-pixels.mjs';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const repo = resolve(frontend, '..');
const runFile = promisify(execFile);
const today = '2026-10-15';
const start = '2026-09-01';
const readingDates = ['2026-09-07', '2026-09-21', '2026-10-05'];
const org = { id: 41, name: 'Synthetic Export Lab', slug: 'synthetic-export' };
const species = [
  { id: 11, name: 'Synthetic species Alpha' },
  { id: 12, name: 'Synthetic species Beta' },
];
const zones = [
  { id: 31, name: 'Synthetic Cool Zone', organization_id: org.id },
  { id: 32, name: 'Synthetic Warm Zone', organization_id: org.id },
];
const options = {
  organizations: [org],
  species,
  strains: species.map(({ id, name }, index) => ({
    id: 21 + index,
    code: `QA-STRAIN-${index + 1}`,
    species_id: id,
    species_name: name,
  })),
  boxes: species.map(({ id }, index) => ({
    id: 901 + index,
    global_code: `QA-EXPORT-90${index + 1}`,
    local_code: `Rack ${index + 1}`,
    species_id: id,
    strain_id: 21 + index,
    thermal_zone_id: zones[index].id,
    organization_id: org.id,
  })),
  zones,
};
const profile = {
  id: 1,
  email: 'exports@example.test',
  first_name: '',
  last_name: '',
  is_superuser: false,
  interface_language: 'en',
  active_organization: org,
  organizations: [org],
  available_languages: [],
  memberships: [
    {
      organization: org,
      role: 'lab_technician',
      role_label: 'Technician',
      is_responsable: false,
    },
  ],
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
const paths = {
  options: '/api/exports/options/',
  eligibility: '/api/exports/eligible-boxes/',
  trend: '/api/exports/boxes/901/trend/',
  csv: '/api/exports/measurements.csv',
};

function recordsInRange(params) {
  return readingDates.filter(
    (date) =>
      date >= (params.get('date_from') ?? '') &&
      date <= (params.get('date_to') ?? today),
  );
}

// A one-shot response gate avoids racing a timer when capturing busy states.
function responseGates() {
  const pending = new Map();
  return {
    hold(path) {
      assert(!pending.has(path), `Already holding ${path}`);
      const { promise, resolve: release } = Promise.withResolvers();
      pending.set(path, { promise, release });
      return release;
    },
    async take(path) {
      const gate = pending.get(path);
      if (!gate) return undefined;
      try {
        return await gate.promise;
      } finally {
        pending.delete(path);
      }
    },
    releaseAll() {
      for (const { release } of pending.values()) release();
    },
  };
}

async function mockRequests(context, page, origin, gates, diagnostics) {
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
    if (url.origin !== origin || request.method() !== 'GET') return reject();
    if (!path.startsWith('/api/')) return route.continue();
    if (path === '/api/auth/session/') return json({ demo_mode: false });
    if (path === '/api/profile/') return json(profile);
    const photo = emptyProfilePhotoResponse(route, path);
    if (photo) return photo;
    if (request.headers()['x-organization-id'] !== String(org.id))
      return reject();

    const error = await gates.take(path);
    if (error) {
      expectedErrors.add(url.href);
      return json({ detail: error }, 503);
    }

    switch (path) {
      case '/api/dashboard/':
        return json({ stats: {}, latest_entries: [], recent_accesses: [] });
      case '/api/thermal-zones/':
      case '/api/profile/journal/':
        return json(pageOf([]));
      case '/api/overview/active-boxes/':
        if (url.searchParams.get('today_only') !== '1') return reject();
        return json({
          reference_date: today,
          results: [],
          next_planned_day: null,
        });
      case paths.options:
        return json(options);
      case paths.eligibility: {
        const dates = recordsInRange(url.searchParams);
        const selectedZones = url.searchParams
          .get('zones')
          ?.split(',')
          .map(Number);
        const boxIds = dates.length
          ? options.boxes
              .filter(
                (box) =>
                  !selectedZones || selectedZones.includes(box.thermal_zone_id),
              )
              .map((box) => box.id)
          : [];
        return json({
          box_ids: boxIds,
          latest_measurement_on_by_box: Object.fromEntries(
            boxIds.map((id) => [id, dates.at(-1)]),
          ),
          measurement_count: boxIds.length * dates.length,
        });
      }
      case paths.trend:
        return json({
          id: 901,
          locations: [],
          biological_measurements: readingDates
            .map((date, index) => ({
              id: index + 1,
              measured_on: date,
              polyp_count: [0, 32, 24][index],
              polyp_count_estimated: index === 1,
              ephyrae_count: [0, 4, 9][index],
              ephyrae_count_estimated: false,
              salinity_psu: index === 0 ? null : '34.5',
              notes: index === 1 ? 'Synthetic observation' : null,
              user_identity: null,
              period_temperature: null,
            }))
            .filter(({ measured_on }) =>
              recordsInRange(url.searchParams).includes(measured_on),
            ),
        });
      case '/api/boxes/901/history/':
        return json({ events: [] });
      case '/api/boxes/901/historical-temperatures/':
        return json(pageOf([]));
      case '/api/boxes/901/temperatures/':
        return json(
          pageOf(
            readingDates.map((date, index) => ({
              date,
              zone_id: zones[0].id,
              zone_name: zones[0].name,
              average_temperature_c: 18 + index,
              min_temperature_c: 17 + index,
              max_temperature_c: 19 + index,
              computed_from_probes: true,
              probe_started: true,
            })),
          ),
        );
      case paths.csv:
        if (
          url.searchParams.get('date_from') !== start ||
          url.searchParams.get('date_to') !== today
        )
          return reject();
        return route.fulfill({
          contentType: 'text/csv',
          headers: {
            'content-disposition':
              'attachment; filename="synthetic-weekly.csv"',
          },
          body: 'week,QA-EXPORT-901_polyps\n2026-W37,0\n',
        });
      default:
        return reject();
    }
  });
}

async function captureDesktop(page, origin, gates, capture) {
  const finishOptions = gates.hold(paths.options);
  const finishEligibility = gates.hold(paths.eligibility);
  await page.goto(`${origin}/exports`, { waitUntil: 'commit' });
  await page
    .getByRole('heading', { name: 'Export data', exact: true })
    .waitFor();
  await page.locator('.page-loader-exports.is-visible').waitFor();
  await capture('options-loading');
  finishOptions();

  // Use only the global hooks shared by archived main and the module migration.
  const exports = page.locator('.export-page');
  const review = exports.locator('.export-review');
  const preview = exports.locator('.export-preview');
  const download = review.getByRole('button', { name: 'Download CSV' });
  const enabledDownload = download.and(page.locator('button:enabled'));
  const picker = preview.getByRole('button', { name: /Analysed box/ });
  const filter = (title) =>
    exports.locator('details.export-filter').filter({
      has: page.locator('summary').getByText(title, { exact: true }),
    });
  const reload = preview.getByRole('button', { name: 'Reload', exact: true });
  await preview.locator('[role="status"][aria-busy="true"]').waitFor();
  await capture('eligibility-loading', preview);
  finishEligibility('Synthetic eligibility request failed.');
  await preview
    .getByRole('alert')
    .getByText('Synthetic eligibility request failed.')
    .waitFor();
  assert(await download.isDisabled());
  await capture('eligibility-error', preview);
  await reload.click();
  await enabledDownload.waitFor();
  await review.getByText('Weekly CSV', { exact: true }).waitFor();
  await capture('steps-default');
  await capture('weekly-format', review);

  const dateFrom = exports.getByLabel('Start date');
  const dateTo = exports.getByLabel('End date');
  await dateFrom.fill(start);
  await dateTo.fill('2026-08-31');
  await exports
    .getByText('The end date must be after the start date.')
    .waitFor();
  assert(await download.isDisabled());
  await capture('period-invalid');
  await dateTo.fill('2026-09-03');
  await review.getByText('No box matches these filters.').waitFor();
  assert(await download.isDisabled());
  await capture('eligibility-empty', review);
  await dateTo.fill(today);
  await enabledDownload.waitFor();

  for (const title of ['Species', 'Strains', 'Thermal zones', 'Boxes']) {
    await filter(title).locator('summary').click();
    await filter(title).getByRole('checkbox').first().waitFor();
  }
  await capture('filters-open', filter('Species'));
  await capture('filters-open-boxes', filter('Boxes'));
  for (const [title, name] of [
    ['Species', /Synthetic species Alpha/],
    ['Strains', /QA-STRAIN-1/],
    ['Thermal zones', 'Synthetic Cool Zone'],
    ['Boxes', /QA-EXPORT-901/],
  ]) {
    const checkbox = filter(title).getByRole('checkbox', { name });
    await checkbox.check();
    await enabledDownload.waitFor();
  }
  await filter('Thermal zones')
    .getByRole('checkbox', { name: /Also include measurements/ })
    .check();
  await enabledDownload.waitFor();
  await capture('filters-selected', filter('Thermal zones'));
  for (const title of ['Species', 'Strains', 'Thermal zones', 'Boxes'])
    await filter(title)
      .getByRole('button', { name: 'Clear', exact: true })
      .click();
  await enabledDownload.waitFor();
  for (const title of ['Species', 'Strains', 'Thermal zones', 'Boxes'])
    await filter(title).locator('summary').click();

  await picker.click();
  const search = preview.getByRole('combobox', { name: 'Search for a box' });
  await preview.getByRole('option', { name: /QA-EXPORT-902/ }).waitFor();
  await capture('box-picker-open', preview);
  await search.fill('no synthetic match');
  await preview.getByText('No box found', { exact: true }).waitFor();
  await capture('box-picker-empty', preview);
  await search.fill('QA-EXPORT-901');
  const finishTrend = gates.hold(paths.trend);
  await preview.getByRole('option', { name: /QA-EXPORT-901/ }).click();
  await preview.getByText('Loading measurements...', { exact: true }).waitFor();
  await capture('chart-loading', preview);
  finishTrend('Synthetic chart request failed.');
  await preview
    .getByRole('alert')
    .getByText('Synthetic chart request failed.')
    .waitFor();
  await capture('chart-error', preview);
  await reload.click();
  const plot = preview
    .getByRole('group', { name: 'Measurement trends', exact: true })
    .and(page.locator('svg'));
  await plot.waitFor();
  await plot.locator('[data-temperature-index="0"]').waitFor();
  await page.waitForLoadState('networkidle');
  await capture('chart', plot);
  await page.emulateMedia({ media: 'print' });
  await capture('chart-print');
  await page.emulateMedia({ media: 'screen' });

  const finishDownload = gates.hold(paths.csv);
  await download.click();
  const preparing = review.getByRole('button', { name: 'Preparing...' });
  await preparing.waitFor();
  assert(await preparing.isDisabled());
  await capture('csv-preparing', review);
  finishDownload('Synthetic CSV request failed.');
  await exports
    .getByText('Synthetic CSV request failed.', { exact: true })
    .waitFor();
  await capture('csv-error', review);
  const downloaded = page.waitForEvent('download');
  await download.click();
  assert.equal((await downloaded).suggestedFilename(), 'synthetic-weekly.csv');
  await exports
    .getByText('File downloaded : synthetic-weekly.csv', { exact: true })
    .waitFor();
  await capture('csv-success', review);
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
  const files = [];
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await page.clock.setFixedTime(new Date(`${today}T12:00:00Z`));
    await mockRequests(context, page, origin, gates, diagnostics);
    const capture = async (name, target) => {
      const expectedUrl = `${origin}/${device === 'desktop' ? 'exports' : ''}`;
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
      assert.equal(page.url(), expectedUrl, name);
      const file = `${device}-${name}.png`;
      let previous;
      for (let attempt = 0; attempt < 6; attempt++) {
        await align();
        const png = await page.screenshot({
          animations: 'disabled',
          caret: 'hide',
        });
        if (previous?.equals(png)) {
          assert.equal(page.url(), expectedUrl, name);
          await writeFile(join(directory, file), png);
          files.push(file);
          return;
        }
        previous = png;
      }
      throw new Error(`Chromium did not settle for ${file}`);
    };

    if (device === 'desktop') {
      await captureDesktop(page, origin, gates, capture);
    } else {
      await page.goto(`${origin}/exports`, { waitUntil: 'commit' });
      await page.waitForURL(`${origin}/`);
      await page
        .getByRole('heading', { name: 'Lab tracking', exact: true })
        .waitFor();
      await page.locator('.pilotage-flow').waitFor();
      const navigation = page.locator(
        device === 'tablet'
          ? '.app-shell.is-tablet-rail .tabbar'
          : '.phone-bottom-nav',
      );
      await navigation.waitFor();
      assert.equal(
        await page
          .getByRole('button', { name: 'Exports', exact: true })
          .count(),
        0,
      );
      assert.equal(await page.locator('.export-page').count(), 0);
      await page.waitForLoadState('networkidle');
      await capture('exports-redirect');
    }
  } finally {
    gates.releaseAll();
    await context.close();
    if (diagnostics.length) console.error(diagnostics.join('\n'));
  }
  assert.deepEqual(diagnostics, [], 'Unexpected browser errors or requests');
  return files;
}

async function captureProject(browser, root, outDir, directory) {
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
    : await mkdtemp(join(tmpdir(), 'polypbase-exports-pixels-'));
  if (output) await mkdir(evidence);
  console.log(`Exports pixel evidence: ${evidence}`);
  const temp = await mkdtemp(join(tmpdir(), 'polypbase-exports-source-'));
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
    );
    assert.deepEqual(current, baseline, 'Capture lists must match');
    const decoder = await browser.newPage();
    let changed = 0;
    for (const file of baseline) {
      const count = await comparePixels(
        decoder,
        join(before, file),
        join(after, file),
        join(diff, file),
      );
      if (count) changed++;
      console.log(`${file}: ${count} different pixels`);
    }
    assert.equal(
      changed,
      0,
      `${changed} of ${baseline.length} captures differ; see ${diff}`,
    );
    console.log(`${baseline.length} exact pixel matches`);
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
    'Usage: node scripts/qa-exports-css-browser.mjs [--ref REVISION] [--output NEW_DIRECTORY]',
  );
  console.log(
    'Captures archived main and the current checkout serially, then compares every RGBA pixel.',
  );
} else {
  await main(values.output, values.ref);
}
