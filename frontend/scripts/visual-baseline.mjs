import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { build } from 'vite';
import { setup } from './perf-sweep.mjs';
import { comparePixels } from './visual-pixels.mjs';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const artifacts = join(repo, '.local-docs', 'visual-baseline');
// Keep the origin stable: QR images encode the port as well as the box ID.
const port = '18174';
const base = new URL(`http://127.0.0.1:${port}`);
const instant = '2026-11-18T12:00:00.000Z';
const devices = [
  { width: 1440, height: 1000, hasTouch: false },
  { width: 1024, height: 800, hasTouch: false },
  { width: 768, height: 600, hasTouch: true },
  { width: 390, height: 844, hasTouch: true },
];
const noMotion = `*, *::before, *::after {
  animation: none !important;
  transition: none !important;
  scroll-behavior: auto !important;
}`;
const fixture = {
  base,
  credentials: {
    admin: { email: 'demo_admin@example.test', password: 'polypbase-demo' },
  },
  orgSlug: 'aquarium-de-paris',
  boxCode: 'DEMO-VOL-0001',
  zoneName: 'Demo Volume 15 C',
};

function startBackend(dist) {
  const python = join(
    repo,
    '.venv',
    ...(process.platform === 'win32'
      ? ['Scripts', 'python.exe']
      : ['bin', 'python']),
  );
  // OS startup variables only. Do not inherit credentials, Django settings,
  // proxy configuration, or Python import paths.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(systemroot|windir|path|temp|tmp|tmpdir|localappdata|userprofile|home)$/i.test(
        name,
      ),
    ),
  );
  const child = spawn(
    python,
    [
      join(frontend, 'scripts', 'visual-baseline-server.py'),
      dist,
      port,
      instant,
    ],
    { cwd: repo, env, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited = new Promise((resolve) => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Visual QA backend startup timed out')),
      60_000,
    );
    lines.on('line', (line) => {
      if (line === 'visual QA ready') {
        clearTimeout(timeout);
        resolve();
      }
    });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    void exited.then((code) => {
      clearTimeout(timeout);
      reject(new Error(`Visual QA backend exited before readiness: ${code}`));
    });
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

async function go(page, path, selector, expected = path) {
  const response = await page.goto(new URL(path, base).href);
  if (!response?.ok()) throw new Error(`Navigation failed: ${path}`);
  await page.addStyleTag({ content: noMotion });
  await page.waitForURL(new URL(expected, base).href);
  await page.locator(selector).first().waitFor();
}

async function settledScreenshot(page) {
  // Image decoding and layout can finish before Chromium paints refreshed tiles.
  // Stabilize against the current render only, never against the reference.
  let previous;
  for (let attempt = 0; attempt < 6; attempt++) {
    const png = await page.screenshot({ caret: 'hide' });
    if (previous?.equals(png)) return png;
    previous = png;
  }
  throw new Error('Chromium did not settle to identical consecutive captures');
}

async function waitForImage(page, selector) {
  await page.waitForFunction(
    (query) => document.querySelector(query)?.naturalWidth > 0,
    selector,
  );
  await page.locator(selector).evaluate((image) => image.decode());
}

async function captureDevice(browser, device, save) {
  const { width, height, hasTouch } = device;
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch,
    isMobile: width === 390,
    deviceScaleFactor: 1,
    locale: 'fr-FR',
    timezoneId: 'Europe/Paris',
    colorScheme: 'light',
    serviceWorkers: 'block',
  });
  try {
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === base.origin
        ? route.continue()
        : route.abort(),
    );
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date(instant));
    const capture = async (screen, expected = page.url()) => {
      await page.waitForLoadState('networkidle');
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
      });
      if (page.url() !== expected)
        throw new Error(`Route changed before capturing ${screen}`);
      await save(`${width}-${screen}`, page);
      if (page.url() !== expected)
        throw new Error(`Route changed while capturing ${screen}`);
    };

    await go(page, '/login?next=%2F', '.login-screen');
    await capture('login');
    const { boxPath, zoneId } = await setup(page, fixture, 'admin', [
      'box',
      'zone',
    ]);
    const [access] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          /^\/api\/boxes\/\d+\/access\/$/.test(
            new URL(response.url()).pathname,
          ),
      ),
      go(page, boxPath, '.box-sheet-identity'),
    ]);
    if (!access.ok())
      throw new Error(`Box access logging failed: ${access.status()}`);
    const record = page.locator('[data-measurement-index]').first();
    const temperature = page.locator('[data-temperature-index]').first();
    await record.waitFor();
    await temperature.waitFor();
    if (width !== 390) await waitForImage(page, '.box-hero-qr img');
    await capture('box');
    await page
      .locator('.bio-trend-svg')
      .first()
      .evaluate((chart) =>
        chart.scrollIntoView({ block: 'center', inline: 'nearest' }),
      );
    await capture('box-charts');
    for (const [screen, point, detail] of [
      ['record-tooltip', record, '.bio-trend-tooltip-metadata'],
      ['temperature-tooltip', temperature, '.bio-trend-tooltip-values'],
    ]) {
      await point.evaluate((element) => {
        element.scrollIntoView({ block: 'center', inline: 'nearest' });
        element.focus({ preventScroll: true });
      });
      const tooltip = page.locator('.bio-trend-tooltip');
      await tooltip.locator(detail).waitFor();
      if (
        !(await point.evaluate((element) => element === document.activeElement))
      ) {
        throw new Error(`Chart point did not retain focus for ${screen}`);
      }
      await capture(screen);
      await point.evaluate((element) => element.blur());
      await tooltip.waitFor({ state: 'hidden' });
    }

    await go(page, '/zones', '.zone-overview-shell');
    await capture('locations');
    await go(
      page,
      `/zones/${zoneId}`,
      '.zone-probe-chart-section .probe-series-line',
    );
    await page
      .locator('.zone-probe-chart-section')
      .evaluate((chart) =>
        chart.scrollIntoView({ block: 'center', inline: 'nearest' }),
      );
    await capture('probe-chart');
    await go(page, '/labels', '.labels-page .label-species-group');
    await capture('labels');
    await go(page, boxPath, '.box-sheet-identity');
    if (width === 390) {
      await page.locator('.box-header-tools .row-action-menu-trigger').click();
      await page.getByText('Étiquette QR code', { exact: true }).click();
    } else {
      await waitForImage(page, '.box-hero-qr img');
      await page.locator('.box-hero-qr').click();
    }
    await waitForImage(page, '.qr-label-modal-preview img');
    await capture('qr-dialog');

    // Opening the box writes a real recent-access entry. Wait for its detail
    // to render rather than capturing the transient empty dashboard list.
    const recent = `.recent-strip button:has-text("${fixture.boxCode}")`;
    await go(page, '/', recent);
    await capture('pilotage');
    for (const [screen, path, selector] of [
      ['exports', '/exports', '.export-page'],
      ['administration', '/administration/team', '#admin-accounts'],
    ]) {
      if (hasTouch) {
        await go(page, path, recent, '/');
        await capture(`${screen}-redirect`);
      } else {
        await go(page, path, selector);
        await capture(screen, new URL(path, base).href);
      }
    }
    await go(page, '/overview', '.overview-page');
    await capture('overview');
    await go(page, '/profile', '.profile-page');
    await capture('profile');
  } finally {
    await context.close();
  }
}

async function main() {
  const [mode, run, extra] = process.argv.slice(2);
  if (mode === '--help') {
    console.log(
      'Usage: node scripts/visual-baseline.mjs record | compare <run-name>',
    );
    return;
  }
  if (
    extra ||
    !(
      (mode === 'record' && !run) ||
      (mode === 'compare' &&
        /^[a-z0-9][a-z0-9-]*$/.test(run ?? '') &&
        run !== 'baseline')
    )
  ) {
    throw new Error('Use record or compare <unique-run-name> (see --help)');
  }
  const baseline = join(artifacts, 'baseline');
  const output = join(artifacts, mode === 'record' ? 'baseline' : run);
  const diff = join(output, 'diff');
  await mkdir(artifacts, { recursive: true });
  await mkdir(output);
  if (mode === 'compare') await mkdir(diff);
  const dist = await mkdtemp(join(tmpdir(), 'polypbase-visual-'));
  let backend;
  let browser;
  try {
    await build({
      root: frontend,
      envDir: false,
      build: { outDir: dist, emptyOutDir: false },
      logLevel: 'warn',
    });
    backend = startBackend(dist);
    await backend.ready;
    browser = await chromium.launch({
      args: [
        '--disable-gpu',
        '--disable-gpu-rasterization',
        '--disable-partial-raster',
        '--disable-skia-runtime-opts',
        '--num-raster-threads=1',
        '--force-color-profile=srgb',
        '--run-all-compositor-stages-before-draw',
      ],
    });
    const decoder = await browser.newPage();
    const counts = {};
    for (const device of devices) {
      await captureDevice(browser, device, async (id, page) => {
        const filename = `${id}.png`;
        const current = join(output, filename);
        try {
          await writeFile(current, await settledScreenshot(page));
        } catch (error) {
          throw new Error(`Could not capture ${id}`, { cause: error });
        }
        const count =
          mode === 'compare'
            ? await comparePixels(
                decoder,
                join(baseline, filename),
                current,
                join(diff, filename),
              )
            : null;
        counts[id] = count;
        console.log(
          `${id}: ${count === null ? 'recorded' : `${count} differing pixels`}`,
        );
      });
    }
    await writeFile(
      join(output, 'report.json'),
      `${JSON.stringify({ masks: [], counts }, null, 2)}\n`,
    );
    if (Object.values(counts).some((count) => count > 0)) process.exitCode = 1;
  } finally {
    await browser?.close();
    await backend?.stop();
    await rm(dist, { recursive: true, force: true, maxRetries: 5 });
  }
}

await main();
