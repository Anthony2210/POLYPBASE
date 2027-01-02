// From frontend/: node --test scripts/qa-qr-reader-browser.mjs
// Set QR_READER_SHOTS=<directory> to also write screenshots there.
// Chromium plays a synthetic QR clip as the camera (no real device, no real
// data); the production build runs with every API call answered locally.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { writeFakeQrCamera } from './fixtures/fake-qr-camera.mjs';
import {
  boxes,
  GLOBAL_ID,
  routeQrReaderApi,
  startBuiltApp,
  UNKNOWN_GLOBAL_ID,
} from './fixtures/qr-reader-app.mjs';

const shots = process.env.QR_READER_SHOTS;
const devices = {
  tablet: { viewport: { width: 1180, height: 820 }, isMobile: false },
  phone: { viewport: { width: 390, height: 844 }, isMobile: true },
};
let app;
const browsers = new Map();

before(async () => {
  app = await startBuiltApp();
  if (shots) await mkdir(shots, { recursive: true });
  const clips = {
    empty: [{ value: null, frames: 4 }],
    valid: [{ value: `${app.origin}/bac/${GLOBAL_ID}/`, frames: 4 }],
    unknown: [{ value: `${app.origin}/bac/${UNKNOWN_GLOBAL_ID}/`, frames: 4 }],
    // A code slightly outside the aiming frame still reads.
    offset: [
      {
        value: `${app.origin}/bac/${GLOBAL_ID}/`,
        frames: 4,
        size: 200,
        offsetX: 200,
        offsetY: 110,
      },
    ],
    unknownThenValid: [
      { value: `${app.origin}/bac/${UNKNOWN_GLOBAL_ID}/`, frames: 30 },
      { value: `${app.origin}/bac/${GLOBAL_ID}/`, frames: 30 },
    ],
  };
  for (const [name, segments] of Object.entries(clips)) {
    const file = join(app.directory, `${name}.y4m`);
    await writeFakeQrCamera(file, segments);
    clips[name] = file;
  }
  app.clips = clips;
});

after(async () => {
  for (const browser of browsers.values()) await browser.close();
  await app?.close();
});

async function browserFor(clip, { allow = true } = {}) {
  const key = `${clip}:${allow}`;
  if (!browsers.has(key)) {
    browsers.set(
      key,
      await chromium.launch({
        args: [
          // Answer the camera prompt: allow, or deny like a refusing user.
          allow
            ? '--use-fake-ui-for-media-stream'
            : '--use-fake-ui-for-media-stream=deny',
          '--use-fake-device-for-media-stream',
          `--use-file-for-fake-video-capture=${app.clips[clip]}`,
        ],
      }),
    );
  }
  return browsers.get(key);
}

async function openApp(
  t,
  { clip = 'empty', device = 'tablet', camera = true, onRequest } = {},
) {
  const browser = await browserFor(clip, { allow: camera });
  const context = await browser.newContext({
    ...devices[device],
    hasTouch: true,
    locale: 'fr-FR',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
    permissions: camera ? ['camera'] : [],
  });
  const errors = [];
  const held = [];
  t.after(async () => {
    for (const release of held) await release();
    await context.close();
    assert.deepEqual(errors, [], 'Uncaught browser errors');
  });
  // A held answer keeps the box loading until the test ends.
  const hold = (route) =>
    new Promise((resolve) => {
      held.push(async () => {
        await route.abort().catch(() => null);
        resolve(true);
      });
    });
  await routeQrReaderApi(context, app.origin, (route, pathname) =>
    onRequest?.(route, pathname, hold),
  );
  // Record every camera stream so a test can check its tracks really stop.
  await context.addInitScript(() => {
    window.__qrStreams = [];
    window.__qrRequests = 0;
    const media = navigator.mediaDevices;
    const original = media?.getUserMedia?.bind(media);
    if (!original) return;
    media.getUserMedia = async (constraints) => {
      window.__qrRequests += 1;
      const stream = await original(constraints);
      window.__qrStreams.push(stream);
      return stream;
    };
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(10_000);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'pointer', value: 'coarse' },
      { name: 'hover', value: 'none' },
    ],
  });
  await page.goto(`${app.origin}/`, { waitUntil: 'domcontentloaded' });
  await page.locator('h1').first().waitFor();
  const opener =
    device === 'tablet'
      ? page.locator('.tablet-qr-action')
      : page
          .locator('nav[data-navigation="phone"]')
          .getByRole('button', { name: 'Recherche ou scan' });
  return { page, context, opener };
}

const liveTracks = (page) =>
  page.evaluate(
    () =>
      window.__qrStreams
        .flatMap((stream) => stream.getTracks())
        .filter((track) => track.readyState === 'live').length,
  );

async function waitForTracks(page, count) {
  await page.waitForFunction(
    (expected) =>
      window.__qrStreams
        .flatMap((stream) => stream.getTracks())
        .filter((track) => track.readyState === 'live').length === expected,
    count,
  );
}

async function shot(page, name) {
  if (!shots) return;
  await page.waitForTimeout(150);
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

for (const device of ['tablet', 'phone']) {
  test(`${device}: aiming, no lamp, close stops the camera and returns focus`, async (t) => {
    const { page, opener } = await openApp(t, { device });
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Scanner une boîte' });
    await dialog.waitFor();
    await page.getByText('Placez le QR code dans le cadre').waitFor();
    await waitForTracks(page, 1);
    assert.equal(await page.getByRole('button', { name: 'Lampe' }).count(), 0);
    const manual = page.getByRole('button', {
      name:
        device === 'phone'
          ? 'Chercher à la main'
          : 'Chercher une boîte à la main',
    });
    const box = await manual.boundingBox();
    assert.ok(box.height >= 44, 'manual search is a touch target');
    // Touching the picture does nothing.
    await page.mouse.click(devices[device].viewport.width / 2, 200);
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await liveTracks(page), 1);
    await shot(page, `${device}-aim`);
    await page.getByRole('button', { name: 'Fermer' }).click();
    await dialog.waitFor({ state: 'detached' });
    await waitForTracks(page, 0);
    assert.equal(
      await opener.evaluate((node) => node === document.activeElement),
      true,
    );
  });

  test(`${device}: a found box opens at once and the camera stops`, async (t) => {
    const detailRequests = [];
    const { page, opener } = await openApp(t, {
      device,
      clip: 'valid',
      onRequest(route, pathname, hold) {
        if (pathname !== `/api/boxes/${boxes[0].id}/`) return undefined;
        detailRequests.push(Date.now());
        // Keep the box loading so the result stays on screen.
        return hold(route);
      },
    });
    await opener.click();
    await page.getByText('Boîte trouvée').waitFor();
    await page.getByText('SYN-AAU-1.001').first().waitFor();
    assert.equal(detailRequests.length, 1, 'the box opens with the result');
    await shot(page, `${device}-found`);
    await waitForTracks(page, 0);
    await page.waitForTimeout(1000);
    assert.equal(detailRequests.length, 1, 'no second opening');
    assert.equal(
      await page.getByRole('dialog', { name: 'Scanner une boîte' }).count(),
      0,
    );
  });

  test(`${device}: an unknown code is announced, then a valid one opens`, async (t) => {
    const lookups = [];
    let opened = 0;
    const { page, opener } = await openApp(t, {
      device,
      clip: 'unknownThenValid',
      onRequest(route, pathname, hold) {
        if (pathname.startsWith('/api/boxes/global/')) lookups.push(pathname);
        if (pathname === `/api/boxes/${boxes[0].id}/`) {
          opened += 1;
          return hold(route);
        }
        return undefined;
      },
    });
    await opener.click();
    await page.getByText('Aucune boîte trouvée').waitFor();
    await page
      .getByText('Boîte trouvée', { exact: true })
      .waitFor({ timeout: 15_000 });
    assert.equal(opened, 1);
    const unknown = lookups.filter((path) => path.includes(UNKNOWN_GLOBAL_ID));
    assert.ok(
      unknown.length <= 2,
      `unknown code looked up ${unknown.length} times`,
    );
  });
}

test('unknown code screenshots and the reader keeps reading', async (t) => {
  for (const device of ['tablet', 'phone']) {
    const { page, opener } = await openApp(t, { device, clip: 'unknown' });
    await opener.click();
    await page.getByText('Aucune boîte trouvée').waitFor();
    await page.getByRole('button', { name: 'Chercher à la main' }).waitFor();
    assert.equal(await liveTracks(page), 1);
    await shot(page, `${device}-unknown`);
  }
});

test('a code outside the frame is still read', async (t) => {
  const { page, opener } = await openApp(t, {
    clip: 'offset',
    onRequest: (route, pathname, hold) =>
      pathname === `/api/boxes/${boxes[0].id}/` ? hold(route) : undefined,
  });
  await opener.click();
  await page.getByText('Boîte trouvée').waitFor();
});

test('a network failure has its own message', async (t) => {
  const { page, opener } = await openApp(t, {
    clip: 'valid',
    onRequest: (route, pathname) =>
      pathname.startsWith('/api/boxes/global/')
        ? route.abort('failed')
        : undefined,
  });
  await opener.click();
  await page.getByText('Connexion impossible').waitFor();
  assert.equal(await liveTracks(page), 1);
});

test('a refused camera explains itself and retries on request', async (t) => {
  // Granting the camera afterwards is covered by the component test: this
  // Chromium flag denies every prompt for the whole browser.
  for (const device of ['tablet', 'phone']) {
    const { page, opener } = await openApp(t, { device, camera: false });
    await opener.click();
    const dialog = page.getByRole('dialog', { name: 'Scanner une boîte' });
    await dialog.getByText('La caméra est bloquée').waitFor();
    await dialog.getByRole('button', { name: 'Chercher à la main' }).waitFor();
    await shot(page, `${device}-refused`);
    const requests = await page.evaluate(() => window.__qrRequests);
    await dialog.getByRole('button', { name: 'Réessayer' }).click();
    await page.waitForFunction(
      (count) => window.__qrRequests > count,
      requests,
    );
    await dialog.getByText('La caméra est bloquée').waitFor();
    assert.equal(await liveTracks(page), 0);
  }
});

for (const device of ['tablet', 'phone']) {
  test(`${device}: manual search stops the camera, searches, then scans again`, async (t) => {
    const { page, opener } = await openApp(t, { device });
    await opener.click();
    await waitForTracks(page, 1);
    await page
      .getByRole('button', {
        name:
          device === 'phone'
            ? 'Chercher à la main'
            : 'Chercher une boîte à la main',
      })
      .click();
    const panel = page.getByRole('dialog', { name: 'Chercher une boîte' });
    await panel.waitFor();
    await waitForTracks(page, 0);
    const field = panel.getByRole('searchbox');
    assert.equal(
      await field.evaluate((node) => node === document.activeElement),
      true,
    );
    await panel.getByText('Dernières boîtes ouvertes').waitFor();
    await shot(page, `${device}-search-empty`);
    await field.fill('SYN-AAU');
    await panel.getByRole('option', { name: /SYN-AAU-1\.001/ }).waitFor();
    assert.equal(
      await panel
        .getByRole('button', { name: 'Actives', exact: true })
        .getAttribute('aria-pressed'),
      'true',
    );
    await shot(page, `${device}-typing`);
    await field.fill('SYN-AAU-0.9');
    await panel.getByText('Aucune boîte active trouvée').waitFor();
    await shot(page, `${device}-no-result`);
    await panel
      .getByRole('button', { name: 'Chercher dans toutes les boîtes' })
      .click();
    await panel.getByRole('option', { name: /SYN-AAU-0\.900/ }).waitFor();
    await panel.getByRole('button', { name: 'Scanner', exact: true }).click();
    await page.getByText('Placez le QR code dans le cadre').waitFor();
    await waitForTracks(page, 1);
  });
}

test('the camera stops while the page is hidden and restarts when visible', async (t) => {
  const { page, context, opener } = await openApp(t);
  await opener.click();
  await waitForTracks(page, 1);
  const other = await context.newPage();
  await other.bringToFront();
  const hidden = await page.evaluate(() => document.visibilityState);
  if (hidden !== 'hidden') {
    t.skip('headless Chromium does not hide a background page');
    return;
  }
  await waitForTracks(page, 0);
  await page.bringToFront();
  await waitForTracks(page, 1);
});

test('phone home: the QR code tab opens the same reader', async (t) => {
  const { page } = await openApp(t, { device: 'phone' });
  const scan = page.getByRole('button', { name: 'Scanner une boîte' });
  await scan.waitFor();
  assert.ok((await scan.boundingBox()).height >= 44);
  await shot(page, 'phone-home');
  await scan.click();
  await page.getByRole('dialog', { name: 'Scanner une boîte' }).waitFor();
  await waitForTracks(page, 1);
});
