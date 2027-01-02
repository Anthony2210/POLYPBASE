// From frontend/: node --test scripts/qa-labels-browser.mjs
// Uses Playwright without Django or any external API.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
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
  chartViewports,
} from './chart-window-browser.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const organization = { id: 42, name: 'Demo Lab', slug: 'demo-lab' };
const species = {
  id: 1,
  scientific_name: 'Chrysaora chesapeakei',
  common_name: '',
  genus_species_code: 'CCH',
};
const qrSvg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 29 29"><path d="M4 4h7v7H4z M18 4h7v7h-7z M4 18h7v7H4z M14 14h3v3h-3z M21 21h4v4h-4z"/></svg>';
const today = '2026-11-27';
const globalId = 'c0ffee00-1234-4567-89ab-0123456789ab';
const demoMovement = {
  id: 'movement:1',
  kind: 'ordinary',
  temporal_precision: 'exact',
  occurred_at: '2026-11-20T10:00:00Z',
  iso_year: 2026,
  iso_week: 47,
  from_thermal_zone: { id: 1, name: 'Demo origin' },
  to_thermal_zone: { id: 2, name: 'Demo destination' },
  actor: null,
  provenance: 'box_movement',
  evidence: {},
  reconciliation_status: 'recorded',
  recorded_movement_id: 1,
  can_correct: false,
  notes: '',
};

function measurement(id, polyp_count = 8, measured_on = today) {
  return {
    id,
    measured_on,
    polyp_count,
    ephyrae_count: 0,
    strobila_count: null,
    salinity_psu: null,
    culture_status: null,
    needs_attention: null,
    notes: null,
    user: null,
    user_identity: null,
    created_at: `${measured_on}T09:00:00Z`,
    can_edit: false,
    edit_deadline: null,
  };
}

function makeBox(
  id,
  {
    status = 'active',
    reading = measurement(id),
    strainName = 'Demo Culture',
  } = {},
) {
  const box_number = String(id).padStart(3, '0');
  return {
    id,
    organization,
    species,
    status,
    box_number,
    global_code: `ATL-CCH-1.${box_number}`,
    local_code: `CCH-1.${box_number}`,
    strain: {
      id,
      code: `CCH-ATL-${id}`,
      number: id,
      origin_code: 'ATL',
      species,
      name: strainName,
    },
    thermal_zone: null,
    entered_on: today,
    current_location_started_at: null,
    latest_measurement: reading,
    latest_salinity_psu: null,
    current_polyp_state: {
      polyp_count: reading?.polyp_count ?? null,
      revision: `demo-${id}`,
      source: reading
        ? { kind: 'measurement', id, timestamp: reading.created_at }
        : null,
    },
  };
}

const old = makeBox(199, { reading: measurement(199, 8, '2020-01-01') });
const zero = makeBox(200, { reading: measurement(200, 0) });
const named = makeBox(1, { strainName: 'Moonlight & <Blue>' });
const secondNamed = makeBox(2, { strainName: '紫色' });
const child = makeBox(201, { reading: null, strainName: null });
child.current_polyp_state = {
  polyp_count: null,
  revision: 'demo-subculture-201',
  source: {
    kind: 'subculture_initialization',
    id: 1,
    timestamp: `${today}T09:00:00Z`,
  },
};
const inactive = makeBox(202, { status: 'inactive' });
const pending = makeBox(203, { status: 'pending_review' });
const catalogue = [
  named,
  secondNamed,
  ...Array.from({ length: 196 }, (_, index) => makeBox(index + 3)),
  old,
  zero,
  child,
  inactive,
  pending,
];
const longName = makeBox(204, { strainName: 'North Pacific Rearing Group' });
const japanese = makeBox(205, { strainName: '北太平洋クラゲ' });
const overflow = makeBox(206, {
  strainName: `${'Oversized synthetic culture name '.repeat(5)}end marker`,
});
const unnamed = makeBox(207, { strainName: null });

let vite, server, cacheDir, browser, origin;
before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'polypbase-labels-qa-'));
  server = createHttpServer();
  // Do not load project env files or the app's dev-server API proxy.
  vite = await createServer({
    root,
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
  browser =
    process.env.POLYPBASE_LABELS_FIREFOX === '1'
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

function boxDetail(box) {
  return {
    ...box,
    dna_validation: null,
    can_edit_dna_validation: false,
    created_on: today,
    volume_liters: null,
    stop_reason: '',
    deactivated_on: null,
    notes: '',
    lineage: { parents: [], children: [] },
    locations: [],
    movements: [],
    biological_measurements: box.latest_measurement
      ? [
          box.latest_measurement,
          ...(box === named ? [measurement(300, 6, '2026-09-04')] : []),
        ]
      : [],
    biological_timeline: [],
    temperature_history: [],
    can_create_measurement: false,
    scan_url: `/bac/${box.global_id ?? box.id}/`,
    qr_image_url: `/boites/${box.id}/qr.svg`,
  };
}

async function demoPage(
  t,
  {
    language = 'en',
    width = 1440,
    height = 1000,
    hasTouch = false,
    boxes = catalogue,
    historyEvents = [],
    historyGate,
    permanentBox,
  } = {},
) {
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch,
    locale: language === 'ja' ? 'ja-JP' : 'en-US',
    serviceWorkers: 'block',
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await page.clock.setFixedTime(new Date(`${today}T12:00:00Z`));
  const offsets = [],
    unexpected = [],
    errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(unexpected, [], 'Unexpected requests were blocked');
    assert.deepEqual(errors, [], 'Uncaught browser errors');
  });

  await context.routeWebSocket('**/*', (route) => {
    if (new URL(route.url()).origin === origin.replace(/^http:/, 'ws:'))
      route.connectToServer();
    else {
      unexpected.push(`WebSocket ${new URL(route.url()).origin}`);
      return route.close();
    }
  });
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const json = (data) => route.fulfill({ json: data });
    const reject = () => {
      unexpected.push(`${request.method()} ${url.origin}${path}${url.search}`);
      return route.abort();
    };
    if (url.origin !== origin) return reject();
    const detailFixtures = [
      ...(permanentBox ? [permanentBox] : []),
      named,
      secondNamed,
      longName,
      japanese,
      overflow,
      unnamed,
    ];
    if (
      request.method() === 'POST' &&
      detailFixtures.some((box) => path === `/api/boxes/${box.id}/access/`)
    ) {
      return request.headers()['x-organization-id'] === String(organization.id)
        ? route.fulfill({ status: 204 })
        : reject();
    }
    if (permanentBox && path === `/api/boxes/global/${globalId}/scan/`) {
      return request.method() === 'POST' &&
        request.headers()['x-organization-id'] === String(organization.id)
        ? route.fulfill({
            status: 201,
            json: {
              id: permanentBox.id,
              global_code: permanentBox.global_code,
            },
          })
        : reject();
    }
    if (request.method() !== 'GET') return reject();
    const photo = emptyProfilePhotoResponse(route, path);
    if (photo) return photo;
    if (path === '/api/auth/session/') return json({ demo_mode: true });
    if (path === '/api/profile/')
      return json({
        id: 1,
        email: 'labels@example.test',
        first_name: '',
        last_name: '',
        is_superuser: false,
        interface_language: language,
        active_organization: organization,
        organizations: [organization],
        available_languages: [],
        memberships: [
          {
            organization,
            role: 'lab_technician',
            role_label: 'Technician',
            is_responsable: false,
          },
        ],
      });
    if (path.startsWith('/api/') || path.startsWith('/boites/')) {
      if (request.headers()['x-organization-id'] !== String(organization.id))
        return reject();
      if (permanentBox && path === `/api/boxes/global/${globalId}/`)
        return json({
          id: permanentBox.id,
          global_id: globalId,
          global_code: permanentBox.global_code,
        });
      if (path === '/api/dashboard/')
        return json({ stats: {}, latest_entries: [], recent_accesses: [] });
      if (
        permanentBox &&
        path === '/api/overview/active-boxes/' &&
        url.searchParams.get('today_only') === '1'
      )
        return json({ results: [] });
      if (permanentBox && path === '/api/profile/journal/')
        return json({
          results: [],
          timezone: url.searchParams.get('timezone'),
        });
      if (path === '/api/thermal-zones/' || path === '/api/location-blocks/')
        return json({ count: 0, next: null, previous: null, results: [] });
      if (path === '/api/exports/options/') {
        return json({
          organizations: [organization],
          species: [{ id: species.id, name: species.scientific_name }],
          strains: [
            {
              id: named.strain.id,
              code: named.strain.code,
              species_id: species.id,
              species_name: species.scientific_name,
            },
          ],
          boxes: [
            {
              id: named.id,
              global_code: named.global_code,
              local_code: named.local_code,
              species_id: species.id,
              strain_id: named.strain.id,
              thermal_zone_id: null,
              organization_id: organization.id,
            },
          ],
          zones: [],
        });
      }
      if (path === '/api/exports/eligible-boxes/')
        return json({
          box_ids: [named.id],
          latest_measurement_on_by_box: { [named.id]: today },
          measurement_count: 2,
        });
      if (path === `/api/exports/boxes/${named.id}/trend/`) {
        const { biological_measurements, locations } = boxDetail(named);
        return json({ id: named.id, biological_measurements, locations });
      }
      if (path === '/api/boxes/') {
        if (url.searchParams.get('view') === 'occupancy')
          return url.searchParams.size === 1 ? json({}) : reject();
        const view = url.searchParams.get('view');
        if (
          (view !== null && view !== 'labels') ||
          url.searchParams.get('limit') !== '100' ||
          url.searchParams.has('q')
        )
          return reject();
        const offset = Number(url.searchParams.get('offset') ?? 0);
        offsets.push(offset);
        const pageUrl = (start) =>
          `${origin}${path}?${view ? `view=${view}&` : ''}limit=100&offset=${start}`;
        return json({
          count: boxes.length,
          next: offset + 100 < boxes.length ? pageUrl(offset + 100) : null,
          previous: offset > 0 ? pageUrl(offset - 100) : null,
          results: boxes.slice(offset, offset + 100),
        });
      }
      if (
        detailFixtures.some((box) => path === `/api/boxes/${box.id}/history/`)
      ) {
        await historyGate;
        return json({ events: historyEvents });
      }
      if (
        detailFixtures.some((box) =>
          [
            `/api/boxes/${box.id}/temperatures/`,
            `/api/boxes/${box.id}/historical-temperatures/`,
          ].includes(path),
        )
      )
        return json({ count: 0, next: null, previous: null, results: [] });
      if (
        detailFixtures.some(
          (box) => path === `/api/boxes/${box.id}/temperature-setpoints/`,
        )
      )
        return json({ results: [] });
      if (
        detailFixtures.some(
          (box) => path === `/api/boxes/${box.id}/modifications/`,
        )
      )
        return json({
          results: [],
          limit: 40,
          total_count: 0,
          has_more: false,
          next_cursor: null,
        });
      const fixture = detailFixtures.find((box) =>
        [
          `/api/boxes/by-code/${box.global_code}/`,
          `/api/boxes/${box.id}/`,
          `/boites/${box.id}/qr.svg`,
        ].includes(path),
      );
      if (fixture)
        return path.startsWith('/boites/')
          ? route.fulfill({ contentType: 'image/svg+xml', body: qrSvg })
          : json(boxDetail(fixture));
      return reject();
    }
    if (/^\/(accounts|bac)(\/|$)/.test(path)) return reject();
    return route.continue();
  });
  return { page, offsets };
}

function resultFor(page, box) {
  return page.getByRole('checkbox', {
    name: new RegExp(`${box.global_code.replace('.', '\\.')}\\s*$`),
  });
}

async function openPicker(t, options) {
  const demo = await demoPage(t, options);
  await demo.page.goto(`${origin}/labels`);
  const search = demo.page.locator('.labels-page').getByRole('searchbox');
  await search.waitFor();
  return { ...demo, search };
}

for (const [width, height] of [
  [1440, 1000],
  [820, 600],
  [390, 844],
]) {
  test(`box links remain permanent after a scan or reload at ${width}px`, async (t) => {
    const permanentBox = { ...named, global_id: globalId };
    const { page } = await demoPage(t, {
      width,
      height,
      hasTouch: width < 1000,
      permanentBox,
    });
    const pageUrl = `${origin}/boxes/global/${globalId}`;
    for (const entry of [
      `/boxes/${named.global_code}`,
      `/?scan_global_box=${globalId}`,
    ]) {
      await page.goto(`${origin}${entry}`);
      await page.waitForURL(pageUrl);
      await page
        .getByRole('heading', { name: named.global_code, exact: true })
        .waitFor();
    }
    await page.reload();
    await page
      .getByRole('heading', { name: named.global_code, exact: true })
      .waitFor();
    assert.equal(page.url(), pageUrl);
    if (width > 760) {
      assert.equal(
        await page.locator('.box-hero-qr').getAttribute('title'),
        `${origin}/bac/${globalId}/`,
      );
    }
  });
}

for (const [width, height, hasTouch] of [
  [390, 844, true],
  [468, 844, true],
  [768, 900, true],
  [768, 600, true],
  [1024, 800, false],
  [1440, 1000, false],
]) {
  test(`Labels aligns with the page and clears the dock at ${width}×${height}`, async (t) => {
    const { page } = await openPicker(t, {
      width,
      height,
      hasTouch,
      language: 'fr',
    });
    const heading = page.locator('.page-heading');
    const title = heading.getByRole('heading', { level: 1 });
    const card = page.locator('.label-filter-bar');
    const list = page.locator('.label-list-section');
    const gap = async (panel) => {
      const [h1, box] = await Promise.all([
        title.boundingBox(),
        panel.boundingBox(),
      ]);
      return box.y - h1.y - h1.height;
    };
    const labelsGap = await gap(card);

    await page
      .getByRole('button', { name: 'Tout déplier', exact: true })
      .click();
    const lastRow = page.locator('.label-box-row:visible').last();
    await lastRow.waitFor();
    await page.evaluate(() =>
      window.scrollTo(0, document.scrollingElement.scrollHeight),
    );
    const [row, dock] = await Promise.all([
      lastRow.boundingBox(),
      page.locator('.label-selection-bar').boundingBox(),
    ]);
    assert.ok(
      row.y >= 0 && row.y + row.height <= dock.y,
      'The last row must be visible above the dock',
    );
    if (height > width && width <= 900) {
      const phoneNav = page.locator('[data-navigation="phone"]');
      assert.ok(
        dock.y + dock.height <= (await phoneNav.boundingBox()).y,
        'The dock must stay above phone navigation',
      );
    }

    const [frame, pageTitle] = await Promise.all([
      heading.boundingBox(),
      title.boundingBox(),
    ]);
    for (const [name, panel] of [
      ['Filter card', card],
      ['List', list],
    ]) {
      const box = await panel.boundingBox();
      assert.equal(box.x, pageTitle.x, `${name} left edge`);
      assert.equal(
        box.x + box.width,
        frame.x + frame.width,
        `${name} right edge`,
      );
    }

    const header = card.locator('header');
    const [filterTitle, count, reset] = await Promise.all([
      header.getByText('Rechercher et filtrer', { exact: true }).boundingBox(),
      header.getByText('201/201 affichées', { exact: true }).boundingBox(),
      header
        .getByRole('button', { name: 'Réinitialiser', exact: true })
        .boundingBox(),
    ]);
    for (const item of [count, reset]) {
      assert.ok(
        item.y < filterTitle.y + filterTitle.height &&
          item.y + item.height > filterTitle.y,
        'The French title, count and reset must share a line',
      );
    }

    await page.goto(`${origin}/zones`);
    const locationCard = page
      .locator('.zone-overview')
      .getByRole('region')
      .first();
    await locationCard.waitFor();
    assert.equal(
      labelsGap,
      await gap(locationCard),
      'Labels title-to-card gap compared to Locations',
    );
  });
}

for (const [language, location, allLocations] of [
  ['fr', 'Emplacement', 'Tous les emplacements'],
  ['en', 'Location', 'All locations'],
  ['ja', '設置場所', 'すべての設置場所'],
]) {
  test(`Labels localizes the all-locations option in ${language}`, async (t) => {
    const { page } = await openPicker(t, { language });
    const filter = page.getByRole('combobox', { name: location, exact: true });
    const option = filter.getByRole('option', {
      name: allLocations,
      exact: true,
    });
    assert.equal(await option.getAttribute('value'), 'all');
    assert.equal(await filter.inputValue(), 'all');
  });
}

test('Labels includes all 201 active boxes across three pages, regardless of measurement', async (t) => {
  const { page, search, offsets } = await openPicker(t);
  assert.deepEqual(offsets, [0, 100, 200]);
  const visible = [];
  for (const box of [zero, child, old, inactive, pending]) {
    await search.fill(box.global_code);
    if (await resultFor(page, box).isVisible()) visible.push(box.id);
  }
  assert.deepEqual(
    visible,
    [zero.id, child.id, old.id],
    'Only the active cases should be selectable',
  );
  await search.clear();
  await page
    .getByRole('button', { name: 'Add 201 results', exact: true })
    .waitFor();
});

test('Labels searches the wire strain.name, not just strain code', async (t) => {
  const { page, search } = await openPicker(t);
  await search.fill('  mOoNLiGhT  ');
  const result = resultFor(page, named);
  assert.ok(
    await result.isVisible(),
    'The display name should match the active box',
  );
  await result.check();
  assert.ok(await result.isChecked());
  assert.equal(await page.locator('.label-box-row:visible').count(), 1);
  await page.getByRole('button', { name: 'Print 1', exact: true }).waitFor();
});

test('Labels keeps the selection dock visible with Print disabled at zero', async (t) => {
  const { page } = await openPicker(t);
  const dock = page.locator('.label-selection-dock');
  await dock.waitFor();
  assert.ok(
    await dock.isVisible(),
    'The dock stays visible without a selection',
  );
  assert.match(
    await dock.locator('.label-selection-summary').textContent(),
    /0\s*labels selected/,
    'Zero is announced as a real count',
  );
  const print = dock.getByRole('button', { name: 'Print 0', exact: true });
  await print.waitFor();
  assert.ok(await print.isDisabled(), 'Print is disabled at zero');
});

test('Labels dock follows the desktop sidebar and the wide touch-tablet rail', async (t) => {
  const desktop = await openPicker(t);
  async function assertDockOffset(page, token) {
    const offset = await page
      .locator('.label-selection-dock')
      .evaluate((dock, name) => {
        const style = getComputedStyle(dock);
        return {
          actual: style.left,
          expected: style.getPropertyValue(name).trim(),
        };
      }, token);
    assert.match(offset.expected, /^\d+px$/);
    assert.equal(offset.actual, offset.expected);
  }
  await assertDockOffset(desktop.page, '--sidebar-width');
  await desktop.page.getByRole('button', { name: 'Collapse menu' }).click();
  await desktop.page.locator('.app-shell.is-sidebar-collapsed').waitFor();
  await assertDockOffset(desktop.page, '--sidebar-collapsed-width');

  const tablet = await openPicker(t, {
    width: 1100,
    height: 700,
    hasTouch: true,
  });
  await tablet.page.locator('.app-shell.is-tablet-rail').waitFor();
  await assertDockOffset(tablet.page, '--tablet-rail-width');
  await tablet.search.fill('ATL-CCH-1.00');
  const tracks = await tablet.page
    .locator('.label-species-rows:visible')
    .first()
    .evaluate(
      (rows) => getComputedStyle(rows).gridTemplateColumns.split(' ').length,
    );
  assert.equal(tracks, 3, 'Wide touch tablets keep the three-column group');
});

test('Labels counts only the results that would actually be added', async (t) => {
  const { page, search } = await openPicker(t);
  await search.fill('ATL-CCH-1.00');
  await page
    .getByRole('button', { name: 'Add 9 results', exact: true })
    .waitFor();
  await resultFor(page, named).check();
  await page
    .getByRole('button', { name: 'Add 8 results', exact: true })
    .waitFor();
  await search.fill(secondNamed.global_code);
  await page
    .getByRole('button', { name: 'Add 1 result', exact: true })
    .waitFor();
});

test('Labels expands and collapses every species group at once', async (t) => {
  const { page } = await openPicker(t);
  const bulk = page.locator('.label-list-header');
  await bulk.waitFor();
  const expand = bulk.getByRole('button', { name: 'Expand all', exact: true });
  const collapse = bulk.getByRole('button', {
    name: 'Collapse all',
    exact: true,
  });
  assert.ok(await expand.isEnabled());
  assert.ok(await collapse.isDisabled());
  await expand.click();
  assert.ok(await collapse.isEnabled());
  assert.ok(await expand.isDisabled());
  const heads = page.locator('.label-species-group h3 button');
  const rows = page.locator('.label-box-row');
  await rows.first().waitFor();
  for (const head of await heads.all())
    assert.equal(await head.getAttribute('aria-expanded'), 'true');
  const groupToggle = page
    .locator('.label-species-group')
    .first()
    .locator('h3')
    .getByRole('checkbox');
  await groupToggle.focus();
  await page.keyboard.press('Tab');
  const row = rows.first();
  assert.ok(
    await row
      .getByRole('checkbox')
      .evaluate((input) => input === document.activeElement),
    'Tab reaches the first populated row when expanded',
  );
  assert.ok(
    await row.evaluate((element) => {
      const outline = getComputedStyle(element);
      return (
        !['none', 'hidden'].includes(outline.outlineStyle) &&
        Number.parseFloat(outline.outlineWidth) > 0 &&
        !['transparent', 'rgba(0, 0, 0, 0)'].includes(outline.outlineColor)
      );
    }),
    'The keyboard-focused row has a painted outline',
  );
  await collapse.click();
  for (const head of await heads.all())
    assert.equal(await head.getAttribute('aria-expanded'), 'false');
  assert.equal(await rows.filter({ visible: true }).count(), 0);
  await groupToggle.focus();
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('.label-box-row :focus').count(), 0);
});

// Check the rendered marker, not just aria-current or an active color change.
async function assertPhoneDestination(nav, name) {
  const current = nav.getByRole('button', { name, exact: true });
  await current.and(nav.locator('[aria-current="page"]')).waitFor();
  assert.deepEqual(
    await nav
      .locator('[aria-current]')
      .evaluateAll((buttons) =>
        buttons.map((button) => button.getAttribute('aria-label')),
      ),
    [name],
  );
  // The current destination is the only one whose icon tile is filled, a
  // shape cue that does not rely on the ink color alone.
  const markers = await nav
    .locator('button[aria-label] > span[aria-hidden="true"]')
    .evaluateAll((tiles) =>
      tiles
        .filter((tile) => {
          const fill = document.createElement('canvas').getContext('2d');
          fill.fillStyle = getComputedStyle(tile).backgroundColor;
          fill.fillRect(0, 0, 1, 1);
          return (
            tile.getClientRects().length > 0 &&
            fill.getImageData(0, 0, 1, 1).data[3] > 0
          );
        })
        .map((tile) => tile.closest('button').getAttribute('aria-label')),
    );
  assert.deepEqual(
    markers.filter((label) => label !== 'Search or scan'),
    [name],
    'Only the current destination has a filled non-color marker',
  );
}

test('phone navigation moves a visible non-color current indicator', async (t) => {
  const { page } = await openPicker(t, {
    width: 390,
    height: 844,
    hasTouch: true,
  });
  const nav = page
    .getByRole('navigation', { name: 'Main navigation' })
    .filter({ visible: true });
  await assertPhoneDestination(nav, 'Labels');
  await nav.getByRole('button', { name: 'Locations', exact: true }).tap();
  await page.waitForURL(`${origin}/zones`);
  await page.getByText('No location to display.', { exact: true }).waitFor();
  await assertPhoneDestination(nav, 'Locations');
});

for (const width of chartViewports) {
  test(`Box chart period works at ${width}px`, async (t) => {
    const touch = width !== 1440;
    const { page } = await demoPage(t, {
      width,
      height: width === 390 ? 844 : touch ? 600 : 1000,
      hasTouch: touch,
    });
    await page.goto(`${origin}/boxes/${named.global_code}`);
    const chart = page.locator('.measurement-chart');
    await assertChartWindow(page, chart, {
      touch: touch && browser.browserType().name() === 'chromium',
    });
    await assertCompactLegend(chart, { hasMovements: false });
    assert.equal(await movementControls(chart).toggle.count(), 0);
  });
}

function movementControls(chart) {
  return {
    toggle: chart.getByRole('button', { name: 'Movements', exact: true }),
    marker: chart
      .locator('.bio-trend-svg')
      .getByRole('button', { name: /^Movement - / }),
  };
}

for (const width of [1440, 820]) {
  test(`Box chart toggles reconstructed-only movements across periods at ${width}px`, async (t) => {
    const touch = width === 820;
    const history = Promise.withResolvers();
    const { page } = await demoPage(t, {
      width,
      height: touch ? 600 : 1000,
      hasTouch: touch,
      historyEvents: [
        {
          ...demoMovement,
          id: 'historical:1',
          kind: 'historical_reconstruction',
          temporal_precision: 'iso_week',
          occurred_at: null,
          provenance: 'historical_box_movement',
          reconciliation_status: 'accepted',
          recorded_movement_id: null,
        },
      ],
      historyGate: history.promise,
    });
    t.after(() => history.resolve());
    await page.goto(`${origin}/boxes/${named.global_code}`);
    const chart = page.locator('.measurement-chart');
    const { toggle, marker } = movementControls(chart);
    const press = () => (touch ? toggle.tap() : toggle.click());
    await chart.locator('.bio-trend-legend').waitFor();
    assert.equal(await toggle.count(), 0);
    history.resolve();
    await marker.waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    await press();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(await marker.count(), 0);

    const start = chart.getByRole('slider', {
      name: 'Start of displayed period',
    });
    await start.press('End');
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    await press();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    assert.equal(await marker.count(), 0);
    await start.press('Home');
    await marker.waitFor();
  });
}

// Exports is available on desktop only.
test('Exports uses the compact chart legend and toggles movements on desktop', async (t) => {
  const { page } = await demoPage(t, { historyEvents: [demoMovement] });
  await page.goto(`${origin}/exports`);
  await page.getByRole('button', { name: /Analysed box/ }).click();
  await page.getByRole('option').filter({ hasText: named.global_code }).click();
  const chart = page.locator('.export-trend-panel');
  const { toggle, marker } = movementControls(chart);
  await marker.waitFor();
  await assertCompactLegend(chart);
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(await marker.count(), 0);
  await toggle.click();
  await marker.waitFor();
});

test('phone chart fits its viewport and distinguishes legend shapes without color', async (t) => {
  const { page } = await demoPage(t, {
    width: 390,
    height: 844,
    hasTouch: true,
  });
  await page.goto(`${origin}/boxes/${named.global_code}`);
  const chart = page.locator('.bio-trend-svg').first();
  await chart.waitFor();
  assert.ok(
    await chart.evaluate((svg) => {
      const plot = svg.getBoundingClientRect();
      const canvas = svg.parentElement.getBoundingClientRect();
      return (
        plot.width > 0 &&
        plot.left >= canvas.left &&
        plot.right <= canvas.right &&
        plot.right <= document.documentElement.clientWidth
      );
    }),
    'The rendered plot fits its container and the phone viewport',
  );
  const legend = page.locator('.bio-trend-legend').first();
  for (const [name, expected] of [
    ['Polyps', 'circle'],
    ['Ephyrae', 'diamond'],
  ]) {
    const button = legend.getByRole('button', { name, exact: true });
    await button.waitFor();
    const shape = await button.evaluate((element) => {
      const marker = getComputedStyle(element, '::before');
      const width = Number.parseFloat(marker.width);
      if (
        ['normal', 'none'].includes(marker.content) ||
        width <= 0 ||
        width !== Number.parseFloat(marker.height)
      )
        return null;
      if (marker.transform === 'none' && marker.borderRadius === '50%')
        return 'circle';
      const transform = new DOMMatrix(
        marker.transform === 'none' ? undefined : marker.transform,
      );
      if (
        marker.borderRadius === '0px' &&
        Math.abs(transform.b) > 0.5 &&
        Math.abs(transform.a) > 0.5
      )
        return 'diamond';
      return null;
    });
    assert.equal(shape, expected, `${name} has a distinct legend shape`);
  }
});

test('Labels shows the strain name on each box row', async (t) => {
  const { page, search } = await openPicker(t);
  await search.fill(named.global_code);
  const row = page.locator('.label-box-row:visible');
  await row.waitFor();
  assert.equal(
    await row.locator('.label-box-strain').textContent(),
    named.strain.name,
  );
});

async function openQrModal(t, box, options) {
  const { page } = await demoPage(t, options);
  const title = options?.language === 'ja' ? 'QRコードラベル' : 'QR code label';
  await page.goto(`${origin}/boxes/${box.global_code}`);
  await interceptPrint(page);
  if (options?.phoneMenu) {
    await page
      .getByRole('button', { name: `Actions ${box.global_code}`, exact: true })
      .tap();
    await page.getByRole('menuitem', { name: title, exact: true }).tap();
  } else {
    await page
      .getByRole('button', { name: `${title} ${box.global_code}`, exact: true })
      .click();
  }
  const dialog = page.getByRole('dialog', { name: title });
  await dialog.waitFor();
  return { page, dialog };
}

async function interceptPrint(page) {
  await page.evaluate(() => {
    window.qaPrints = 0;
    const open = window.open.bind(window);
    window.open = (...args) => {
      const popup = open(...args);
      if (popup)
        popup.print = () => {
          window.qaPrints += 1;
        };
      return popup;
    };
  });
}

function assertNear(actual, mm, label) {
  assert.ok(
    Math.abs(actual - (mm * 96) / 25.4) < 0.1,
    `${label}: ${actual} CSS px != ${mm} mm`,
  );
}

async function assertPrintableGeometry(popup, box) {
  popup.setDefaultTimeout(7000);
  await popup.emulateMedia({ media: 'print' });
  await popup.evaluate(() => document.fonts.ready.then(() => true));
  const label = await popup.locator('.label').boundingBox();
  const qr = await popup.locator('.label-qr img').boundingBox();
  const band = await popup.locator('.label-main').boundingBox();
  assertNear(label.width, 41, 'label width');
  assertNear(label.height, 28, 'label height');
  assertNear(qr.width, 25, 'QR width');
  assertNear(qr.height, 25, 'QR height');
  assert.ok(qr.x + qr.width <= band.x, 'QR and text band must not overlap');
  for (const text of [
    box.global_code,
    box.species.scientific_name,
    box.strain.name,
  ].filter(Boolean)) {
    const line = popup.locator('.label-main').getByText(text, { exact: true });
    assert.ok(await line.isVisible(), `Missing printable text: ${text}`);
    const rects = await line.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return Array.from(range.getClientRects(), (rect) => rect.toJSON());
    });
    assert.ok(rects.length > 0, `No rendered text for ${text}`);
    for (const rect of rects) {
      assert.ok(
        rect.left >= band.x - 1 &&
          rect.right <= band.x + band.width + 1 &&
          rect.top >= band.y - 1 &&
          rect.bottom <= band.y + band.height + 1,
        `Text outside printable band: ${text} ${JSON.stringify({ rect, band })}`,
      );
    }
  }
}

for (const [name, box, options, print] of [
  ['unnamed strain', unnamed, {}, 'Print'],
  ['long Latin', longName, {}, 'Print'],
  [
    'Japanese',
    japanese,
    { language: 'ja', width: 960, height: 600, hasTouch: true },
    '印刷',
  ],
]) {
  test(`QR label prints ${name} text in the 41 × 28 mm stock`, async (t) => {
    const { page, dialog } = await openQrModal(t, box, options);
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      dialog.getByRole('button', { name: print, exact: true }).click(),
    ]);
    await page.waitForFunction(() => window.qaPrints === 1);
    await assertPrintableGeometry(popup, box);
    const expected = [box.species.scientific_name, box.strain.name]
      .filter(Boolean)
      .join(' ');
    assert.equal(
      await dialog.locator('.utility-dialog-identity small').textContent(),
      expected,
    );
    assert.equal(await popup.locator('.label-species').textContent(), expected);
    if (box.strain.name) {
      assert.equal(
        await popup
          .locator('.label-strain')
          .evaluate((node) => getComputedStyle(node).fontStyle),
        'normal',
      );
      assert.equal(
        await popup
          .locator('.label-species')
          .evaluate((node) => getComputedStyle(node).fontStyle),
        'italic',
      );
    }
    const pdf = await popup.pdf({ preferCSSPageSize: true });
    assert.equal(
      (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length,
      1,
    );
  });
}

test('batch print hands off two complete, escaped labels and produces two PDF pages', async (t) => {
  const { page, search } = await openPicker(t);
  await interceptPrint(page);
  for (const box of [named, secondNamed]) {
    await search.fill(box.global_code);
    await resultFor(page, box).check();
  }
  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByRole('button', { name: 'Print 2', exact: true }).click(),
  ]);
  await page.waitForFunction(() => window.qaPrints === 1);
  assert.deepEqual(
    await popup.locator('.label-species').allTextContents(),
    [named, secondNamed].map(
      (box) => `${box.species.scientific_name} ${box.strain.name}`,
    ),
  );
  assert.equal(await popup.locator('.label-strain blue').count(), 0);
  const pageCount = async () => {
    const pdf = await popup.pdf({ preferCSSPageSize: true });
    return (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;
  };
  assert.equal(await pageCount(), 2, '41 × 28 mm stock has one page per label');
  // Two slots could fit on this diagnostic sheet; only a forced break keeps
  // them apart. The production stock size alone can hide a missing break.
  await popup.addStyleTag({ content: '@page { size: 41mm 60mm; }' });
  assert.equal(
    await pageCount(),
    2,
    'Batch printing forces a break between labels',
  );
});

test('native QR print keeps only the decoded physical label visible', async (t) => {
  const { page } = await openQrModal(t, named);
  const label = page.locator('.qr-label-print-sheet.qr-label-print-svg');
  await label.waitFor({ state: 'attached' });
  await page.emulateMedia({ media: 'print' });
  const print = await label.evaluate(async (image) => {
    await image.decode();
    const { width, height } = image.getBoundingClientRect();
    const svg = new DOMParser().parseFromString(
      decodeURIComponent(image.src.slice(image.src.indexOf(',') + 1)),
      'image/svg+xml',
    );
    return {
      width,
      height,
      visible: getComputedStyle(image).visibility === 'visible',
      code: Array.from(
        svg.querySelectorAll('.label-code'),
        (node) => node.textContent,
      ).join(''),
      taxon: Array.from(
        svg.querySelectorAll('.label-species'),
        (node) => node.textContent,
      ).join(' '),
      qr: svg
        .querySelector('image')
        ?.getAttribute('href')
        ?.startsWith('data:image/svg+xml'),
    };
  });
  assertNear(print.width, 41, 'native label width');
  assertNear(print.height, 28, 'native label height');
  assert.ok(print.visible);
  assert.ok(print.qr, 'The printable SVG embeds the QR vector');
  assert.equal(print.code, named.global_code);
  for (const word of ['Chrysaora', 'chesapeakei', 'Moonlight', '&', '<Blue>']) {
    assert.ok(print.taxon.includes(word), `Missing native print text: ${word}`);
  }
  assert.equal(
    await page.locator('.qr-label-modal-preview').isVisible(),
    false,
  );
});

test('Labels refuses the whole batch and names the overflowing box', async (t) => {
  const { page, search } = await openPicker(t, {
    boxes: [named, overflow],
    width: 960,
    height: 600,
    hasTouch: true,
  });
  await interceptPrint(page);
  for (const box of [named, overflow]) {
    await search.fill(box.global_code);
    await resultFor(page, box).check();
  }
  await page.getByRole('button', { name: 'Print 2', exact: true }).click();
  const alert = page
    .getByRole('alert')
    .filter({ hasText: overflow.global_code });
  await alert.waitFor();
  assert.equal(
    await alert.textContent(),
    `${overflow.global_code}: The strain name is too long for this label format. No labels were printed.`,
  );
  assert.deepEqual(await page.evaluate(() => window.qaPrints), 0);
  assert.equal(
    await page.getByRole('button', { name: 'Retry', exact: true }).count(),
    0,
  );
});

for (const [box, shortPhone] of [
  [named, false],
  [longName, false],
  [japanese, false],
  [unnamed, false],
  [longName, true],
]) {
  test(`QR modal shows the rotated 41 x 28 mm label on screen for ${box.global_code}${shortPhone ? ' on a short phone' : ''}`, async (t) => {
    const { page, dialog } = await openQrModal(
      t,
      box,
      shortPhone
        ? { width: 320, height: 568, hasTouch: true, phoneMenu: true }
        : undefined,
    );
    const frame = dialog.locator(
      '.qr-label-modal-preview .qr-label-print-frame',
    );
    await frame.waitFor();
    assert.equal(await frame.getAttribute('role'), 'img');
    assert.equal(
      await frame.getAttribute('aria-label'),
      'Physical label 41 × 28 mm',
    );
    assert.match(
      await frame.getAttribute('style'),
      /--label-preview-ratio:\s*41 \/ 28/,
    );
    assert.equal(
      await dialog.locator('.utility-qr-scan, .qr-label--preview').count(),
      0,
      'the standalone scan QR is gone',
    );
    const label = frame.locator('.qr-label--label');
    if (shortPhone) await label.scrollIntoViewIfNeeded();
    const rect = await label.boundingBox();
    if (shortPhone) {
      const viewport = page.viewportSize();
      assert.ok(
        rect.x >= 0 &&
          rect.x + rect.width <= viewport.width &&
          rect.y >= 0 &&
          rect.y + rect.height <= viewport.height,
        'The rotated preview can be brought fully into the short phone viewport',
      );
    }
    // Rotated for reading: the 41 mm edge stands vertical, the 28 mm edge horizontal.
    const proportions = rect.width / rect.height;
    assert.ok(
      Math.abs(proportions - 28 / 41) < 0.01,
      `Rotated label keeps the 28:41 proportions, got ${proportions}`,
    );
    const qr = await frame.locator('.qr-label__image').boundingBox();
    assert.ok(qr, 'the label QR renders on screen');
    assert.ok(
      qr.y + qr.height / 2 < rect.y + rect.height / 2,
      'rotation puts the upright QR at the top of the preview',
    );
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      dialog.getByRole('button', { name: 'Print', exact: true }).click(),
    ]);
    await page.waitForFunction(() => window.qaPrints === 1);
    const expected = [box.species.scientific_name, box.strain.name]
      .filter(Boolean)
      .join(' ');
    assert.equal(await popup.locator('.label-species').textContent(), expected);
  });
}

test('QR modal shows the full strain name even when it will not fit on the stock', async (t) => {
  const { dialog } = await openQrModal(t, overflow);
  const name = dialog
    .locator('.utility-dialog-identity')
    .getByText(overflow.strain.name, { exact: true });
  assert.ok(await name.isVisible(), 'The modal must show the full strain name');
  const hasClippedText = await name.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rects = [...range.getClientRects()];
    const dialog = element.closest('[role="dialog"]').getBoundingClientRect();
    return (
      !rects.length ||
      rects.some((rect) => rect.left < dialog.left || rect.right > dialog.right)
    );
  });
  assert.equal(
    hasClippedText,
    false,
    'Full strain name must wrap inside the dialog',
  );
});

test('QR modal blocks an overflowing strain name on open and disables Print', async (t) => {
  const { page, dialog } = await openQrModal(t, overflow);
  const alert = dialog.getByRole('alert');
  await alert.waitFor();
  assert.equal(
    await alert.textContent(),
    `${overflow.global_code}: The strain name is too long for this label format.`,
  );
  const print = dialog.getByRole('button', { name: 'Print', exact: true });
  assert.ok(await print.isDisabled(), 'Print must be disabled while blocked');
  assert.equal(
    await page.evaluate(() => window.qaPrints),
    0,
    'No print handoff may happen for an overflowing label',
  );
  assert.equal(
    await dialog.getByRole('button', { name: 'Retry', exact: true }).count(),
    0,
  );
});
