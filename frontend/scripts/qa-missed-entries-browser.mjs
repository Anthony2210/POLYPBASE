// From frontend/: node --test scripts/qa-missed-entries-browser.mjs
//
// Real-API browser checks for missed records and movements on the box sheet.
// The build and a fresh in-memory SQLite database (seed_demo_data) run on a
// loopback port through visual-baseline-server.py; nothing else is touched.
// qa-missed-entries-fixture.py plans the synthetic volume box on Mondays and
// leaves four missed weeks from 26 Oct. 2026; the fixed instant of 6 Jan.
// 2027 adds five missed weeks after 23 Nov., across the year change.
// Set MISSED_QA_CAPTURES to a directory outside the repository to save the
// captures for the pull request.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const python = join(
  repo,
  '.venv',
  ...(process.platform === 'win32'
    ? ['Scripts', 'python.exe']
    : ['bin', 'python']),
);
const port = '18177';
const base = new URL(`http://127.0.0.1:${port}`);
const instant = '2027-01-06T12:00:00.000Z';
const password = 'polypbase-demo';
const users = {
  admin: 'demo_admin@example.test',
  lab: 'demo_lab@example.test',
  viewer: 'demo_viewer@example.test',
};
const captures = process.env.MISSED_QA_CAPTURES;
const boxCode = 'DEMO-VOL-0002';
const desktop = { viewport: { width: 1440, height: 1000 } };
const tablet = {
  viewport: { width: 1180, height: 820 },
  hasTouch: true,
  isMobile: true,
};
const phone = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};

let workspace;
let server;
let browser;
let page;
let organizationId;
let destination;

function startServer(dist) {
  // OS startup variables only: no credentials, Django settings or proxies.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(systemroot|windir|path|temp|tmp|tmpdir|localappdata|userprofile|home)$/i.test(
        name,
      ),
    ),
  );
  env.PYTHONHASHSEED = '0';
  const child = spawn(
    python,
    [
      join(frontend, 'scripts', 'visual-baseline-server.py'),
      dist,
      port,
      instant,
      join(repo, 'backend'),
      join(frontend, 'scripts', 'qa-missed-entries-fixture.py'),
    ],
    { cwd: repo, env, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited = new Promise((resolve) => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Missed entries QA backend startup timed out')),
      90_000,
    );
    lines.on('line', (line) => {
      if (line === 'visual QA ready') {
        clearTimeout(timeout);
        resolve();
      }
    });
    child.once('error', reject);
    void exited.then((code) =>
      reject(new Error(`Missed entries QA backend exited: ${code}`)),
    );
  });
  return {
    ready,
    async stop() {
      child.kill();
      await exited;
      lines.close();
    },
  };
}

/** A signed-in page of a new browser context, on the Paris organization. */
async function signIn(email, device) {
  const context = await browser.newContext({
    ...device,
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === base.origin
      ? route.continue()
      : route.abort(),
  );
  const signed = await context.newPage();
  signed.setDefaultTimeout(15_000);
  await signed.clock.setFixedTime(new Date(instant));
  await signed.goto(new URL('/login?next=%2F', base).href);
  const login = signed.locator('.login-screen');
  await login.locator('input[type=email]').fill(email);
  await login.locator('input[type=password]').fill(password);
  await login.locator('button[type=submit]').click();
  await signed
    .locator('.pilotage-flow, .organization-choice-page')
    .first()
    .waitFor();
  const profile = await signed.evaluate(async () =>
    (await fetch('/api/profile/')).json(),
  );
  const paris = profile.memberships.find((membership) =>
    /Paris/.test(membership.organization.name),
  ).organization;
  if (await signed.locator('.organization-choice-page').count()) {
    await signed.getByRole('button', { name: paris.name }).first().click();
    await signed.locator('.pilotage-flow').waitFor();
  }
  return { page: signed, organizationId: paris.id };
}

/** A same-origin API call from a signed-in page, with the CSRF token. */
async function api(method, path, body, on = { page, organizationId }) {
  return on.page.evaluate(
    async ({ method, path, body, org }) => {
      const csrf =
        document.cookie
          .split('; ')
          .find((cookie) => cookie.startsWith('csrftoken='))
          ?.split('=')[1] ?? '';
      const response = await fetch(path, {
        method,
        cache: 'no-store',
        headers: {
          'X-Organization-Id': String(org),
          'Content-Type': 'application/json',
          'X-CSRFToken': csrf,
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: response.status, data: await response.json() };
    },
    { method, path, body, org: on.organizationId },
  );
}

async function boxByCode(code, on) {
  const { status, data } = await api(
    'GET',
    `/api/boxes/by-code/${encodeURIComponent(code)}/`,
    undefined,
    on,
  );
  assert.equal(status, 200, `box ${code}`);
  return (await api('GET', `/api/boxes/${data.id}/`, undefined, on)).data;
}

async function capture(name, target = page) {
  if (!captures) return;
  await target.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  const open = target.getByRole('dialog');
  const box = (await open.count()) ? await open.boundingBox() : null;
  const viewport = target.viewportSize();
  const margin = 24;
  const clip = box
    ? {
        x: Math.max(0, box.x - margin),
        y: Math.max(0, box.y - margin),
        width: Math.min(viewport.width, box.width + 2 * margin),
        height: Math.min(viewport.height, box.height + 2 * margin),
      }
    : undefined;
  await target.screenshot({ path: join(captures, `${name}.png`), clip });
}

async function openDetails(target = page) {
  await target.goto(
    new URL(`/boxes/${encodeURIComponent(boxCode)}`, base).href,
  );
  await target.getByRole('tab', { name: 'Détails' }).click();
}

const dialog = (target = page) => target.getByRole('dialog');
const gapRows = (target = page) =>
  target.locator('[role="row"][data-kind="gap"]');
const addMissed = (target = page, name = 'Ajouter un oubli') =>
  target.getByRole('button', { name, exact: true });

/**
 * "Ajouter" sits at the right end of the filter header, on the row of the
 * title and the count, as a small text action; touch keeps a 44 px target.
 */
async function assertInFilterHeader(button, section = 'Rechercher et filtrer') {
  const place = await button.evaluate((node) => {
    const header = node.closest('section > header');
    const rect = (element) => element.getBoundingClientRect();
    const title = rect(header.querySelector('strong'));
    const self = rect(node);
    const after = getComputedStyle(node, '::after');
    return {
      inTablist: !!node.closest('[role="tablist"]'),
      section: header.parentElement.getAttribute('aria-label'),
      headerHeight: rect(header).height,
      headerMin: Number.parseFloat(getComputedStyle(header).minBlockSize),
      headerRight:
        rect(header).right -
        Number.parseFloat(getComputedStyle(header).paddingInlineEnd),
      titleRow: self.top < title.bottom && self.bottom > title.top,
      right: self.right,
      height: self.height,
      borderWidth: getComputedStyle(node).borderInlineStartWidth,
      touchWidth: Number.parseFloat(after.minInlineSize) || 0,
      touchHeight: Number.parseFloat(after.minBlockSize) || 0,
      coarse: matchMedia('(pointer: coarse)').matches,
    };
  });
  assert.equal(place.inTablist, false);
  if (section) assert.equal(place.section, section);
  assert.ok(place.titleRow, 'on the row of the title');
  assert.ok(Math.abs(place.right - place.headerRight) <= 1, 'at the right end');
  // Not a bordered button: the header's underlined text action.
  assert.equal(place.borderWidth, '0px');
  assert.ok(place.height < 44, `text action ${place.height} px high`);
  if (place.coarse) {
    assert.ok(place.touchWidth >= 44 && place.touchHeight >= 44);
  } else {
    assert.ok(
      place.headerHeight <= place.headerMin + 1,
      `header ${place.headerHeight} px high`,
    );
  }
}

/** Nothing on the page is wider than the viewport. */
async function assertNoOverflow(target) {
  const [scroll, width] = await target.evaluate(() => [
    document.documentElement.scrollWidth,
    window.innerWidth,
  ]);
  assert.ok(scroll <= width, `page ${scroll} px wide in ${width} px`);
}

before(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'polypbase-missed-qa-'));
  const dist = join(workspace, 'dist');
  await build({
    root: frontend,
    logLevel: 'error',
    build: { outDir: dist, emptyOutDir: true },
  });
  server = startServer(dist);
  await server.ready;
  if (captures) await mkdir(captures, { recursive: true });
  browser = await chromium.launch();
  ({ page, organizationId } = await signIn(users.admin, desktop));
  const box = await boxByCode(boxCode);
  const zones = (await api('GET', '/api/thermal-zones/')).data;
  destination = (zones.results ?? zones).find(
    (zone) => zone.id !== box.thermal_zone?.id && /^Cabinet /.test(zone.name),
  ).name;
});

after(async () => {
  await browser?.close();
  await server?.stop();
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

test('an Admin on desktop sees one row per run of missed weeks', async () => {
  await openDetails();
  const rows = gapRows();
  await rows.first().waitFor();
  assert.equal(await rows.count(), 2);
  assert.match(
    await rows.nth(1).textContent(),
    /26 oct\. au 22 nov\. 2026.*4 semaines sans relevé/,
  );
  const text = await rows.first().textContent();
  assert.match(text, /30 nov\. 2026/);
  assert.match(text, /3 janv\. 2027/);
  assert.match(text, /5 semaines sans relevé/);
  // The gap is the newest row, above the record of 23 Nov.
  const kinds = await page
    .locator('[role="row"][data-kind]')
    .evaluateAll((nodes) => nodes.slice(0, 2).map((node) => node.dataset.kind));
  assert.deepEqual(kinds, ['gap', 'record']);
  // A search hides the gaps with the records it hides.
  await page.getByRole('searchbox').first().fill('zzz');
  await rows.first().waitFor({ state: 'detached' });
  await page.getByRole('searchbox').first().fill('');
  await rows.first().waitFor();

  // The capture shows the filters and the first rows of the table.
  await page
    .getByRole('tab', { name: 'Détails' })
    .evaluate((node) => node.scrollIntoView({ block: 'start' }));
  await assertInFilterHeader(addMissed());
  // Only with the Details tab.
  await page.getByRole('tab', { name: 'Graphique' }).click();
  assert.equal(await addMissed().count(), 0);
  await page.getByRole('tab', { name: 'Détails' }).click();
  await page
    .getByRole('tab', { name: 'Détails' })
    .evaluate((node) => node.scrollIntoView({ block: 'start' }));
  await addMissed().click();
  assert.deepEqual(await page.getByRole('menuitem').allTextContents(), [
    'Relevé oublié',
    'Déplacement oublié',
  ]);
  await capture('details-menu');
  await page.keyboard.press('Escape');
  await assertNoOverflow(page);
});

test('fills one week of the gap: empty is refused, zero is saved', async () => {
  const trigger = gapRows().first().getByRole('button');
  await trigger.click();
  const form = dialog();
  await form.getByRole('heading', { name: 'Ajouter un relevé' }).waitFor();
  const width = (await form.boundingBox()).width;
  assert.ok(width > 500 && width <= 520, `dialog width ${width}`);
  const day = form.getByLabel('Date', { exact: true });
  assert.equal(await day.getAttribute('min'), '2026-11-30');
  assert.equal(await day.getAttribute('max'), '2027-01-03');
  // The newest neighbour is the record of 23 Nov.
  assert.match(await form.textContent(), /23 nov\. 2026/);
  await day.fill('2026-12-09');
  const polyps = form.getByRole('spinbutton', { name: 'Polypes' });
  const ephyrae = form.getByRole('spinbutton', { name: 'Éphyrules' });
  await polyps.fill('0');
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  assert.equal(await ephyrae.getAttribute('aria-invalid'), 'true');
  assert.equal(await dialog().count(), 1);
  await ephyrae.fill('0');
  await capture('record-dialog');
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  await form.waitFor({ state: 'detached' });

  const box = await boxByCode(boxCode);
  const saved = box.biological_measurements.find(
    (measurement) => measurement.measured_on === '2026-12-09',
  );
  assert.ok(saved, 'the record of 9 Dec. exists');
  assert.equal(saved.polyp_count, 0);
  assert.equal(saved.ephyrae_count, 0);
  assert.equal(saved.salinity_psu, null);
  // One week before it, three weeks after it.
  await page.getByText('3 semaines sans relevé').waitFor();
  const texts = await gapRows().allTextContents();
  assert.equal(texts.length, 3);
  assert.match(texts[0], /14 déc\. 2026.*3 janv\. 2027/);
  assert.match(texts[1], /30 nov\. au 6 déc\. 2026.*Pas de relevé/);
});

test('refuses a week that is already filled at the date field', async () => {
  const trigger = addMissed();
  await trigger.click();
  await page.getByRole('menuitem', { name: 'Relevé oublié' }).click();
  const form = dialog();
  const day = form.getByLabel('Date', { exact: true });
  await day.fill('2026-12-10');
  await form.getByRole('spinbutton', { name: 'Polypes' }).fill('5');
  await form.getByRole('spinbutton', { name: 'Éphyrules' }).fill('2');
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  await day.and(page.locator('[aria-invalid="true"]')).waitFor();
  const described = await day.getAttribute('aria-describedby');
  assert.ok(described, 'the date names its error');
  assert.ok(
    (await page.locator(`[id="${described.split(' ')[0]}"]`).textContent())
      .length > 0,
  );
  assert.equal(
    await form.getByRole('spinbutton', { name: 'Polypes' }).inputValue(),
    '5',
  );
  await page.keyboard.press('Escape');
  await form.waitFor({ state: 'detached' });
  assert.equal(
    await trigger.evaluate((node) => node === document.activeElement),
    true,
  );
});

test('adds a past movement after the last one and names the new place', async () => {
  const before = await boxByCode(boxCode);
  await addMissed().click();
  await page.getByRole('menuitem', { name: 'Déplacement oublié' }).click();
  const form = dialog();
  await form.getByRole('heading', { name: 'Ajouter un déplacement' }).waitFor();
  assert.deepEqual(await form.locator('figure figcaption').allTextContents(), [
    'Avant',
    'Après',
  ]);
  await form.getByLabel('Date', { exact: true }).fill('2026-12-02');
  await form.getByLabel('Destination').selectOption({ label: destination });
  await form
    .getByText(`La boîte sera maintenant dans ${destination}.`)
    .waitFor();
  await capture('movement-dialog');
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  await form.waitFor({ state: 'detached' });
  const after = await boxByCode(boxCode);
  assert.equal(after.movements.length, before.movements.length + 1);
  assert.equal(after.thermal_zone.name, destination);
  // The movement row sits beside the one-week gap.
  await page
    .getByRole('row', { name: new RegExp(`→ ${destination}`) })
    .first()
    .waitFor();
  assert.equal(await gapRows().count(), 3);
});

test('offers to move the next movement earlier when it goes to the same place', async () => {
  await addMissed().click();
  await page.getByRole('menuitem', { name: 'Déplacement oublié' }).click();
  const form = dialog();
  const day = form.getByLabel('Date', { exact: true });
  await day.fill('2026-11-26');
  await form.getByLabel('Destination').selectOption({ label: destination });
  await form.getByLabel('Note').fill('Oubli du jeudi');
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  await form
    .getByRole('heading', { name: 'Avancer le déplacement ?' })
    .waitFor();
  assert.match(
    await form.textContent(),
    new RegExp(
      `Le déplacement du 2 déc\\. 2026 va déjà vers ${destination}\\.`,
    ),
  );
  await capture('advance-dialog');
  // Cancel returns to the form with what was typed.
  await form.getByRole('button', { name: 'Annuler' }).click();
  await form.getByRole('heading', { name: 'Ajouter un déplacement' }).waitFor();
  assert.equal(await day.inputValue(), '2026-11-26');
  assert.equal(await form.getByLabel('Note').inputValue(), 'Oubli du jeudi');
  await form.getByRole('button', { name: 'Enregistrer' }).click();
  await form.getByRole('button', { name: 'Avancer' }).click();
  await form.waitFor({ state: 'detached' });
  const box = await boxByCode(boxCode);
  const moved = box.movements.filter((movement) =>
    movement.to_thermal_zone?.name
      ? movement.to_thermal_zone.name === destination
      : true,
  );
  assert.ok(
    box.movements.some((movement) =>
      movement.moved_at.startsWith('2026-11-26'),
    ),
    JSON.stringify(moved.map((movement) => movement.moved_at)),
  );
  assert.equal(
    box.movements.some((movement) =>
      movement.moved_at.startsWith('2026-12-02'),
    ),
    false,
  );
});

test('at 1024 px the desktop menu and dialog still fit', async () => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await openDetails();
  // The button appears with the weeks.
  await gapRows().first().waitFor();
  await addMissed().click();
  await page.getByRole('menuitem').first().waitFor();
  assert.equal(await page.getByRole('menuitem').count(), 2);
  await page.getByRole('menuitem', { name: 'Relevé oublié' }).click();
  const box = await dialog().boundingBox();
  assert.ok(box.x >= 0 && box.x + box.width <= 1024);
  await page.keyboard.press('Escape');
  await assertNoOverflow(page);
  await page.setViewportSize(desktop.viewport);
});

for (const [name, device] of [
  ['tablet', tablet],
  ['phone', phone],
]) {
  test(`an Admin on ${name} adds only the previous week, never a movement`, async () => {
    const signed = await signIn(users.admin, device);
    await openDetails(signed.page);
    const rows = gapRows(signed.page);
    await rows.first().waitFor();
    assert.equal(await rows.count(), 1);
    assert.match(
      await rows.first().textContent(),
      /28 déc\. 2026.*3 janv\. 2027.*Pas de relevé/,
    );
    // One choice: the button opens the record dialog directly.
    const add = addMissed(signed.page, 'Ajouter un relevé');
    await assertInFilterHeader(add);
    assert.equal(await addMissed(signed.page).count(), 0);
    await add.click();
    const form = dialog(signed.page);
    await form.getByRole('heading', { name: 'Ajouter un relevé' }).waitFor();
    const day = form.getByLabel('Date', { exact: true });
    assert.equal(await day.getAttribute('min'), '2026-12-28');
    assert.equal(await day.getAttribute('max'), '2027-01-03');
    const box = await form.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= device.viewport.width);
    await assertNoOverflow(signed.page);
    await signed.page.context().close();
  });
}

test('a technician on tablet sees the same week as an Admin on tablet', async () => {
  const signed = await signIn(users.lab, tablet);
  await openDetails(signed.page);
  const rows = gapRows(signed.page);
  await rows.first().waitFor();
  assert.equal(await rows.count(), 1);
  assert.match(await rows.first().textContent(), /28 déc\. 2026/);
  const box = await boxByCode(boxCode, signed);
  assert.equal(box.can_insert_movement, false);
  await signed.page.context().close();
});

test('a viewer sees no missed week and no button', async () => {
  const signed = await signIn(users.viewer, desktop);
  await openDetails(signed.page);
  await signed.page
    .locator('[role="row"][data-kind="record"]')
    .first()
    .waitFor();
  assert.equal(await gapRows(signed.page).count(), 0);
  for (const name of [
    'Ajouter un oubli',
    'Ajouter un relevé',
    'Ajouter un déplacement',
  ])
    assert.equal(await addMissed(signed.page, name).count(), 0);
  const box = await boxByCode(boxCode, signed);
  assert.equal(box.can_insert_movement, false);
  await signed.page.context().close();
});

/** A synthetic reconstructed movement added to the box history answer. */
const reconstructed = (from, to) => {
  const observation = ([year, week, start]) => ({
    reading_id: 990000 + week,
    biological_measurement_id: 990000 + week,
    iso_year: year,
    iso_week: week,
    week_start: start,
    environment_temperature_c: '15',
    association_status: 'confirmed',
    sources: [],
  });
  return {
    id: `historical-transition:qa-${from[1]}`,
    box_id: 0,
    status: 'established',
    from_environment_c: '15',
    to_environment_c: '10',
    from_thermal_zone: { id: 990001, name: 'Étuve 15 °C' },
    to_thermal_zone: { id: 990002, name: 'Étuve 10 °C' },
    origin_observation: observation(from),
    destination_observation: observation(to),
    representation: { kind: 'location_periods' },
    blockers: [],
    planner_candidate_ids: [],
    adds_location_history: true,
  };
};

async function injectReconstructed(target, transitions) {
  await target.route(/\/api\/boxes\/\d+\/history\/(\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.historical_transitions = [
      ...(json.historical_transitions ?? []),
      ...transitions,
    ];
    await route.fulfill({ response, json });
  });
}

/** Width of the Date column, and whether any date cell overflows it. */
const dateColumn = (target) =>
  target.evaluate(() => {
    const table = document.querySelector('[role="table"]');
    const cells = [...table.querySelectorAll('[role="row"] > :first-child')];
    return {
      width: Math.round(cells[0].getBoundingClientRect().width),
      overflow: cells.some((cell) => cell.scrollWidth > cell.clientWidth + 1),
      tableOverflow: table.scrollWidth > table.clientWidth + 1,
    };
  });

for (const [name, device] of [
  ['desktop', desktop],
  ['tablet', tablet],
  ['phone', phone],
]) {
  test(`on ${name}, a long reconstructed range keeps the Date column`, async () => {
    // A reader: no missed weeks, whose ranges would already widen the column.
    const signed = await signIn(users.viewer, device);
    const records = signed.page.locator('[role="row"][data-kind="record"]');
    await openDetails(signed.page);
    await records.first().waitFor();
    const before = await dateColumn(signed.page);

    await injectReconstructed(signed.page, [
      reconstructed([2026, 53, '2026-12-28'], [2027, 1, '2027-01-04']),
      reconstructed([2026, 33, '2026-08-10'], [2026, 34, '2026-08-17']),
    ]);
    await openDetails(signed.page);
    const moves = signed.page.locator('[role="row"][data-kind="move"]', {
      hasText: 'date estimée',
    });
    await moves.first().waitFor();
    assert.equal(await moves.count(), 2);
    assert.match(
      await moves.first().textContent(),
      /^28 déc\. 2026 au 10 janv\. 2027/,
    );
    assert.equal(
      await signed.page.getByText('Déplacement historique reconstruit').count(),
      0,
    );
    // The sentence stays for screen readers.
    await signed.page
      .getByText('Réalisé entre les relevés des semaines 33 et 34 de 2026.')
      .waitFor({ state: 'attached' });
    const after = await dateColumn(signed.page);
    if (name !== 'phone') assert.equal(after.width, before.width);
    assert.equal(after.overflow, false);
    assert.equal(after.tableOverflow, false);
    await assertNoOverflow(signed.page);
    if (name === 'desktop') {
      await moves
        .nth(1)
        .evaluate((node) => node.scrollIntoView({ block: 'center' }));
      await capture('details-reconstructed', signed.page);
    }
    await signed.page.context().close();
  });
}

/** Document position of the tab line and of each tab. */
const tabGeometry = (target) =>
  target
    .getByRole('tablist')
    .first()
    .evaluate((list) => {
      const box = (node) => {
        const rect = node.getBoundingClientRect();
        return [rect.x, rect.y + window.scrollY, rect.width, rect.height].map(
          (value) => Math.round(value * 10) / 10,
        );
      };
      return [box(list), ...[...list.children].map(box)];
    });

for (const language of ['fr', 'ja']) {
  for (const width of [390, 468, 768, 1024, 1440]) {
    test(`in ${language} at ${width} px, switching tabs moves nothing`, async () => {
      const device =
        width === 1440
          ? { viewport: { width, height: 1000 } }
          : {
              viewport: { width, height: 900 },
              hasTouch: true,
              isMobile: true,
            };
      const signed = await signIn(users.admin, device);
      try {
        if (language !== 'fr')
          assert.equal(
            (
              await api(
                'PATCH',
                '/api/profile/',
                { interface_language: language },
                signed,
              )
            ).status,
            200,
          );
        await signed.page.goto(
          new URL(`/boxes/${encodeURIComponent(boxCode)}`, base).href,
        );
        const tabs = signed.page.getByRole('tab');
        await tabs.first().waitFor();
        // Graphique, Détails, Parenté, and Modifications for an Admin.
        const count = await tabs.count();
        assert.ok(count >= 3);
        const geometry = [];
        for (const index of [...Array(count).keys(), 0]) {
          await tabs.nth(index).click();
          if (index === 1) {
            // The action appears with the missing weeks: wait for both.
            await gapRows(signed.page).first().waitFor();
            await signed.page
              .locator('section > header[data-action] button')
              .first()
              .waitFor();
          }
          geometry.push(await tabGeometry(signed.page));
        }
        for (const other of geometry.slice(1))
          assert.deepEqual(other, geometry[0]);
        await tabs.nth(1).click();
        const add = signed.page
          .locator('section > header[data-action] .button-icon-label')
          .first();
        await assertInFilterHeader(
          add.locator('xpath=ancestor::button[1]'),
          language === 'fr' ? undefined : null,
        );
        await assertNoOverflow(signed.page);
        await signed.page
          .getByRole('tablist')
          .first()
          .evaluate((node) => node.scrollIntoView({ block: 'start' }));
        await capture(`tabs-details-${language}-${width}`, signed.page);
      } finally {
        if (language !== 'fr')
          await api(
            'PATCH',
            '/api/profile/',
            { interface_language: 'fr' },
            signed,
          );
        await signed.page.context().close();
      }
    });
  }
}
