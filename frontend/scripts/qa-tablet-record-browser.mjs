// From frontend/: node --test scripts/qa-tablet-record-browser.mjs
//
// Real-API browser checks for the weekly record on tablet and phone, with
// real touch input (Chromium DevTools touch events), and for mouse and
// keyboard on desktop. The build and a fresh in-memory SQLite database
// (seed_demo_data) run on a loopback port through visual-baseline-server.py;
// nothing else is touched. qa-tablet-record-fixture.py gives the synthetic
// volume box a long last comment; at the fixed instant of 6 Jan. 2027 the box
// has no record for the week, so its page offers the new record form.
// Set TABLET_RECORD_QA_CAPTURES to a directory outside the repository to save
// the captures for the pull request; never commit them.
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
const port = '18178';
const base = new URL(`http://127.0.0.1:${port}`);
const instant = '2027-01-06T12:00:00.000Z';
const password = 'polypbase-demo';
const users = {
  admin: 'demo_admin@example.test',
  lab: 'demo_lab@example.test',
};
const captures = process.env.TABLET_RECORD_QA_CAPTURES;
const boxCode = 'DEMO-VOL-0002';
const touch = { hasTouch: true, isMobile: true };
const touchDevices = {
  'tablet 1024x768': { viewport: { width: 1024, height: 768 }, ...touch },
  'tablet 768x600': { viewport: { width: 768, height: 600 }, ...touch },
  'tablet 768x1024': { viewport: { width: 768, height: 1024 }, ...touch },
  'phone 390x844': { viewport: { width: 390, height: 844 }, ...touch },
};
const desktop = { viewport: { width: 1440, height: 1000 } };
const TARGET = 44;

let workspace;
let server;
let browser;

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
      join(frontend, 'scripts', 'qa-tablet-record-fixture.py'),
    ],
    { cwd: repo, env, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited = new Promise((resolve) => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Tablet record QA backend startup timed out')),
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
      reject(new Error(`Tablet record QA backend exited: ${code}`)),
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
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.clock.setFixedTime(new Date(instant));
  await page.goto(new URL('/login?next=%2F', base).href);
  const login = page.locator('.login-screen');
  await login.locator('input[type=email]').fill(email);
  await login.locator('input[type=password]').fill(password);
  await login.locator('button[type=submit]').click();
  await page
    .locator('.pilotage-flow, .organization-choice-page')
    .first()
    .waitFor();
  const profile = await page.evaluate(async () =>
    (await fetch('/api/profile/')).json(),
  );
  const paris = profile.memberships.find((membership) =>
    /Paris/.test(membership.organization.name),
  ).organization;
  if (await page.locator('.organization-choice-page').count()) {
    await page.getByRole('button', { name: paris.name }).first().click();
    await page.locator('.pilotage-flow').waitFor();
  }
  return page;
}

/** Real touch input: Chromium turns it into touch and pointer events. */
async function touchScreen(page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, points) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: points.map(([x, y]) => ({ x, y })),
    });
  return {
    start: (x, y) => send('touchStart', [[x, y]]),
    move: (x, y) => send('touchMove', [[x, y]]),
    end: () => send('touchEnd', []),
    /** Drags from (x, y) by (dx, dy) in small steps, like a finger. */
    async drag(x, y, dx, dy, steps = 10) {
      await send('touchStart', [[x, y]]);
      for (let step = 1; step <= steps; step += 1) {
        await send('touchMove', [
          [x + (dx * step) / steps, y + (dy * step) / steps],
        ]);
        await page.waitForTimeout(16);
      }
      await send('touchEnd', []);
    },
  };
}

async function center(locator) {
  const box = await locator.boundingBox();
  assert.ok(box, 'element on screen');
  return { x: box.x + box.width / 2, y: box.y + box.height / 2, box };
}

const isRecordPost = (request) =>
  request.method() === 'POST' &&
  /\/api\/boxes\/\d+\/measurements\/$/.test(new URL(request.url()).pathname);

/**
 * Counts the record saves the page sends. With `commit: false` a save never
 * reaches Django, so a failing check cannot record the week for the next one.
 */
async function recordPosts(page, { commit = true } = {}) {
  const posts = [];
  page.on('request', (request) => {
    if (isRecordPost(request)) posts.push(request);
  });
  if (!commit)
    await page.route('**/api/boxes/*/measurements/', (route) =>
      isRecordPost(route.request())
        ? route.fulfill({ status: 503, json: { detail: 'QA stub' } })
        : route.fallback(),
    );
  return posts;
}

async function openBox(page) {
  await page.goto(new URL(`/boxes/${encodeURIComponent(boxCode)}`, base).href);
  await page.locator('.measurement-form-section').waitFor();
}

/**
 * Ends the session on the server, outside the application, as an expiry
 * would: the page still believes it is signed in.
 */
async function endSession(page) {
  const context = page.context();
  const csrf = (await context.cookies()).find(
    (cookie) => cookie.name === 'csrftoken',
  )?.value;
  const response = await context.request.post(
    new URL('/api/auth/logout/', base).href,
    { headers: { 'X-CSRFToken': csrf ?? '', Referer: base.href } },
  );
  assert.ok(response.ok(), `logout ${response.status()}`);
  const profile = await context.request.get(
    new URL('/api/profile/', base).href,
  );
  assert.ok([401, 403].includes(profile.status()), 'session ended');
}

async function expectPosts(posts, count) {
  for (let wait = 0; wait < 40 && posts.length < count; wait += 1)
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(posts.length, count, 'record saves sent');
}

const saveButton = (page) => page.locator('.measurement-save-button');
const polyps = (page) => page.locator('#measurement-polyps');
const ephyrae = (page) => page.locator('#measurement-ephyrae');
const polypPlus = (page) =>
  page.getByRole('button', { name: 'Polypes +1', exact: true });

async function scrollToCenter(locator) {
  await locator.evaluate((node) =>
    node.scrollIntoView({ block: 'center', inline: 'nearest' }),
  );
  await locator.page().waitForTimeout(50);
}

/**
 * The touch area of an element: how far, through its centre, a touch still
 * reaches it, across and down. `misses` names an axis under 44 px.
 */
async function hitTargets(locator) {
  await scrollToCenter(locator);
  return locator.evaluate((node, size) => {
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const reaches = (px, py) => {
      const hit = document.elementFromPoint(px, py);
      return Boolean(hit && (hit === node || node.contains(hit)));
    };
    const extent = (step) => {
      let before = 0;
      while (before < 60 && step(-(before + 1))) before += 1;
      let after = 0;
      while (after < 60 && step(after + 1)) after += 1;
      return before + after + 1;
    };
    const hitWidth = extent((offset) => reaches(x + offset, y));
    const hitHeight = extent((offset) => reaches(x, y + offset));
    return {
      misses: [
        ...(hitWidth < size ? ['width'] : []),
        ...(hitHeight < size ? ['height'] : []),
      ],
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      hitWidth,
      hitHeight,
    };
  }, TARGET);
}

/**
 * The area of the Overview card where a touch reaches the box code, against
 * the code, its card and the card's 4 px identity gap.
 */
async function overviewBoxZone(card, boxLink) {
  await scrollToCenter(boxLink);
  return boxLink.evaluate((node) => {
    const link = node.getBoundingClientRect();
    const card = node.closest('.overview-box-summary').getBoundingClientRect();
    const identity = node.closest('.overview-box-identity');
    const species = identity
      .querySelector('.box-species-name')
      .getBoundingClientRect();
    let top = Infinity;
    let bottom = -Infinity;
    let left = Infinity;
    let right = -Infinity;
    for (let y = Math.floor(link.top) - 30; y <= link.bottom + 30; y += 1)
      for (let x = Math.floor(link.left) - 30; x <= link.right + 30; x += 1) {
        const hit = document.elementFromPoint(x, y);
        if (!(hit && (hit === node || node.contains(hit)))) continue;
        top = Math.min(top, y);
        bottom = Math.max(bottom, y + 1);
        left = Math.min(left, x);
        right = Math.max(right, x + 1);
      }
    const misses = [];
    if (getComputedStyle(identity).rowGap !== '4px') misses.push('gap');
    if (!(top < link.top - 4)) misses.push('not above');
    if (!(left < link.left - 4)) misses.push('not left');
    if (!(right > link.right + 4)) misses.push('not right');
    if (bottom > Math.ceil(species.top)) misses.push('reaches the species');
    if (top < card.top || left < card.left || right > card.right)
      misses.push('outside its card');
    return {
      misses,
      link: [link.left, link.top, link.right, link.bottom].map(Math.round),
      zone: [left, top, right, bottom],
      hitHeight: bottom - top,
    };
  });
}

before(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'polypbase-tablet-record-qa-'));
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
});

after(async () => {
  await browser?.close();
  await server?.stop();
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

for (const [name, device] of Object.entries(touchDevices)) {
  test(`${name}: a short tap explains the hold and saves nothing`, async () => {
    const page = await signIn(users.lab, device);
    const posts = await recordPosts(page, { commit: false });
    await openBox(page);
    await polyps(page).fill('12');
    await ephyrae(page).fill('0');
    const button = saveButton(page);
    await scrollToCenter(button);
    const label = await button.textContent();
    const { x, y } = await center(button);
    const finger = await touchScreen(page);
    await finger.start(x, y);
    await page.waitForTimeout(80);
    await finger.end();
    const hint = page.getByText('Maintenir pour enregistrer', { exact: true });
    await hint.waitFor({ state: 'visible', timeout: 1_000 });
    if (captures && name === 'tablet 1024x768') {
      const around = await button.boundingBox();
      await page.screenshot({
        path: join(captures, 'tablet-hold-hint.png'),
        clip: {
          x: Math.max(0, around.x - 16),
          y: Math.max(0, around.y - 72),
          width: around.width + 32,
          height: around.height + 88,
        },
      });
    }
    // The button keeps its visible text.
    assert.equal(await button.textContent(), label);
    await hint.waitFor({ state: 'hidden', timeout: 4_000 });
    assert.equal(posts.length, 0, 'a tap saves nothing');
    await page.context().close();
  });

  test(`${name}: sliding off the save button cancels the save`, async () => {
    const page = await signIn(users.lab, device);
    const posts = await recordPosts(page, { commit: false });
    await openBox(page);
    await polyps(page).fill('12');
    await ephyrae(page).fill('0');
    const button = saveButton(page);
    await scrollToCenter(button);
    const { x, y, box } = await center(button);
    const finger = await touchScreen(page);
    await finger.start(x, y);
    await page.waitForTimeout(100);
    for (let step = 1; step <= 6; step += 1) {
      await finger.move(x, y - (box.height / 2 + 30) * (step / 6));
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(1_000);
    await finger.end();
    await page.waitForTimeout(300);
    assert.equal(posts.length, 0, 'the save after sliding off');
    assert.equal(await polyps(page).inputValue(), '12');
    await page.context().close();
  });

  test(`${name}: a scroll started on a stepper changes nothing`, async () => {
    const page = await signIn(users.lab, device);
    await openBox(page);
    const plus = polypPlus(page);
    await scrollToCenter(plus);
    const finger = await touchScreen(page);

    // Vertical scroll from "+": the page moves, the value does not.
    const before = await center(plus);
    await finger.drag(before.x, before.y, 0, -120);
    await page.waitForTimeout(300);
    const moved = await center(plus);
    assert.ok(
      Math.abs(moved.y - before.y) > 20,
      `the page scrolls (${before.y} -> ${moved.y})`,
    );
    assert.equal(await polyps(page).inputValue(), '', 'value after scroll');

    // A tap applies a single step on release.
    await scrollToCenter(plus);
    const tap = await center(plus);
    await finger.start(tap.x, tap.y);
    await page.waitForTimeout(60);
    assert.equal(await polyps(page).inputValue(), '', 'no step before release');
    await finger.end();
    await page.waitForTimeout(50);
    assert.equal(await polyps(page).inputValue(), '1');

    // A long press still repeats.
    await finger.start(tap.x, tap.y);
    await page.waitForTimeout(900);
    await finger.end();
    const repeated = Number(await polyps(page).inputValue());
    assert.ok(repeated >= 4, `long press repeats (${repeated})`);
    await page.context().close();
  });

  test(`${name}: the record block names the box`, async () => {
    const page = await signIn(users.lab, device);
    await openBox(page);
    const title = page.locator('.measurement-form-section .section-title');
    const code = title.getByText(boxCode, { exact: true });
    await code.waitFor({ state: 'visible', timeout: 2_000 });
    const [codeBox, titleBox] = await Promise.all([
      code.boundingBox(),
      title.locator('h2').boundingBox(),
    ]);
    // On the title row, smaller than the title.
    assert.ok(
      codeBox.y < titleBox.y + titleBox.height &&
        codeBox.y + codeBox.height > titleBox.y,
      'code on the title row',
    );
    const [codeSize, titleSize] = await Promise.all([
      code.evaluate((node) => parseFloat(getComputedStyle(node).fontSize)),
      title
        .locator('h2')
        .evaluate((node) => parseFloat(getComputedStyle(node).fontSize)),
    ]);
    assert.ok(
      codeSize < titleSize,
      `code ${codeSize} px, title ${titleSize} px`,
    );
    if (captures && name === 'tablet 1024x768') {
      await scrollToCenter(title);
      await page.screenshot({
        path: join(captures, 'tablet-record-block.png'),
        clip: await page
          .locator('.measurement-form-section')
          .boundingBox()
          .then((box) => ({
            x: Math.max(0, box.x - 16),
            y: Math.max(0, box.y - 16),
            width: Math.min(device.viewport.width, box.width + 32),
            height: Math.min(
              device.viewport.height - Math.max(0, box.y - 16),
              box.height + 32,
            ),
          })),
      });
    }
    await page.context().close();
  });

  test(`${name}: touch targets reach 44 px`, async () => {
    const page = await signIn(users.lab, device);
    await openBox(page);
    const report = {};
    for (const value of [50, 100]) {
      report[`+${value}`] = await hitTargets(
        page.locator('.measurement-polyp-field .quick-counts button', {
          hasText: `+${value}`,
        }),
      );
    }
    for (const value of [10, 25]) {
      report[`+${value}`] = await hitTargets(
        page.locator('.measurement-ephyrae-field .quick-counts button', {
          hasText: `+${value}`,
        }),
      );
    }
    for (const value of [20, 33]) {
      report[`+${value} PSU`] = await hitTargets(
        page.getByRole('button', {
          name: new RegExp(`^Salinité.* \\+${value} PSU$`),
        }),
      );
    }
    const more = page.getByRole('button', { name: /Voir plus/ });
    report['Voir plus'] = await hitTargets(more);
    await more.click();
    report.close = await hitTargets(
      page
        .getByRole('dialog', { name: 'Dernière observation' })
        .getByRole('button', { name: 'Fermer' }),
    );
    await page.keyboard.press('Escape');
    for (const tab of await page.getByRole('tab').all())
      report[`tab ${await tab.textContent()}`] = await hitTargets(tab);

    await page.goto(new URL('/overview', base).href);
    const card = page.locator('.overview-box-summary').first();
    await card.waitFor();
    const boxLink = card.locator('.overview-box-identity > a').first();
    const speciesLink = card.locator('.box-species-name').first();
    // The box code keeps main's 4 px gap; its touch area grows only into
    // the card's free space, never down to the species link.
    report['Overview box'] = await overviewBoxZone(card, boxLink);
    // Below desktop width a mouse gets the same layout, so the touch card
    // must keep its height. At 1024 px a mouse gets the desktop layout
    // instead, and the 4 px gap check above covers the card.
    if (device.viewport.width < 1024) {
      const mouse = await signIn(users.lab, { viewport: device.viewport });
      await mouse.goto(new URL('/overview', base).href);
      const mouseCard = mouse.locator('.overview-box-summary').first();
      await mouseCard.waitFor();
      const [touchHeight, mouseHeight] = await Promise.all([
        card.evaluate((node) => node.getBoundingClientRect().height),
        mouseCard.evaluate((node) => node.getBoundingClientRect().height),
      ]);
      report['Overview card height'] = {
        misses: Math.abs(touchHeight - mouseHeight) < 0.5 ? [] : ['height'],
        touchHeight,
        mouseHeight,
      };
      await mouse.context().close();
    }
    // The box link's target never covers the species link.
    report['Overview species'] = await speciesLink.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      const boxLink = node
        .closest('.overview-box-identity')
        .querySelector('.inventory-box-link');
      const misses = [];
      for (let y = Math.ceil(rect.top); y < rect.bottom; y += 1)
        for (let x = Math.ceil(rect.left); x < rect.right; x += 2) {
          const hit = document.elementFromPoint(x, y);
          if (hit && (hit === boxLink || boxLink.contains(hit)))
            misses.push(`${x},${y}`);
        }
      return {
        misses: misses.slice(0, 5),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
    });
    const failing = Object.fromEntries(
      Object.entries(report).filter(([, result]) => result.misses.length),
    );
    assert.deepEqual(failing, {}, JSON.stringify(report));
    await page.context().close();
  });
}

for (const [name, device] of [
  ['tablet 1024x768', touchDevices['tablet 1024x768']],
  ['phone 390x844', touchDevices['phone 390x844']],
]) {
  test(`${name}: an expired session on save keeps the entry`, async () => {
    const page = await signIn(users.lab, device);
    await openBox(page);
    await polyps(page).fill('12');
    await ephyrae(page).fill('0');
    await page.locator('.notes-field textarea').fill('Note synthétique');
    await endSession(page);
    const button = saveButton(page);
    await scrollToCenter(button);
    const { x, y } = await center(button);
    const finger = await touchScreen(page);
    await finger.start(x, y);
    await page.waitForTimeout(1_000);
    await finger.end();
    const section = page.locator('.measurement-form-section');
    const alert = section.locator('.form-feedback');
    await alert.waitFor();
    const text = await alert.textContent();
    assert.doesNotMatch(text, /ne peut pas créer/);
    assert.match(text, /Votre session a expiré/);
    // The notice's text and button stack without a blank gap between them.
    const gap = await alert.evaluate((node) => {
      const copy = node.querySelector('h3').parentElement;
      const action = node.querySelector('button');
      return (
        action.getBoundingClientRect().top - copy.getBoundingClientRect().bottom
      );
    });
    assert.ok(gap < 24, `notice gap ${gap}`);
    const reconnect = alert.getByRole('button', { name: 'Se reconnecter' });
    await reconnect.waitFor();
    assert.equal(await polyps(page).inputValue(), '12');
    assert.equal(await ephyrae(page).inputValue(), '0');
    assert.equal(
      await page.locator('.notes-field textarea').inputValue(),
      'Note synthétique',
    );
    if (captures && name === 'tablet 1024x768') {
      await scrollToCenter(alert);
      await page.screenshot({
        path: join(captures, 'tablet-session-expired.png'),
      });
    }
    await reconnect.click();
    await page.waitForURL(/\/login\?next=/);
    assert.match(
      decodeURIComponent(new URL(page.url()).search),
      new RegExp(`/boxes/${boxCode}`),
    );
    await page.context().close();
  });
}

test('tablet 1024x768: an expired session on move keeps the dialog', async () => {
  const page = await signIn(users.lab, touchDevices['tablet 1024x768']);
  await openBox(page);
  await page.getByRole('button', { name: 'Déplacer', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Déplacer la boîte' });
  await dialog.waitFor();
  await dialog.locator('textarea').fill('Note de déplacement');
  await endSession(page);
  await dialog.getByRole('button', { name: 'Déplacer', exact: true }).click();
  await page
    .getByRole('dialog')
    .filter({ hasNot: page.locator('.move-form') })
    .getByRole('button', { name: 'Déplacer', exact: true })
    .click();
  const alert = dialog.getByRole('alert');
  await alert.waitFor();
  const text = await alert.textContent();
  assert.doesNotMatch(text, /Ce compte ne peut pas/);
  assert.match(text, /Votre session a expiré/);
  await alert.getByRole('button', { name: 'Se reconnecter' }).waitFor();
  assert.equal(
    await dialog.locator('textarea').inputValue(),
    'Note de déplacement',
  );
  await page.context().close();
});

test('mouse and keyboard on the steppers behave as before', async () => {
  // Under the desktop width, a mouse gets the tablet form with steppers.
  const page = await signIn(users.lab, {
    viewport: { width: 900, height: 900 },
  });
  const posts = await recordPosts(page, { commit: false });
  await openBox(page);
  const plus = polypPlus(page);
  await scrollToCenter(plus);
  // A mouse press steps at once, before release.
  const { x, y } = await center(plus);
  await page.mouse.move(x, y);
  await page.mouse.down();
  assert.equal(await polyps(page).inputValue(), '1');
  await page.mouse.up();
  assert.equal(await polyps(page).inputValue(), '1');
  // Holding the mouse repeats.
  await page.mouse.down();
  await page.waitForTimeout(900);
  await page.mouse.up();
  const held = Number(await polyps(page).inputValue());
  assert.ok(held >= 5, `mouse hold repeats (${held})`);
  // The keyboard steps once per press.
  await plus.focus();
  await page.keyboard.press('Enter');
  assert.equal(Number(await polyps(page).inputValue()), held + 1);
  await page.keyboard.press('Space');
  assert.equal(Number(await polyps(page).inputValue()), held + 2);
  // The keyboard saves the record at once, as before.
  await ephyrae(page).fill('0');
  await saveButton(page).focus();
  await page.keyboard.press('Enter');
  await expectPosts(posts, 1);
  await page.context().close();
});

test('desktop: the record form and targets look as before', async () => {
  const page = await signIn(users.lab, desktop);
  const posts = await recordPosts(page, { commit: false });
  await openBox(page);
  const button = saveButton(page);
  assert.equal(await button.getAttribute('type'), 'submit');
  assert.equal(await page.getByText('Maintenir pour enregistrer').count(), 0);
  // The header is in view on desktop: the title row stays as it was.
  assert.equal(
    await page
      .locator('.measurement-form-section .section-title')
      .getByText(boxCode, { exact: true })
      .count(),
    0,
  );
  const size = async (locator) => {
    const box = await locator.boundingBox();
    return [Math.round(box.width), Math.round(box.height)];
  };
  await page.getByRole('tab').first().waitFor();
  const sizes = {
    more: await size(page.getByRole('button', { name: /Voir plus/ })),
    tabs: await Promise.all(
      (await page.getByRole('tab').all()).map((tab) => size(tab)),
    ),
  };
  await page.getByRole('button', { name: /Voir plus/ }).click();
  sizes.close = await size(
    page
      .getByRole('dialog', { name: 'Dernière observation' })
      .getByRole('button', { name: 'Fermer' }),
  );
  await page.keyboard.press('Escape');
  const tab = await hitTargets(page.getByRole('tab').first());
  // Desktop keeps the pointer's own size: no 44 px touch area.
  assert.ok(tab.hitHeight < TARGET, JSON.stringify(tab));
  await page.goto(new URL('/overview', base).href);
  const card = page.locator('.overview-box-summary').first();
  await card.waitFor();
  sizes.overview = await size(
    card.locator('.overview-box-identity > a').first(),
  );
  const overviewHit = await hitTargets(
    card.locator('.overview-box-identity > a').first(),
  );
  assert.ok(overviewHit.hitHeight < TARGET, JSON.stringify(overviewHit));
  // Measured on main before this change.
  assert.deepEqual(sizes, {
    more: [75, 21],
    tabs: [
      [93, 28],
      [69, 28],
      [74, 28],
    ],
    close: [32, 32],
    overview: [97, 14],
  });
  await openBox(page);
  await ephyrae(page).fill('0');
  await polyps(page).fill('3');
  await button.click();
  await expectPosts(posts, 1);
  await page.context().close();
});
