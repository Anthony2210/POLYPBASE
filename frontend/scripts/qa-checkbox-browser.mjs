// From frontend/: node --test scripts/qa-checkbox-browser.mjs
// Renders a synthetic specimen with the shared Checkbox and a bare native
// checkbox, then asserts the base rule in styles/components/forms.css sizes
// every checkbox as a small mark and gives the label a 44 px hit area on
// coarse pointers.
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

const specimenPath = '/scripts/fixtures/checkbox-specimen.html';
let vite, server, cacheDir, browser, origin;

before(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), 'polypbase-checkbox-qa-'));
  server = createHttpServer();
  // Use the real app styles without reading env files or enabling the API proxy.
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

async function openSpecimen(t, { hasTouch }) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    hasTouch,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const errors = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, [], 'Uncaught browser errors');
  });
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(10_000);
  await page.goto(`${origin}${specimenPath}`);
  await page.getByRole('heading', { name: 'Checkbox base specimen' }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  return page;
}

function boxMetrics(locator) {
  return locator.evaluate((input) => {
    const style = getComputedStyle(input);
    const rect = input.getBoundingClientRect();
    return {
      width: style.width,
      height: style.height,
      rectWidth: rect.width,
      rectHeight: rect.height,
      accentColor: style.accentColor,
    };
  });
}

function primaryColor(page) {
  return page.evaluate(() => {
    const marker = document.createElement('span');
    marker.style.color = 'var(--color-primary)';
    document.body.append(marker);
    const color = getComputedStyle(marker).color;
    marker.remove();
    return color;
  });
}

test('a checkbox is a small mark, not a full-width 44 px field, on desktop', async (t) => {
  const page = await openSpecimen(t, { hasTouch: false });
  const primary = await primaryColor(page);
  for (const id of ['#shared-checkbox', '#native-checkbox']) {
    const metrics = await boxMetrics(page.locator(id));
    assert.equal(metrics.width, '18px', `${id} computed width`);
    assert.equal(metrics.height, '18px', `${id} computed height`);
    assert.equal(metrics.rectWidth, 18, `${id} rendered width`);
    assert.equal(metrics.rectHeight, 18, `${id} rendered height`);
    assert.equal(metrics.accentColor, primary, `${id} accent color`);
  }
});

test('the label hit area reaches 44 px on coarse pointers without enlarging the box', async (t) => {
  const page = await openSpecimen(t, { hasTouch: true });
  const label = page.locator('label:has(#shared-checkbox)');
  const labelBox = await label.boundingBox();
  assert.ok(labelBox, 'The shared checkbox label must be visible');
  assert.ok(
    labelBox.height >= 44,
    `Label hit area is ${labelBox.height}px, expected at least 44px`,
  );
  const metrics = await boxMetrics(page.locator('#shared-checkbox'));
  assert.equal(metrics.rectWidth, 18, 'The box stays 18 px wide');
  assert.equal(metrics.rectHeight, 18, 'The box stays 18 px tall');
});
