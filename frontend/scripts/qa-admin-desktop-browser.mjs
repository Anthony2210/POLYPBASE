// From frontend/: node --test scripts/qa-admin-desktop-browser.mjs
// Set POLYPBASE_ADMIN_SCREENSHOTS=1 to keep synthetic Administration screenshots.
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
import { registerNavigationStillnessCases } from './navigation-stillness-browser-cases.mjs';

const sections = [
  {
    path: 'team',
    label: 'Équipe',
    id: 'admin-accounts',
    heading: 'Équipe et accès',
    action: 'Nouvel accès',
  },
  {
    path: 'box-inventory',
    label: 'Inventaire',
    id: 'admin-inventory',
    heading: 'Inventaire des boîtes',
  },
  {
    path: 'species',
    label: 'Espèces',
    id: 'admin-species',
    heading: 'Espèces',
    action: 'Nouvelle espèce',
  },
  {
    path: 'laboratory',
    label: 'Emplacements',
    id: 'admin-environment',
    heading: 'Emplacements',
    action: 'Ajouter un emplacement',
  },
  {
    path: 'transfers',
    label: 'Envois et réceptions',
    id: 'admin-transfers',
    action: 'Envoyer',
  },
  {
    path: 'history',
    label: 'Historique',
    id: 'admin-history',
    heading: 'Actions de la structure',
  },
  {
    path: 'settings',
    label: 'Paramètres de la structure',
    id: 'admin-institution-settings',
    heading: 'Paramètres de la structure',
  },
];
const href = (section) => `/administration/${section.path}`;
const apiPath = /^\/(?:api|boites|accounts|bac)(?:\/|$)/;
const exact = { exact: true };
let vite, server, cacheDir, browser, origin, evidenceDir;

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'polypbase-admin-qa-'));
  if (process.env.POLYPBASE_ADMIN_SCREENSHOTS === '1') {
    evidenceDir = await mkdtemp(join(tmpdir(), 'polypbase-admin-evidence-'));
    console.log(`Administration screenshots: ${evidenceDir}`);
  }
  server = createHttpServer();
  // Use the real app and styles without reading env files or enabling Vite's API proxy.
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

async function openPage(
  t,
  width,
  count,
  {
    hasTouch = false,
    height = 900,
    reducedMotion = 'reduce',
    forcedColors,
  } = {},
) {
  const fixtures = adminFixtures(count);
  const context = await browser.newContext({
    viewport: { width, height },
    locale: 'fr-FR',
    hasTouch,
    reducedMotion,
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
    if (target === origin && request.method() === 'GET') {
      if (!apiPath.test(pathname)) return route.continue();
      const photo = emptyProfilePhotoResponse(route, pathname);
      if (photo) return photo;
      const unscoped = ['/api/profile/', '/api/auth/session/'].includes(
        pathname,
      );
      if (
        Object.hasOwn(fixtures, pathname) &&
        (unscoped ||
          request.headers()['x-organization-id'] === String(organization.id))
      ) {
        return route.fulfill({ json: fixtures[pathname] });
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
  return page;
}

registerNavigationStillnessCases(openPage, () => origin);

test('Profile photo menu focuses its first action with reduced motion', async (t) => {
  const page = await openPage(t, 1440, 0, { reducedMotion: 'reduce' });
  await page.goto(`${origin}/profile`);
  const trigger = page
    .getByRole('button', { name: 'Gérer la photo de profil', ...exact })
    .and(page.locator(':not([aria-disabled="true"])'));
  await trigger.press('ArrowDown');
  const menu = page.getByRole('menu', {
    name: 'Gérer la photo de profil',
    ...exact,
  });
  const add = menu.getByRole('menuitem', {
    name: 'Ajouter une photo',
    ...exact,
  });
  await add.and(page.locator(':focus')).waitFor({ timeout: 2_000 });
  assert.equal(await menu.getByRole('menuitem').count(), 1);
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await trigger.and(page.locator(':focus')).waitFor();
});

test('Team invitation shows both required errors and focuses the first invalid name', async (t) => {
  const page = await openPage(t, 1440, 0);
  await page.goto(`${origin}/administration/team`);
  await page.getByRole('button', { name: 'Nouvel accès', ...exact }).click();
  const dialog = page.getByRole('dialog', { name: 'Nouvel accès', ...exact });
  const first = dialog.getByRole('textbox', { name: 'Prénom', ...exact });
  const last = dialog.getByRole('textbox', { name: 'Nom', ...exact });
  const submit = dialog.getByRole('button', {
    name: 'Ajouter l’accès',
    ...exact,
  });
  await submit.press('Enter');
  await first.and(page.locator(':focus')).waitFor();
  for (const field of [first, last]) {
    const errorId = await field.getAttribute('aria-describedby');
    const error = dialog.locator(`[id="${errorId}"]`);
    assert.equal(await error.textContent(), 'Saisir une valeur.');
    const [inputBounds, errorBounds] = await Promise.all([
      field.boundingBox(),
      error.boundingBox(),
    ]);
    assert.ok(
      inputBounds &&
        errorBounds &&
        errorBounds.y >= inputBounds.y + inputBounds.height,
    );
  }
  if (evidenceDir) {
    await dialog.screenshot({
      path: join(evidenceDir, 'team-invitation-required-errors.png'),
    });
  }
  await first.fill('É-X');
  await submit.press('Enter');
  await last.and(page.locator(':focus')).waitFor();
  assert.equal(await first.getAttribute('aria-invalid'), 'false');
});

async function assertSameLine(first, second, message) {
  assert.equal(await first.count(), 1, `${message}: ${first}`);
  assert.equal(await second.count(), 1, `${message}: ${second}`);
  const [a, b] = await Promise.all([first.boundingBox(), second.boundingBox()]);
  assert.ok(a && b, `${message}: both elements must be visible`);
  // Use overlap, not equal top edges: a count and a button have different heights.
  const overlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  const sideBySide = a.x + a.width <= b.x + 1 || b.x + b.width <= a.x + 1;
  assert.ok(overlap >= Math.min(a.height, b.height) / 2 && sideBySide, message);
}

function adminNav(page) {
  return page.getByRole('navigation', {
    name: 'Navigation administrateur',
    ...exact,
  });
}

async function assertActiveLink(nav, section) {
  const current = nav.locator('a[aria-current="page"]');
  const link = nav.getByRole('link', { name: section.label, ...exact });
  await link.and(current).waitFor();
  assert.equal(
    await current.count(),
    1,
    'Only the current section is marked active',
  );
}

async function checkHeader(page) {
  const nav = adminNav(page);
  await nav.waitFor();
  const heading = page.getByRole('heading', { level: 1 });
  assert.equal(await heading.count(), 1, 'Exactly one page-level heading');
  const header = page.locator('.page-heading').filter({ has: heading });
  const title = header.locator('h1').and(
    header.getByRole('heading', {
      name: 'Administration',
      level: 1,
      ...exact,
    }),
  );
  const institution = header.getByText(organization.name, exact);
  await page.evaluate(() => document.fonts.ready);
  assert.equal(
    await header.evaluate((el) => getComputedStyle(el).alignItems),
    'baseline',
  );
  await assertSameLine(
    title,
    institution,
    'Administration title and institution sit side by side',
  );
  // The Administration title must reuse the shared page-heading spacing rather
  // than a page-local override, so its gap to the section tabs matches other pages.
  const sharedSpacing = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.marginBottom = 'var(--space-6)';
    document.body.append(probe);
    const value = getComputedStyle(probe).marginBottom;
    probe.remove();
    return value;
  });
  assert.equal(
    await title.evaluate((el) => getComputedStyle(el).marginBottom),
    sharedSpacing,
    'Administration title keeps the shared page-heading bottom spacing',
  );
}

function underlineStyles(link) {
  return link.evaluate((element) => {
    const marker = document.createElement('span');
    marker.style.color = 'var(--color-primary)';
    marker.hidden = true;
    element.append(marker);
    const primary = getComputedStyle(marker).color;
    marker.remove();
    const style = getComputedStyle(element);
    return {
      primary,
      width: style.borderBlockEndWidth,
      color: style.borderBlockEndColor,
      line: style.borderBlockEndStyle,
      background: style.backgroundColor,
      image: style.backgroundImage,
    };
  });
}

async function checkSectionNavigation(page) {
  const nav = adminNav(page);
  await nav.waitFor();
  assert.deepEqual(
    await nav
      .getByRole('link')
      .evaluateAll((anchors) =>
        anchors.map((a) => [a.textContent.trim(), a.getAttribute('href')]),
      ),
    sections.map((section) => [section.label, href(section)]),
  );
  assert.equal(await nav.getByRole('tab').count(), 0);
  assert.equal(await nav.getByRole('tablist').count(), 0);
  await assertActiveLink(nav, sections[0]);
  const active = nav.getByRole('link', { name: 'Équipe', ...exact });
  await page.mouse.move(0, 0);
  const rest = await underlineStyles(active);
  await active.hover();
  const hover = await underlineStyles(active);

  const inventory = nav.getByRole('link', { name: 'Inventaire', ...exact });
  const inactive = await underlineStyles(inventory);
  await inventory.hover();
  const inactiveHover = await underlineStyles(inventory);
  for (const style of [inactive, inactiveHover]) {
    assert.equal(style.color, 'rgba(0, 0, 0, 0)', 'No inactive underline');
    assert.equal(style.background, 'rgba(0, 0, 0, 0)', 'No inactive tint');
    assert.equal(style.image, 'none');
  }
  assert.equal(
    await nav.evaluate((el) => getComputedStyle(el).borderBlockEndWidth),
    '1px',
  );
  await inventory.click();
  await page.waitForURL(`${origin}${href(sections[1])}`);
  await assertActiveLink(nav, sections[1]);
  const expected = ({ primary }) => ({
    primary,
    width: '2px',
    color: primary,
    line: 'solid',
    background: 'rgba(0, 0, 0, 0)',
    image: 'none',
  });
  assert.deepEqual(
    { rest, hover },
    { rest: expected(rest), hover: expected(hover) },
    'Active underline uses the primary token without a background at rest or on hover',
  );
}

async function readyPanel(page, section, count) {
  await page.goto(`${origin}${href(section)}`);
  await assertActiveLink(adminNav(page), section);
  const panel = page.locator(`#${section.id}`);
  await panel.waitFor();
  const readyText = {
    team: count
      ? 'member-11@example.test'
      : 'Aucun compte à afficher pour cette structure.',
    'box-inventory': count ? 'QA-BOX-10' : 'Aucune boîte dans l’inventaire',
    transfers: 'Aucune proposition de don',
    history: 'Aucune action enregistrée.',
    settings: 'Écart à la consigne',
  }[section.path];
  if (readyText) await panel.getByText(readyText, exact).waitFor();
  else
    await panel
      .getByRole('button', { name: section.action, ...exact })
      .waitFor();
  await page.evaluate(() => document.fonts.ready);
  return panel;
}

async function checkSectionHeadings(page, panel, section) {
  // The two transfer lists already have visible headings below the page title.
  if (section.path === 'transfers') {
    const outgoing = panel.getByRole('heading', { name: 'Envois', ...exact });
    const incomingPanel = page.locator('#admin-receipts');
    const incoming = incomingPanel.getByRole('heading', {
      name: 'Réceptions',
      ...exact,
    });
    await outgoing.waitFor();
    await incoming.waitFor();
    assert.equal(await panel.getByRole('heading').count(), 1);
    assert.equal(await incomingPanel.getByRole('heading').count(), 1);
    await incomingPanel.getByText('Aucune proposition de don', exact).waitFor();
    assert.equal(
      await page
        .getByRole('heading', { name: section.label, ...exact })
        .count(),
      0,
      'No combined Transfers heading',
    );
  } else {
    const heading = panel.getByRole('heading', {
      name: section.heading,
      level: 2,
      ...exact,
    });
    assert.equal(await heading.count(), 1, 'Section heading is accessible');
    assert.equal(await panel.getByRole('heading', { level: 2 }).count(), 1);
    assert.equal(
      await panel
        .and(page.getByRole('region', { name: section.heading, ...exact }))
        .count(),
      1,
      'The region remains named',
    );
    assert.deepEqual(
      await heading.evaluate((element) => {
        const { position, clip, overflow } = getComputedStyle(element);
        const { width, height } = element.getBoundingClientRect();
        return {
          tag: element.tagName,
          position,
          clip,
          overflow,
          width,
          height,
        };
      }),
      {
        tag: 'H2',
        position: 'absolute',
        clip: 'rect(0px, 0px, 0px, 0px)',
        overflow: 'hidden',
        width: 1,
        height: 1,
      },
      'The native heading is clipped and does not occupy space in the layout',
    );
  }
}

async function checkAction(panel, name, hasIcon = false, usesGhost = false) {
  const action = panel.getByRole('button', { name, ...exact });
  await action.waitFor();
  assert.equal(
    await action.evaluate((el) =>
      el.classList.contains('label-list-ghost-button'),
    ),
    usesGhost,
    usesGhost
      ? `${name} uses the shared Labels ghost button`
      : `${name} keeps its existing button style`,
  );
  assert.equal(
    await action.locator('svg, img, [role="img"]').count(),
    hasIcon ? 1 : 0,
    hasIcon ? `${name} has its icon` : `${name} is iconless`,
  );
  const search = panel.getByRole('searchbox');
  if (await search.count()) {
    await assertSameLine(action, search, `${name} stays on the filter line`);
  }
}

async function checkTeamCount(panel, count) {
  const action = panel.getByRole('button', { name: 'Nouvel accès', ...exact });
  const total = panel.getByText(
    new RegExp(`^${count} (?:comptes?|membres?|accès)$`),
  );
  await assertSameLine(
    action,
    total,
    'Team count is on the New access action line',
  );
}

async function checkInventoryCount(panel, count) {
  const total = panel.getByText(`${count} boîtes`, exact);
  const filters = [
    panel.getByRole('searchbox', { name: 'Rechercher', ...exact }),
    ...['Statut', 'Emplacement', 'Année de création'].map((name) =>
      panel.getByRole('combobox', { name, ...exact }),
    ),
  ];
  for (const filter of filters) {
    await assertSameLine(
      filter,
      total,
      'Inventory count stays on the filter line',
    );
  }
}

async function checkInstitutionSettings(page, width) {
  const section = sections.find(({ path }) => path === 'settings');
  const panel = await readyPanel(page, section, 0);
  const form = panel.getByRole('form', { name: section.label });
  const card = form.getByRole('region', { name: 'Températures' });
  const setting = card.getByRole('region', { name: 'Écart à la consigne' });
  const normal = form.getByRole('textbox', { name: 'Normal jusqu’à °C' });
  const watch = form.getByRole('textbox', { name: 'À surveiller jusqu’à °C' });
  const cancel = form.getByRole('button', { name: 'Annuler', ...exact });
  const save = form.getByRole('button', { name: 'Enregistrer', ...exact });
  const out = form.getByText('au-delà de 1,5 °C', exact);
  await normal.waitFor();
  assert.equal(await normal.inputValue(), '0,5');
  assert.equal(await watch.inputValue(), '1,5');
  assert.equal(await save.count(), 0);
  assert.equal(await cancel.count(), 0);
  const cardBox = await card.boundingBox();
  const panelBox = await panel.boundingBox();

  assert.ok(
    Math.abs(cardBox.width - panelBox.width) <= 1,
    `Card width ${cardBox.width}; panel width ${panelBox.width}`,
  );
  assert.ok(cardBox.x + cardBox.width < width);
  if (evidenceDir && width === 1440)
    await page.screenshot({ path: join(evidenceDir, 'settings-1440.png') });
  const [normalBox, watchBox] = await Promise.all([
    normal.boundingBox(),
    watch.boundingBox(),
  ]);
  assert.equal(normalBox.y, watchBox.y, 'Threshold inputs share a row');
  assert.equal(normalBox.width, 52);
  assert.equal(normalBox.height, 34);
  await assertSameLine(
    setting.getByText('Écart à la consigne', exact),
    normal,
    'Setting label stays on the control row',
  );
  assert.equal(await form.locator('svg[aria-hidden="true"] line').count(), 3);
  for (const [index, control] of [normal, watch, out].entries()) {
    const curve = form.locator('svg[aria-hidden="true"]').nth(index);
    await assertSameLine(
      control,
      curve,
      'Example curve stays alongside its control',
    );
    const [curveBox, controlBox] = await Promise.all([
      curve.boundingBox(),
      control.boundingBox(),
    ]);
    assert.ok(curveBox.x + curveBox.width < controlBox.x);
    assert.ok(curveBox.width >= 36 && curveBox.width <= 40);
    assert.equal(curveBox.height, 16);
    assert.ok(
      controlBox.x + controlBox.width <= cardBox.x + cardBox.width,
      `Level ${index + 1} ends at ${controlBox.x + controlBox.width}; card ends at ${cardBox.x + cardBox.width}`,
    );
  }
  await assertSameLine(watch, out, 'All levels share a row');

  await watch.fill('2,5');
  await form.getByText('au-delà de 2,5 °C', exact).waitFor();
  await form.getByText('1 modification non enregistrée', exact).waitFor();
  assert.ok(await save.isEnabled());
  assert.equal(await card.getByRole('button').count(), 0);
  await assertSameLine(cancel, save, 'Actions share a footer row');
  const saveBox = await save.boundingBox();
  assert.ok(saveBox.y >= cardBox.y + cardBox.height);
  const editedCard = await card.boundingBox();
  assert.ok(
    Math.abs(saveBox.x + saveBox.width - editedCard.x - editedCard.width) <= 1,
    `Save ends at ${saveBox.x + saveBox.width}; edited card ends at ${editedCard.x + editedCard.width}`,
  );
  if (evidenceDir && width === 1024)
    await page.screenshot({ path: join(evidenceDir, 'settings-1024.png') });
  await normal.fill('0');
  await normal.press('Tab');
  await form.getByText('Saisir une valeur supérieure à 0.', exact).waitFor();
  assert.equal(await normal.getAttribute('aria-invalid'), 'true');
  assert.ok(await save.isDisabled());
  await cancel.click();
  assert.equal(await normal.inputValue(), '0,5');
  assert.equal(await watch.inputValue(), '1,5');
  assert.equal(await save.count(), 0);
  assert.equal(await cancel.count(), 0);

  const settingsUrl = `${origin}/api/institution/settings/`;
  await page.route(settingsUrl, (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    return route.fulfill({
      json: {
        temperature_watch_threshold_c: '0.5',
        temperature_out_threshold_c: '2.5',
        time_zone: 'Europe/Paris',
        can_edit: true,
      },
    });
  });
  await watch.fill('2,5');
  const [request] = await Promise.all([
    page.waitForRequest(
      (req) => req.url() === settingsUrl && req.method() === 'PUT',
    ),
    watch.press('Enter'),
  ]);
  assert.equal(request.headers()['x-organization-id'], String(organization.id));
  assert.deepEqual(request.postDataJSON(), {
    temperature_watch_threshold_c: '0.5',
    temperature_out_threshold_c: '2.5',
  });
  await form.getByRole('status').getByText('Enregistré', exact).waitFor();
  assert.equal(await save.count(), 0);
  assert.equal(await cancel.count(), 0);
}

test('Institution settings confirm leaving via tabs and browser Back', async (t) => {
  const page = await openPage(t, 1440, 0);
  const settings = sections.find(({ path }) => path === 'settings');
  const team = sections[0];
  await readyPanel(page, team, 0);
  const nav = adminNav(page);
  const teamLink = nav.getByRole('link', { name: team.label, ...exact });
  const settingsLink = nav.getByRole('link', {
    name: settings.label,
    ...exact,
  });
  await settingsLink.click();
  const watch = page.getByRole('textbox', { name: 'À surveiller jusqu’à °C' });
  await watch.fill('2,5');
  const dialog = page.getByRole('dialog', {
    name: 'Quitter sans enregistrer ?',
  });
  const stay = dialog
    .getByRole('button', { name: 'Annuler', ...exact })
    .filter({ hasText: 'Annuler' });
  await teamLink.click();
  await stay.click();
  assert.equal(page.url(), `${origin}${href(settings)}`);
  assert.equal(await watch.inputValue(), '2,5');

  await page.goBack();
  await stay.click();
  await page.waitForURL(`${origin}${href(settings)}`);
  assert.equal(await watch.inputValue(), '2,5');
  await page.goBack();
  await dialog
    .getByRole('button', { name: 'Quitter sans enregistrer', ...exact })
    .click();
  await assertActiveLink(nav, team);
  await settingsLink.click();
  await watch.waitFor();
  assert.equal(await watch.inputValue(), '1,5');
  await teamLink.click();
  await assertActiveLink(nav, team);
  assert.equal(await dialog.count(), 0);
});

for (const [device, width] of [
  ['landscape touch tablet', 960],
  ['touch phone', 390],
]) {
  test(`Institution settings redirects on a ${device}`, async (t) => {
    const page = await openPage(t, width, 0, { hasTouch: true });
    const settings = sections.find(({ path }) => path === 'settings');
    const settingsRequests = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/institution/settings/')
        settingsRequests.push(request.url());
    });
    await page.goto(`${origin}${href(settings)}`);
    await page.waitForURL(`${origin}/`);
    assert.equal(await adminNav(page).count(), 0);
    assert.equal(await page.locator(`#${settings.id}`).count(), 0);
    assert.deepEqual(settingsRequests, []);
  });

  test(`Team redirects on a ${device}`, async (t) => {
    const page = await openPage(t, width, 0, { hasTouch: true });
    const membersRequests = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/accounts/members/')
        membersRequests.push(request.url());
    });
    await page.goto(`${origin}/administration/team`);
    await page.waitForURL(`${origin}/`);
    assert.equal(await adminNav(page).count(), 0);
    assert.equal(await page.locator('#admin-accounts').count(), 0);
    assert.deepEqual(membersRequests, []);
  });
}

for (const width of [1440, 1024]) {
  test(`Administration header and section controls at ${width} px`, {
    timeout: 90_000,
  }, async (t) => {
    const count = 2;
    const page = await openPage(t, width, count);
    await page.goto(`${origin}${href(sections[0])}`);
    await t.test('one page heading with adjacent institution', () =>
      checkHeader(page),
    );
    await t.test('section landmark, current link and underline', () =>
      checkSectionNavigation(page),
    );
    for (const section of sections) {
      await t.test(section.label, async (sectionTest) => {
        const panel = await readyPanel(page, section, count);
        await sectionTest.test('section headings', () =>
          checkSectionHeadings(page, panel, section),
        );
        if (section.path === 'settings') {
          const timeZone = panel.getByRole('region', {
            name: 'Fuseau horaire',
          });
          await timeZone.getByText('Europe/Paris', exact).waitFor();
          assert.equal(
            await timeZone.locator('input, select, button').count(),
            0,
          );
        }
        if (section.path === 'laboratory') {
          await sectionTest.test(
            'location groups and stable membership dialog',
            async () => {
              const addLocation = panel.getByRole('button', {
                name: 'Ajouter un emplacement',
                ...exact,
              });
              const addBlock = panel.getByRole('button', {
                name: 'Ajouter un bloc',
                ...exact,
              });
              const toolbar = panel.locator('.admin-section-toolbar');
              assert.equal(await addLocation.locator('svg').count(), 0);
              assert.equal(await addBlock.locator('svg').count(), 0);
              assert.equal(
                await addLocation.evaluate((button) =>
                  button.classList.contains('secondary-button'),
                ),
                true,
              );
              assert.equal(
                await addBlock.evaluate((button) =>
                  button.classList.contains('secondary-button'),
                ),
                true,
              );
              const toolbarBox = await toolbar.boundingBox();
              const addLocationBox = await addLocation.boundingBox();
              const addBlockBox = await addBlock.boundingBox();
              assert.ok(toolbarBox && addLocationBox && addBlockBox);
              assert.ok(addBlockBox.x > addLocationBox.x);
              assert.ok(
                Math.abs(
                  addBlockBox.x +
                    addBlockBox.width -
                    (toolbarBox.x + toolbarBox.width),
                ) < 1,
                'add buttons stay right-aligned in the toolbar',
              );
              const group = panel.getByRole('region', {
                name: 'ArmoireScypho (1)',
                ...exact,
              });
              await group.getByRole('table').waitFor();
              assert.deepEqual(
                await panel
                  .getByRole('heading', { level: 3 })
                  .allTextContents(),
                [
                  'ArmoireScypho (1)',
                  'BainMarieHydro (1)',
                  'étuve témoin (0)',
                  'Sans bloc (1)',
                ],
              );
              assert.equal(
                await panel
                  .getByRole('columnheader', { name: 'Bloc', ...exact })
                  .count(),
                0,
              );
              const table = group.getByRole('table');
              const groupHeader = group.locator('header');
              const headerBox = await groupHeader.boundingBox();
              const tableBox = await table.boundingBox();
              const beforeDialog = tableBox;
              const title = group.getByRole('heading', {
                name: 'ArmoireScypho (1)',
                ...exact,
              });
              const actions = group.getByRole('button', {
                name: 'Actions ArmoireScypho',
              });
              const titleBox = await title.boundingBox();
              const actionsBox = await actions.boundingBox();
              assert.ok(headerBox && tableBox && titleBox && actionsBox);
              assert.ok(titleBox.x < actionsBox.x);
              assert.equal(await actions.locator('svg').count(), 1);
              await actions.click();
              const blockMenu = page.getByRole('menu', {
                name: 'Actions ArmoireScypho',
              });
              const choose = blockMenu.getByRole('menuitem', {
                name: 'Choisir les emplacements',
                ...exact,
              });
              const trigger = actions;
              const noBlockGroup = panel.getByRole('region', {
                name: 'Sans bloc (1)',
                ...exact,
              });
              const blockGap = await group.evaluate(
                (element) => getComputedStyle(element).rowGap,
              );
              const noBlockGap = await noBlockGroup.evaluate(
                (element) => getComputedStyle(element).rowGap,
              );
              assert.equal(blockGap, noBlockGap);
              await choose.click();
              const dialog = page.getByRole('dialog', {
                name: 'Choisir les emplacements',
              });
              await dialog.waitFor();
              assert.deepEqual(await table.boundingBox(), beforeDialog);
              assert.equal(
                await dialog
                  .getByRole('checkbox', { name: 'Armoire Scypho A' })
                  .isChecked(),
                true,
              );
              const boxes = await dialog.getByRole('checkbox').all();
              const positions = await Promise.all(
                boxes.map((box) => box.boundingBox()),
              );
              const firstLabel = await dialog
                .getByText('Armoire Scypho A', exact)
                .boundingBox();
              const search = await dialog.getByRole('searchbox').boundingBox();
              assert.equal(positions.length, 3);
              assert.ok(positions.every((box) => box.x === positions[0].x));
              assert.ok(
                positions.every(
                  (box, index) => !index || box.y > positions[index - 1].y,
                ),
              );
              assert.ok(search.y + search.height <= positions[0].y);
              assert.ok(firstLabel.x > positions[0].x + positions[0].width);
              if (evidenceDir && width === 1440) {
                await page.screenshot({
                  path: join(evidenceDir, 'location-block-membership-1440.png'),
                });
              }
              await dialog.getByRole('searchbox').fill('témoin');
              assert.equal(await dialog.getByRole('checkbox').count(), 1);
              await page.keyboard.press('Escape');
              await dialog.waitFor({ state: 'hidden' });
              assert.deepEqual(await table.boundingBox(), beforeDialog);
              assert.equal(
                await trigger.evaluate(
                  (button) => button === document.activeElement,
                ),
                true,
              );
              if (evidenceDir && width === 1440) {
                await page.screenshot({
                  path: join(evidenceDir, 'locations-1440.png'),
                  fullPage: true,
                });
              }
              await actions.click();
              const deleteMenu = page.getByRole('menu', {
                name: 'Actions ArmoireScypho',
              });
              await deleteMenu
                .getByRole('menuitem', { name: 'Supprimer' })
                .click();
              const confirmation = page.getByRole('dialog', {
                name: 'Supprimer ArmoireScypho',
              });
              await confirmation
                .getByText(
                  'Les emplacements seront conservés sans bloc.',
                  exact,
                )
                .waitFor();
              if (evidenceDir && width === 1440) {
                await page.screenshot({
                  path: join(evidenceDir, 'location-block-delete-1440.png'),
                });
              }
              await page.keyboard.press('Escape');
              await confirmation.waitFor({ state: 'hidden' });
              assert.equal(
                await actions.evaluate(
                  (button) => button === document.activeElement,
                ),
                true,
              );
            },
          );
        }
        if (section.action) {
          await sectionTest.test(
            section.actionHasIcon
              ? 'secondary action with icon'
              : 'secondary action without icon',
            () =>
              checkAction(
                panel,
                section.action,
                section.actionHasIcon,
                section.actionUsesGhost,
              ),
          );
        }
        if (section.path === 'team')
          await sectionTest.test('positive count', () =>
            checkTeamCount(panel, count),
          );
        if (section.path === 'box-inventory')
          await sectionTest.test('positive count', () =>
            checkInventoryCount(panel, count),
          );
      });
    }
    await t.test(
      'Species keeps its heading while the catalogue request is pending',
      async () => {
        const species = sections.find(({ path }) => path === 'species');
        const catalogueUrl = `${origin}/api/admin/institution-species/`;
        const { promise: held, resolve: release } = Promise.withResolvers();
        const holdCatalogue = async (route) => {
          await held;
          await route.fallback();
        };
        await page.route(catalogueUrl, holdCatalogue);
        try {
          await Promise.all([
            page.waitForRequest(catalogueUrl),
            page.goto(`${origin}${href(species)}`),
          ]);
          await page
            .locator('.admin-flow-panel .page-loader[aria-busy="true"]')
            .waitFor();
          const panel = page.locator(`#${species.id}`);
          await checkSectionHeadings(page, panel, species);
          assert.equal(await panel.locator('[aria-busy="true"]').count(), 1);
          release();
          await panel
            .getByRole('button', { name: species.action, ...exact })
            .waitFor();
          await checkSectionHeadings(page, panel, species);
        } finally {
          release();
          await page.unroute(catalogueUrl, holdCatalogue);
        }
      },
    );
    await t.test('compact threshold editor and keyboard save', async (t) => {
      await checkInstitutionSettings(await openPage(t, width, 0), width);
    });
    const emptyPage = await openPage(t, width, 0);
    for (const [section, checkCount] of [
      [sections[0], checkTeamCount],
      [sections[1], checkInventoryCount],
    ]) {
      await t.test(`${section.label} shows zero on the same line`, async () => {
        await checkCount(await readyPanel(emptyPage, section, 0), 0);
      });
    }
  });
}
