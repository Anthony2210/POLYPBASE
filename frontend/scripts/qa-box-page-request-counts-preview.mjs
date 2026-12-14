// Run after npm run build: node --test scripts/qa-box-page-request-counts-preview.mjs
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { preview } from 'vite';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const organization = {
  id: 61,
  name: 'Synthetic laboratory',
  slug: 'synthetic-lab',
};
const species = {
  id: 7,
  scientific_name: 'Aurelia aurita',
  common_name: 'Moon jelly',
};
const strain = { id: 8, code: 'SYN-1', name: 'Synthetic strain', species };
const boxes = new Map(
  [42, 43].map((id) => [
    id,
    {
      id,
      global_id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
      global_code: `AUR-${String(id).padStart(3, '0')}`,
      local_code: `SYN-${id}`,
      box_number: String(id),
      status: 'active',
      organization,
      species,
      strain,
      thermal_zone: null,
      entered_on: null,
      current_location_started_at: null,
      latest_measurement: null,
      current_polyp_state: null,
      latest_salinity_psu: null,
      planned_weekday: null,
      dna_validation: null,
      can_edit_dna_validation: false,
      created_on: '2026-01-01',
      volume_liters: null,
      stop_reason: '',
      stop_reason_missing_from_history: false,
      deactivated_on: null,
      notes: '',
      lineage: { parents: [], children: [] },
      locations: [],
      movements: [],
      biological_measurements: [],
      biological_timeline: [],
      temperature_history: [],
      scan_url: `/boxes/AUR-${String(id).padStart(3, '0')}`,
      qr_image_url: '',
      can_create_measurement: false,
    },
  ]),
);

let server;
let browser;
let origin;

before(async () => {
  await access(new URL('../dist/index.html', import.meta.url));
  server = await preview({
    root: frontend,
    preview: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'silent',
  });
  const address = server.httpServer.address();
  assert.ok(address && typeof address === 'object');
  origin = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({
    args: [
      '--disable-background-networking',
      '--proxy-server=http://127.0.0.1:1',
    ],
  });
});

after(async () => {
  await browser?.close();
  await server?.httpServer.close();
});

async function openSyntheticPage(path, recentAccessIds = []) {
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.addInitScript((organizationId) => {
    localStorage.setItem(
      'polypbase.activeOrganizationId',
      String(organizationId),
    );
  }, organization.id);
  const page = await context.newPage();
  const boxRequests = [];
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const { pathname } = url;
    const method = request.method();
    if (method === 'GET' && pathname.startsWith('/api/boxes/')) {
      boxRequests.push({
        method,
        pathname,
        organizationId: request.headers()['x-organization-id'],
      });
    }

    if (pathname === '/api/auth/session/')
      return route.fulfill({ json: { demo_mode: false } });
    if (pathname === '/api/profile/')
      return route.fulfill({
        json: {
          id: 1,
          email: 'synthetic@example.test',
          interface_language: 'en',
          active_organization: organization,
          organizations: [organization],
          memberships: [
            {
              organization,
              role: 'viewer',
              role_label: 'Viewer',
              is_responsable: false,
            },
          ],
          available_languages: [],
        },
      });
    if (pathname === '/api/dashboard/')
      return route.fulfill({
        json: {
          stats: {},
          latest_entries: [],
          recent_accesses: recentAccessIds.map((id, index) => ({
            id: index + 1,
            object_id: `AUR-${String(id).padStart(3, '0')}`,
            description: 'Recent access',
            metadata: { box_id: id },
            created_at: '2026-01-01T00:00:00Z',
          })),
        },
      });
    if (pathname === '/api/thermal-zones/')
      return route.fulfill({
        json: { count: 0, next: null, previous: null, results: [] },
      });
    if (pathname === '/api/overview/active-boxes/')
      return route.fulfill({
        json: {
          reference_date: '2026-01-01',
          results: [],
          next_planned_day: null,
        },
      });
    const codeMatch = /^\/api\/boxes\/by-code\/([^/]+)\/$/.exec(pathname);
    if (method === 'GET' && codeMatch) {
      const code = decodeURIComponent(codeMatch[1]);
      const detail = [...boxes.values()].find(
        (box) => box.global_code === code,
      );
      return detail
        ? route.fulfill({ json: detail })
        : route.fulfill({ status: 404, json: { detail: 'Not found' } });
    }
    if (method === 'GET' && /\/temperature-setpoints\/$/.test(pathname))
      return route.fulfill({ json: { results: [] } });
    if (
      method === 'GET' &&
      /\/(?:temperatures|historical-temperatures)\/$/.test(pathname)
    )
      return route.fulfill({
        json: { count: 0, next: null, previous: null, results: [] },
      });
    if (method === 'GET' && /\/history\/$/.test(pathname))
      return route.fulfill({
        json: {
          events: [],
          candidates: [],
          assessments: [],
          historical_transitions: [],
          starting_location: null,
        },
      });
    const detailMatch = /^\/api\/boxes\/(\d+)\/$/.exec(pathname);
    if (method === 'GET' && detailMatch) {
      const detail = boxes.get(Number(detailMatch[1]));
      return detail
        ? route.fulfill({ json: detail })
        : route.fulfill({ status: 404, json: { detail: 'Not found' } });
    }
    if (method === 'POST') return route.fulfill({ status: 204, body: '' });
    return route.fulfill({
      json: { count: 0, next: null, previous: null, results: [] },
    });
  });
  await page.goto(new URL(path, origin).href, {
    waitUntil: 'domcontentloaded',
  });
  return { context, page, boxRequests, pageErrors };
}

function detailRequests(requests) {
  return requests.filter(
    ({ method, pathname }) =>
      method === 'GET' && /^\/api\/boxes\/\d+\/$/.test(pathname),
  );
}

function identityRequests(requests) {
  return requests.filter(
    ({ method, pathname }) =>
      method === 'GET' &&
      /^\/api\/boxes\/(?:by-code\/[^/]+|\d+)\/$/.test(pathname),
  );
}

function enrichmentRequests(requests, boxId) {
  const prefix = `/api/boxes/${boxId}/`;
  return requests.filter(
    ({ method, pathname }) =>
      method === 'GET' && pathname.startsWith(prefix) && pathname !== prefix,
  );
}

function expectedEnrichmentPaths(boxId) {
  return [
    `/api/boxes/${boxId}/history/`,
    `/api/boxes/${boxId}/historical-temperatures/`,
    `/api/boxes/${boxId}/temperature-setpoints/`,
    `/api/boxes/${boxId}/temperatures/`,
  ];
}

function assertScoped(requests) {
  assert.ok(requests.length > 0, 'expected at least one Box detail request');
  assert.ok(
    requests.every(
      ({ organizationId }) => organizationId === String(organization.id),
    ),
    'Box requests keep the active institution header',
  );
}

test('production preview requests Box detail once on code open and code change', async () => {
  const { context, page, boxRequests, pageErrors } =
    await openSyntheticPage('/boxes/AUR-042');
  try {
    await page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/boxes/by-code/AUR-042/',
    );
    await page.locator('.box-page').waitFor();
    await page.waitForLoadState('networkidle');
    const firstOpen = identityRequests(boxRequests);
    assert.deepEqual(
      firstOpen.map(({ pathname }) => pathname),
      ['/api/boxes/by-code/AUR-042/'],
    );
    assert.deepEqual(
      enrichmentRequests(boxRequests, 42)
        .map(({ pathname }) => pathname)
        .sort(),
      expectedEnrichmentPaths(42).sort(),
    );
    assertScoped(boxRequests);

    const changedCode = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/boxes/by-code/AUR-043/',
    );
    await page.evaluate(() => {
      window.history.pushState({}, '', '/boxes/AUR-043');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await changedCode;
    await page.getByText('AUR-043', { exact: true }).first().waitFor();
    await page.waitForLoadState('networkidle');
    const codeChange = identityRequests(boxRequests).filter(({ pathname }) =>
      pathname.includes('AUR-043'),
    );
    assert.deepEqual(
      codeChange.map(({ pathname }) => pathname),
      ['/api/boxes/by-code/AUR-043/'],
    );
    assert.deepEqual(
      enrichmentRequests(boxRequests, 43)
        .map(({ pathname }) => pathname)
        .sort(),
      expectedEnrichmentPaths(43).sort(),
    );
    assertScoped(boxRequests);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});

test('production preview keeps Recent Access detail stable when opening its code', async () => {
  const { context, page, boxRequests, pageErrors } = await openSyntheticPage(
    '/',
    [42, 42, 42],
  );
  try {
    await page.waitForResponse(
      (response) => new URL(response.url()).pathname === '/api/boxes/42/',
    );
    await page.locator('.recent-panel button').waitFor();
    const details = detailRequests(boxRequests);
    assert.deepEqual(
      details.map(({ pathname }) => pathname),
      ['/api/boxes/42/'],
    );
    assertScoped(details);

    const byCode = page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === '/api/boxes/by-code/AUR-042/',
    );
    await page.evaluate(() => {
      window.history.pushState({}, '', '/boxes/AUR-042');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await byCode;
    await page.locator('.box-page').waitFor();
    await page.waitForLoadState('networkidle');
    const identities = identityRequests(boxRequests);
    assert.deepEqual(
      identities.map(({ pathname }) => pathname),
      ['/api/boxes/42/', '/api/boxes/by-code/AUR-042/'],
    );
    assert.deepEqual(
      enrichmentRequests(boxRequests, 42)
        .map(({ pathname }) => pathname)
        .sort(),
      expectedEnrichmentPaths(42).sort(),
    );
    assertScoped(boxRequests);
    assert.deepEqual(pageErrors, []);
  } finally {
    await context.close();
  }
});
