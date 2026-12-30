import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { chromium } from 'playwright';
import { build } from 'vite';
import { setup } from './perf-sweep.mjs';
import { captureAdminCases } from './visual-admin-cases.mjs';
import { trackCssCoverage } from './visual-css-coverage.mjs';
import { captureLabCases } from './visual-lab-cases.mjs';
import { captureStateCases, capturePrintCases } from './visual-state-cases.mjs';
import { comparePixels } from './visual-pixels.mjs';
import { captureStyleguide } from './visual-styleguide.mjs';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const repo = fileURLToPath(new URL('../../', import.meta.url));
const artifacts = join(repo, '.local-docs', 'visual-baseline');
const preCleanup = 'e3bbc193fc99ac3ec028c7b63b7a638e70987f57';
const adjustedDependencies = 'b16af49bbeca2c0b19333d97022ada765ad638b3';
const runFile = promisify(execFile);
const git = (...args) => runFile('git', args, { cwd: repo });
const lockfiles = ['frontend/package-lock.json', 'uv.lock'];
const python = join(
  repo,
  '.venv',
  ...(process.platform === 'win32'
    ? ['Scripts', 'python.exe']
    : ['bin', 'python']),
);

async function adjustedProvenance() {
  const hashes = {};
  for (const file of lockfiles) {
    const { stdout } = await git(
      '--no-pager',
      'show',
      `${adjustedDependencies}:${file}`,
    );
    const actual = await readFile(join(repo, file), 'utf8');
    if (actual !== stdout)
      throw new Error(
        `Dependency lock no longer matches ${adjustedDependencies}: ${file}`,
      );
    hashes[file] = createHash('sha256').update(actual).digest('hex');
  }
  const packages = {};
  for (const name of ['@xyflow/react', 'lucide-react', 'playwright', 'vite']) {
    const metadata = JSON.parse(
      await readFile(
        join(frontend, 'node_modules', name, 'package.json'),
        'utf8',
      ),
    );
    const lock = JSON.parse(
      await readFile(join(frontend, 'package-lock.json'), 'utf8'),
    );
    if (metadata.version !== lock.packages[`node_modules/${name}`].version) {
      throw new Error(
        `Installed ${name} does not match the dependency lock; run npm ci`,
      );
    }
    packages[name] = metadata.version;
  }
  const { stdout } = await runFile(python, [
    '-I',
    '-c',
    'import django, sys; print(sys.version.split()[0], django.get_version())',
  ]);
  const [pythonVersion, django] = stdout.trim().split(' ');
  const pyproject = await readFile(join(repo, 'pyproject.toml'), 'utf8');
  if (!pyproject.includes(`"django==${django}"`))
    throw new Error(
      'Installed Django does not match pyproject.toml; run uv sync --frozen',
    );
  return {
    dependencyCommit: adjustedDependencies,
    lockfiles: hashes,
    packages,
    python: pythonVersion,
    django,
  };
}

async function referenceProject(temp, adjusted, revision) {
  const { stdout } = await runFile(
    'git',
    ['rev-parse', `${revision}^{commit}`],
    { cwd: repo },
  );
  const sha = stdout.trim();
  const archive = join(temp, 'reference.tar');
  const root = join(temp, 'reference');
  await mkdir(root);
  await runFile('git', ['archive', '--output', archive, sha], { cwd: repo });
  await runFile('tar', ['-xf', '../reference.tar'], { cwd: root });
  const source = join(root, 'frontend');
  const lock = 'package-lock.json';
  if (
    !adjusted &&
    (!(await readFile(join(source, lock))).equals(
      await readFile(join(frontend, lock)),
    ) ||
      !(await readFile(join(root, 'uv.lock'))).equals(
        await readFile(join(repo, 'uv.lock')),
      ))
  ) {
    throw new Error(
      'Reference and working checkout require different locked dependencies',
    );
  }
  await symlink(
    join(frontend, 'node_modules'),
    join(source, 'node_modules'),
    'junction',
  );
  if (adjusted) {
    await runFile(
      process.execPath,
      [join(frontend, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'],
      { cwd: source },
    );
  }
  return { root: source, sha };
}
// Keep the origin stable: QR images encode the port as well as the box ID.
const port = '18174';
const base = new URL(`http://127.0.0.1:${port}`);
const instant = '2026-11-18T12:00:00.000Z';
const devices = [
  { width: 1440, height: 1000, hasTouch: false },
  { width: 1024, height: 800, hasTouch: true },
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

function startBackend(dist, source) {
  // OS startup variables only. Do not inherit credentials, Django settings,
  // proxy configuration, or Python import paths.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      /^(systemroot|windir|path|temp|tmp|tmpdir|localappdata|userprofile|home)$/i.test(
        name,
      ),
    ),
  );
  // Projected audit details iterate a set; a fixed seed keeps each visual run ordered identically.
  env.PYTHONHASHSEED = '0';
  const child = spawn(
    python,
    [
      join(frontend, 'scripts', 'visual-baseline-server.py'),
      dist,
      port,
      instant,
      join(source, '..', 'backend'),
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

async function goBoxAccess(page, path, selector = '.box-sheet-identity') {
  const [access] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        /^\/api\/boxes\/\d+\/access\/$/.test(new URL(response.url()).pathname),
    ),
    go(page, path, selector),
  ]);
  if (!access.ok())
    throw new Error(`Box access logging failed: ${access.status()}`);
}

async function waitForPageLayout(page) {
  await page.waitForLoadState('networkidle');
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  });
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

async function captureDevice(browser, device, save, options) {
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
  let coverage;
  try {
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === base.origin
        ? route.continue()
        : route.abort(),
    );
    const page = await context.newPage();
    const deviceFixture = {
      ...fixture,
      boxCode: hasTouch ? 'DEMO-VOL-0002' : 'DEMO-VOL-0001',
    };
    if (options.extended) page.setDefaultTimeout(10_000);
    if (options.coverage)
      coverage = await trackCssCoverage(context, page, options.coverage);
    await page.clock.setFixedTime(new Date(instant));
    const capturePage = async (screen, target, expected = target.url()) => {
      await waitForPageLayout(target);
      if (target.url() !== expected)
        throw new Error(`Route changed before capturing ${screen}`);
      if (target === page) await coverage?.sample(`${width}-${screen}`);
      await save(`${width}-${screen}`, target);
      if (target.url() !== expected)
        throw new Error(`Route changed while capturing ${screen}`);
    };
    const capture = (screen, expected) => capturePage(screen, page, expected);
    const navigate = (path, selector, expected) =>
      go(page, path, selector, expected);

    await go(page, '/login?next=%2F', '.login-screen');
    await capture('login');
    const { boxPath, zoneId } = await setup(page, deviceFixture, 'admin', [
      'box',
      'zone',
    ]);
    const goToProbeChart = async () => {
      await navigate(
        `/zones/${zoneId}`,
        '.zone-probe-chart-section .probe-series-line',
      );
      await page.locator('.zone-probe-last-reading').waitFor();
      // Probe assignments can expand the header after the series is visible.
      // Settle before scrolling; the screenshot wait cannot undo a stale scroll.
      await waitForPageLayout(page);
    };
    await goBoxAccess(page, boxPath);
    const record = page.locator('[data-measurement-index]').last();
    const temperature = page.locator('[data-temperature-index]').first();
    await record.waitFor();
    await temperature.waitFor();
    if (width !== 390) await waitForImage(page, '.box-hero-qr img');
    await capture('box');
    if (hasTouch) {
      await page.locator('.measurement-form-section').waitFor();
      await capture('measurement-record-form');
    } else {
      await page.getByRole('button', { name: 'Modifier le relevé' }).click();
      await page.locator('.measurement-form-section').waitFor();
      await capture('measurement-edit-form');
    }
    await page
      .locator('.bio-trend-svg')
      .first()
      .evaluate((chart) =>
        chart.scrollIntoView({ block: 'center', inline: 'nearest' }),
      );
    await capture('box-charts');
    // The reference revision can predate the portaled reading label.
    for (const [screen, point, detail] of [
      [
        'record-tooltip',
        record,
        '.bio-trend-tooltip-metadata, .bio-trend-reading-primary',
      ],
      [
        'temperature-tooltip',
        temperature,
        '.bio-trend-tooltip-values, .bio-trend-reading-primary',
      ],
    ]) {
      await point.evaluate((element) => {
        element.scrollIntoView({ block: 'center', inline: 'nearest' });
        element.focus({ preventScroll: true });
      });
      const tooltip = page.locator('.bio-trend-tooltip');
      await tooltip.locator(detail).waitFor();
      const primary = tooltip.locator('.bio-trend-reading-primary');
      if (
        screen === 'record-tooltip' &&
        (await primary.count()) > 0 &&
        (await primary.evaluate((line) => line.scrollWidth > line.clientWidth))
      ) {
        throw new Error(
          `Record reading does not fit on one line at ${width}px`,
        );
      }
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
    await goToProbeChart();
    await page
      .locator('.zone-probe-chart-section')
      .evaluate((chart) =>
        chart.scrollIntoView({ block: 'center', inline: 'nearest' }),
      );
    await capture('probe-chart');
    await go(page, '/labels', '.labels-page .label-species-group');
    await capture('labels');
    await goBoxAccess(page, boxPath);
    if (width === 390) {
      await page.locator('.box-header-tools .row-action-menu-trigger').click();
      await page.getByText('Étiquette QR code', { exact: true }).click();
    } else {
      await waitForImage(page, '.box-hero-qr img');
      await page.locator('.box-hero-qr').click();
    }
    await waitForImage(page, '.qr-label-modal-preview img');
    await capture('qr-dialog');
    if (options.extended)
      await capturePrintCases({
        page,
        capture,
        capturePage,
        go: navigate,
        width,
      });

    // Opening the box writes a real recent-access entry. Wait for its detail
    // to render rather than capturing the transient empty dashboard list.
    const recent = `.recent-strip button:has-text("${deviceFixture.boxCode}")`;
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
    if (!hasTouch) {
      await go(page, '/administration/history', '.admin-audit-row');
      await capture('estimate-journal');
    }
    await go(page, '/overview', '.overview-page');
    await capture('overview');
    await go(page, '/profile', '.profile-page');
    await capture('profile');
    if (options.extended) {
      const args = {
        page,
        go: navigate,
        capture,
        width,
        hasTouch,
        zoneId,
        waitForImage,
      };
      await captureStateCases(args);
      await captureAdminCases(args);
      await captureLabCases({ ...args, goToProbeChart });
    }
  } finally {
    await coverage?.stop();
    await context.close();
  }
}

async function main() {
  const {
    positionals: [mode, run, extra],
    values,
  } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean' },
      reference: { type: 'boolean' },
      adjusted: { type: 'boolean' },
      main: { type: 'boolean' },
      coverage: { type: 'boolean' },
      width: { type: 'string' },
    },
  });
  if (values.help) {
    console.log(`Usage: node scripts/visual-baseline.mjs
  record | compare <run-name>
  record-extended [--adjusted | --main]
  compare-extended <run-name> [--adjusted | --main] [--reference] [--coverage]
  styleguide
Use --width <pixels> on compare-extended for a partial diagnostic run.`);
    return;
  }
  if (mode === 'styleguide' && !run && !extra && !Object.keys(values).length) {
    await mkdir(artifacts, { recursive: true });
    const output = await mkdtemp(join(artifacts, 'styleguide-'));
    await captureStyleguide(frontend, output);
    console.log(`Styleguide captures: ${output}`);
    return;
  }
  const extended = mode === 'record-extended' || mode === 'compare-extended';
  const record = mode === 'record' || mode === 'record-extended';
  const compare = mode === 'compare' || mode === 'compare-extended';
  const reference = extended && (record || values.reference);
  if (values.main && (!extended || values.adjusted)) {
    throw new Error('--main requires extended mode without --adjusted');
  }
  const revision = values.main
    ? (await git('rev-parse', 'origin/main^{commit}')).stdout.trim()
    : preCleanup;
  const baselineName = values.main
    ? `extended-main-${revision.slice(0, 12)}`
    : values.adjusted
      ? 'extended-adjusted-fixed-date-baseline'
      : extended
        ? 'extended-baseline'
        : 'baseline';
  const selected = devices.filter(
    (device) => !values.width || String(device.width) === values.width,
  );
  if (
    extra ||
    !selected.length ||
    (values.adjusted && !extended) ||
    ((values.reference || values.coverage || values.width) &&
      !(extended && compare)) ||
    !(
      (record && !run) ||
      (compare &&
        /^[a-z0-9][a-z0-9-]*$/.test(run ?? '') &&
        !run.startsWith('extended-main-') &&
        ![
          'baseline',
          'extended-baseline',
          'extended-adjusted-baseline',
          'extended-adjusted-fixed-date-baseline',
        ].includes(run))
    )
  ) {
    throw new Error('Invalid visual baseline arguments (see --help)');
  }
  const baseline = join(artifacts, baselineName);
  const output = join(artifacts, record ? baselineName : run);
  const diff = join(output, 'diff');
  const referenceReport =
    extended && compare
      ? JSON.parse(await readFile(join(baseline, 'report.json'), 'utf8'))
      : null;
  if (
    referenceReport &&
    (referenceReport.revision !== revision ||
      Object.keys(referenceReport.failures).length)
  ) {
    throw new Error(
      `Extended baseline must be complete and use reference revision ${revision}`,
    );
  }
  const dependencyProvenance = values.adjusted
    ? await adjustedProvenance()
    : null;
  const { stdout: checkout } = await git('rev-parse', 'HEAD');
  await mkdir(artifacts, { recursive: true });
  await mkdir(output);
  if (compare) await mkdir(diff);
  const temp = await mkdtemp(join(tmpdir(), 'polypbase-visual-'));
  const dist = join(temp, 'dist');
  let backend;
  let browser;
  try {
    const project = reference
      ? await referenceProject(temp, values.adjusted, revision)
      : { root: frontend };
    await build({
      root: project.root,
      envDir: false,
      build: { outDir: dist, emptyOutDir: false },
      logLevel: 'warn',
    });
    backend = startBackend(dist, project.root);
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
    const provenance = dependencyProvenance && {
      ...dependencyProvenance,
      chromium: browser.version(),
      node: process.version,
      platform: process.platform,
      fixtureInstant: instant,
    };
    if (
      values.adjusted &&
      compare &&
      JSON.stringify(referenceReport.provenance) !== JSON.stringify(provenance)
    ) {
      throw new Error(
        'Current browser or dependencies do not match the adjusted reference',
      );
    }
    const decoder = await browser.newPage();
    const counts = {};
    const failures = {};
    for (const device of selected) {
      try {
        await captureDevice(
          browser,
          device,
          async (id, page) => {
            const filename = `${id}.png`;
            const current = join(output, filename);
            try {
              await writeFile(current, await settledScreenshot(page));
            } catch (error) {
              throw new Error(`Could not capture ${id}`, { cause: error });
            }
            const count = compare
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
          },
          {
            extended,
            coverage: values.coverage
              ? join(output, `coverage-${device.width}.json`)
              : null,
          },
        );
      } catch (error) {
        if (!extended) throw error;
        failures[device.width] = [error, error.cause]
          .filter(Boolean)
          .map(String);
        console.error(error);
      }
    }
    const missing = Object.keys(referenceReport?.counts ?? {}).filter(
      (id) =>
        selected.some(({ width }) => id.startsWith(`${width}-`)) &&
        !(id in counts),
    );
    await writeFile(
      join(output, 'report.json'),
      `${JSON.stringify({ revision: project.sha ?? checkout.trim(), provenance, masks: [], counts, failures, missing }, null, 2)}\n`,
    );
    if (
      missing.length ||
      Object.keys(failures).length ||
      Object.values(counts).some((count) => count > 0)
    )
      process.exitCode = 1;
  } finally {
    await browser?.close();
    await backend?.stop();
    await rm(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}

await main();
