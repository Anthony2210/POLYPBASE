// From frontend/: node scripts/qa-qr-reader-timing.mjs [runs]
// Measures, in Chromium with a fake camera showing a synthetic box QR code,
// the time from pressing the scan action to the box detail request (the box
// opening). Synthetic data only; every API call is answered locally.
import { join } from 'node:path';
import { chromium } from 'playwright';
import { writeFakeQrCamera } from './fixtures/fake-qr-camera.mjs';
import {
  boxes,
  GLOBAL_ID,
  routeQrReaderApi,
  startBuiltApp,
} from './fixtures/qr-reader-app.mjs';

const RUNS = Number(process.argv[2] ?? 5);
const box = boxes[0];

async function measure(browser, origin, device) {
  const tablet = device === 'tablet';
  const context = await browser.newContext({
    viewport: tablet
      ? { width: 1024, height: 768 }
      : { width: 390, height: 844 },
    hasTouch: true,
    isMobile: !tablet,
    locale: 'fr-FR',
    serviceWorkers: 'block',
    permissions: ['camera'],
  });
  let opened = null;
  await routeQrReaderApi(context, origin, (route, pathname) => {
    if (pathname !== `/api/boxes/${box.id}/`) return undefined;
    opened ??= Date.now();
    return route.fulfill({ status: 404, json: { detail: 'synthetic' } });
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'pointer', value: 'coarse' },
      { name: 'hover', value: 'none' },
    ],
  });
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded' });
  await page.locator('h1').first().waitFor();
  const action = tablet
    ? page.locator('.tablet-qr-action')
    : page
        .locator('nav[data-navigation="phone"]')
        .getByRole('button', { name: 'Recherche ou scan' });
  await action.waitFor();
  const start = Date.now();
  await action.click();
  const deadline = start + 15_000;
  while (opened == null && Date.now() < deadline) await page.waitForTimeout(10);
  await context.close();
  return opened == null ? null : opened - start;
}

const app = await startBuiltApp();
const cameraFile = join(app.directory, 'camera.y4m');
await writeFakeQrCamera(cameraFile, [
  { value: `${app.origin}/bac/${GLOBAL_ID}/`, frames: 10 },
]);
const browser = await chromium.launch({
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-video-capture=${cameraFile}`,
  ],
});
try {
  for (const device of ['tablet', 'phone']) {
    await measure(browser, app.origin, device); // warm-up, not counted
    const times = [];
    for (let run = 0; run < RUNS; run += 1)
      times.push(await measure(browser, app.origin, device));
    const valid = times.filter((value) => value != null).sort((a, b) => a - b);
    const median = valid.length ? valid[Math.floor(valid.length / 2)] : null;
    console.log(
      `${device}: runs=${JSON.stringify(times)} median=${median} ms (${valid.length}/${RUNS} opened)`,
    );
  }
} finally {
  await browser.close();
  await app.close();
}
