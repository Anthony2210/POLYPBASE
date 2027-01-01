// From frontend/: node --test scripts/qa-journal-browser.mjs
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { adminFixtures, organization } from './fixtures/admin-desktop.mjs';

const historyPath = '/administration/history';
const boxCode = 'QA-BOX-101';
const boxPath = `/boxes/${boxCode}`;
const detailPath = '/api/boxes/101/';
const codePath = `/api/boxes/by-code/${boxCode}/`;
const captureDir = process.env.JOURNAL_QA_CAPTURES;
const box = {
  id: 101,
  code: boxCode,
  href: boxPath,
  formerly: null,
  species: 'Aurelia aurita',
};
const baseEntry = {
  created_at: '2026-10-07T10:00:00Z',
  person: { name: 'Compte de démonstration' },
  facts: { boxCode },
  details: {},
  box,
  location: null,
  comparison: null,
  proof_link: null,
};
const movementType = {
  action_code: 'box_movement_removed',
  group: 'boxes',
  sentence_key: 'auditActionBoxMovementRemovedText',
};
const results = [
  {
    ...baseEntry,
    ...movementType,
    movement_removed: {
      origin: 'Armoire A',
      destination: 'Armoire B',
      moved_date: '2026-10-06',
      reason: '',
    },
  },
  {
    ...baseEntry,
    ...movementType,
    created_at: '2026-10-07T09:00:00Z',
    movement_removed: {
      origin: 'Armoire C',
      destination: 'Armoire D',
      moved_date: '2026-10-06',
      reason: 'Saisie en double',
    },
  },
  {
    ...baseEntry,
    action_code: 'biological_measurement_recorded',
    group: 'measurements',
    sentence_key: 'auditActionBiologicalMeasurementRecordedText',
    details: { polypes: 0 },
  },
  {
    ...baseEntry,
    ...movementType,
    box: null,
    sentence_facts_missing: true,
    facts: {},
    details: { global_code: 'QA-GONE-102' },
  },
];
const boxDetail = {
  id: box.id,
  global_code: boxCode,
  local_code: boxCode,
  organization,
  status: 'active',
  is_active: true,
  species: { id: 1, scientific_name: box.species },
  strain: {
    id: 1,
    code: 'QA-STRAIN',
    species: { id: 1, scientific_name: box.species },
  },
  lineage: { parents: [], children: [] },
  temperature_history: [],
  created_on: '2026-09-10',
  entered_on: '2026-09-10',
  thermal_zone: null,
  dna_validation: null,
  notes: '',
  movements: [],
  locations: [],
  biological_measurements: [0, 3, 5].map((polyp_count, index) => ({
    id: index + 1,
    measured_on: `2026-09-${10 + index * 7}`,
    polyp_count,
    ephyrae_count: 0,
    salinity_psu: null,
  })),
};
let directory, server, origin, browser;

before(async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  directory = await mkdtemp(join(tmpdir(), 'polypbase-journal-build-'));
  const config = {
    root,
    envDir: false,
    build: { outDir: directory, emptyOutDir: true },
    logLevel: 'error',
  };
  await build(config);
  server = await preview({
    ...config,
    preview: { host: '127.0.0.1', port: 0 },
  });
  origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({
    args: ['--disable-background-networking'],
  });
  if (captureDir) await mkdir(captureDir, { recursive: true });
});

after(async () => {
  await browser?.close();
  await server?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function openPage(
  t,
  {
    width = 1440,
    height = 1000,
    hasTouch = false,
    language = 'fr',
    pauseDetail = false,
  } = {},
) {
  const fixtures = adminFixtures(1);
  const journal = {
    ...fixtures['/api/profile/journal/'],
    results,
    total_count: results.length,
    types: [{ ...movementType, code: movementType.action_code, count: 3 }],
  };
  const api = {
    ...fixtures,
    '/api/auth/session/': { authenticated: true, demo_mode: true },
    '/api/profile/': {
      ...fixtures['/api/profile/'],
      interface_language: language,
    },
    '/api/profile/journal/': journal,
    '/api/accounts/audit-journal/': { ...journal, people: [baseEntry.person] },
    '/api/profile/actions/': { results: [results[0]] },
    [`${detailPath}history/`]: { events: [] },
    [detailPath]: boxDetail,
    [codePath]: boxDetail,
  };
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch,
    serviceWorkers: 'block',
  });
  const { promise: detailReady, resolve: resumeDetail } =
    Promise.withResolvers();
  t.after(async () => {
    resumeDetail();
    await context.close();
  });
  await context.addInitScript(
    (id) => localStorage.setItem('polypbase.activeOrganizationId', String(id)),
    organization.id,
  );
  const requests = [];
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    requests.push(url.pathname);
    if (pauseDetail && url.pathname === detailPath) await detailReady;
    return route.fulfill({ json: api[url.pathname] ?? { results: [] } });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'application errors'));
  page.setDefaultTimeout(5000);
  return { page, context, requests, resumeDetail };
}

async function capture(page, name) {
  if (captureDir)
    await page.screenshot({ path: join(captureDir, `after-${name}.png`) });
}

function boxLink(journal) {
  return journal.getByRole('link', { name: boxCode, exact: true }).first();
}

async function assertFilterGrid(journal, columns, fields) {
  const measured = await journal
    .getByRole('region', { name: 'Filtres' })
    .getByRole('searchbox')
    .evaluate((input) => {
      const row = input.closest('label').parentElement;
      const css = getComputedStyle(row);
      const bounds = row.getBoundingClientRect();
      return {
        display: css.display,
        columns: css.gridTemplateColumns.split(' ').length,
        fields: row.childElementCount,
        used: Math.round(
          Math.max(
            ...Array.from(
              row.children,
              (field) => field.getBoundingClientRect().right,
            ),
          ) -
            bounds.left +
            parseFloat(css.paddingRight),
        ),
        available: Math.round(bounds.width),
      };
    });
  console.log('Journal filter layout:', measured);
  assert.equal(measured.display, 'grid');
  assert.equal(measured.columns, columns);
  assert.equal(measured.fields, fields);
  assert.equal(measured.used, measured.available);
}

test('History grid and lazy box preview work in a production build', async (t) => {
  const { page, context, requests } = await openPage(t);
  await page.goto(`${origin}${historyPath}`);
  const link = boxLink(page);
  await link.waitFor();
  await capture(page, 'history-filters');
  await capture(page, 'deleted-movement');
  assert.equal(
    requests.some((url) => url.startsWith(detailPath)),
    false,
  );
  assert.equal(
    await page.getByRole('link', { name: 'QA-GONE-102' }).count(),
    0,
  );
  const panel = page.getByRole('dialog', { name: boxCode, exact: true });
  await assertFilterGrid(page, 4, 4);
  await link.hover();
  await panel.getByText(box.species, { exact: true }).waitFor();
  await panel.locator('.measurement-chart').waitFor();
  assert.equal(requests.filter((url) => url === detailPath).length, 1);
  await capture(page, 'history-preview');
  const [newTab] = await Promise.all([
    context.waitForEvent('page'),
    link.click({ modifiers: ['Control'] }),
  ]);
  await newTab.waitForURL(`**${boxPath}`);
  assert.equal(new URL(page.url()).pathname, historyPath);
  await newTab.close();
  await link.click();
  await page.waitForURL(`**${boxPath}`);
});

for (const [width, height, touch] of [
  [1440, 1000, false],
  [1024, 768, true],
  [390, 844, true],
]) {
  test(`Personal journal grid and box link work at ${width}px in a production build`, async (t) => {
    const { page, requests, resumeDetail } = await openPage(t, {
      width,
      height,
      hasTouch: touch,
      pauseDetail: !touch,
    });
    await page.goto(`${origin}/`);
    await page
      .getByRole('button', {
        name: width === 390 ? 'Journal' : 'Voir tout',
        exact: true,
      })
      .click();
    const journal = page.getByRole('dialog', { name: /^Mon journal/i });
    const link = boxLink(journal);
    await link.waitFor();
    await capture(page, `personal-journal-${width}`);

    await assertFilterGrid(journal, width === 390 ? 1 : 3, 3);
    assert.equal(
      requests.some((url) => url.startsWith(detailPath)),
      false,
    );
    if (touch) {
      await link.tap();
      await page.waitForURL(`**${boxPath}`);
      assert.equal(
        requests.some((url) => url.startsWith(detailPath)),
        false,
      );
      return;
    }
    await journal.getByRole('combobox').last().focus();
    await page.keyboard.press('Tab');
    assert.ok(await link.evaluate((node) => node === document.activeElement));
    const panel = journal.getByRole('dialog', { name: boxCode, exact: true });
    const close = panel.getByRole('button', { name: 'Fermer' });
    await close.waitFor();
    assert.equal(requests.filter((url) => url === detailPath).length, 1);
    assert.ok(
      await close.evaluate((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return node.contains(
          document.elementFromPoint(x + width / 2, y + height / 2),
        );
      }),
      'the preview is not covered or clipped by the personal journal',
    );
    await page.keyboard.press('Tab');
    assert.ok(await close.evaluate((node) => node === document.activeElement));
    resumeDetail();
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
    assert.ok(await link.evaluate((node) => node === document.activeElement));
    assert.ok(await journal.isVisible());
    await page.keyboard.press('Escape');
    await journal.waitFor({ state: 'hidden' });
  });
}

for (const [language, withoutReason, withReason] of [
  [
    'fr',
    'Armoire A → Armoire B, le 6 oct. 2026',
    'Armoire C → Armoire D, le 6 oct. 2026 / Motif : Saisie en double',
  ],
  [
    'en',
    'Armoire A → Armoire B, on 6 Oct 2026',
    'Armoire C → Armoire D, on 6 Oct 2026 / Reason: Saisie en double',
  ],
  [
    'ja',
    'Armoire A → Armoire B、2026/10/06',
    'Armoire C → Armoire D、2026/10/06 / 理由：Saisie en double',
  ],
]) {
  test(`Removed movement dates and optional reasons render in ${language} in a production build`, async (t) => {
    const { page } = await openPage(t, { language });
    await page.goto(`${origin}${historyPath}`);
    await page.getByText(withoutReason, { exact: true }).waitFor();
    await page.getByText(withReason, { exact: true }).waitFor();
    await page.getByText('0', { exact: true }).waitFor();
  });
}
