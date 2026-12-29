// From frontend/: node scripts/qa-create-box-css-browser.mjs [--ref REVISION] [--output NEW_DIRECTORY]
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { chromium } from 'playwright';
import { build, preview } from 'vite';
import { emptyProfilePhotoResponse } from './fixtures/profile-photo.mjs';
import { comparePixels } from './visual-pixels.mjs';

const frontend = fileURLToPath(new URL('../', import.meta.url));
const repo = resolve(frontend, '..');
const runFile = promisify(execFile);
const devices = {
  desktop: { width: 1440, height: 1000 },
  tablet: { width: 960, height: 600 },
  phone: { width: 390, height: 844 },
};
const day = '2026-10-15';
const futureDay = '2026-10-16';
const org = { id: 7, name: 'Synthetic Lab', slug: 'synthetic-lab' };
const zone = { id: 31, name: 'Synthetic bench A', organization_id: org.id };
const species = { id: 11, scientific_name: 'Specimen alpha' };
const strains = [
  { id: 21, species, name: 'Synthetic Échantillon', code: 'TST-QAA-1' },
  { id: 22, species, name: 'Synthetic Reference', code: 'TST-QAA-2' },
  {
    id: 23,
    species: { id: 12, scientific_name: 'Specimen beta' },
    name: 'Synthetic Control',
    code: 'TSB-QAA-1',
  },
].map((strain) => ({
  ...strain,
  active_box_count: 0,
  identity: {
    status: 'usable',
    prefix: strain.code,
    species_code: strain.code.slice(0, 3),
    origin_code: 'QAA',
    strain_number: strain.code.at(-1),
    recorded_provenance_name: null,
  },
}));
const strain = strains[0];
const box = {
  id: 41,
  global_id: '00000000-0000-4000-8000-000000000041',
  global_code: `${strain.code}.001`,
  local_code: `${strain.code}.001`,
  status: 'active',
  organization: org,
  species,
  strain,
  thermal_zone: zone,
  entered_on: day,
};
const notes = 'Synthetic note for layout QA.\nSecond line of the note.';
const evidenceUrl = 'https://evidence.example.test/synthetic-report';
const strainPath = '/api/boxes/automatic/strains/';
const intentPath = '/api/boxes/automatic/intents/';
const executePath = `${intentPath}execute/`;
const speciesPath = `/api/species/${species.id}/`;
const pageOf = (results) => ({
  count: results.length,
  next: null,
  previous: null,
  results,
});
const profile = {
  id: 1,
  email: 'create-box@example.test',
  first_name: '',
  last_name: '',
  is_superuser: false,
  interface_language: 'en',
  active_organization: org,
  organizations: [org],
  available_languages: [],
  memberships: [
    {
      organization: org,
      role: 'lab_technician',
      role_label: 'Technician',
      is_responsable: false,
    },
  ],
};
const reads = {
  '/api/dashboard/': { stats: {}, latest_entries: [], recent_accesses: [] },
  '/api/profile/journal/': { ...pageOf([]), timezone: 'Europe/Paris' },
  '/api/thermal-zones/': pageOf([]),
  '/api/overview/active-boxes/': {
    reference_date: day,
    results: [],
    next_planned_day: null,
  },
  '/api/exports/options/': {
    organizations: [org],
    species: [],
    strains: [],
    boxes: [],
    zones: [zone],
  },
  [speciesPath]: {
    species_id: species.id,
    scientific_name: species.scientific_name,
    shared_scientific_name: species.scientific_name,
    species_code: strain.identity.species_code,
    institution_species_id: 51,
    strain_count: 1,
    box_count: 0,
    active_box_count: 0,
    capabilities: { can_add_box: true },
    strains: [
      {
        ...strain,
        is_box_usable: true,
        is_owned: true,
        strain_number: strain.identity.strain_number,
        recorded_provenance_name: null,
      },
    ],
  },
  [`${speciesPath}boxes/`]: { species_id: species.id, boxes: [] },
};

async function mockRequests(context, page, origin, diagnostics) {
  let failStrains = true;
  let failRegistrations = 7; // Initial attempt plus six automatic retries.
  let intent;
  let retryIntent;
  let created = false;
  page.on('pageerror', (error) => diagnostics.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (
      [strainPath, intentPath].some(
        (path) => message.location().url === `${origin}${path}`,
      ) &&
      message.text().includes('503')
    )
      return;
    diagnostics.push(message.text());
  });
  await context.routeWebSocket('**/*', (route) => {
    diagnostics.push(`Unexpected WebSocket: ${route.url()}`);
    return route.close();
  });
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const json = (data, status = 200) => route.fulfill({ json: data, status });
    const reject = (reason = 'Unexpected request') => {
      diagnostics.push(`${reason}: ${method} ${url.origin}${path}`);
      return route.abort();
    };
    if (url.origin !== origin) return reject();
    if (!path.startsWith('/api/')) {
      return method === 'GET' ? route.continue() : reject();
    }
    if (method === 'GET' && path === '/api/auth/session/')
      return json({ demo_mode: false });
    if (method === 'GET' && path === '/api/profile/') return json(profile);
    const photo = emptyProfilePhotoResponse(route, path);
    if (photo) return photo;
    if (request.headers()['x-organization-id'] !== String(org.id))
      return reject('Missing synthetic organization scope');
    if (method === 'GET') {
      if (path === strainPath) {
        if (failStrains) {
          failStrains = false;
          return json({ detail: 'Synthetic strain lookup failed.' }, 503);
        }
        return json(strains);
      }
      if (path === '/api/boxes/') return json(pageOf(created ? [box] : []));
      if (Object.hasOwn(reads, path)) return json(reads[path]);
    }
    if (method === 'POST' && path === intentPath) {
      intent = request.postDataJSON();
      if (intent.entered_on === futureDay) return json({ status: 'pending' });
      if (
        intent.entered_on !== day ||
        intent.strain !== strain.id ||
        intent.thermal_zone !== zone.id ||
        intent.initial_polyp_count !== 0 ||
        intent.dna_evidence_url !== evidenceUrl ||
        intent.notes !== notes ||
        !intent.request_id ||
        !intent.resume_token
      )
        return reject('Unexpected synthetic creation payload');
      retryIntent ??= intent;
      try {
        assert.deepEqual(intent, retryIntent);
      } catch {
        return reject('Retry changed the creation intent');
      }
      if (failRegistrations > 0) {
        failRegistrations--;
        return json({ detail: 'Synthetic connection interruption.' }, 503);
      }
      return json({ status: 'pending' });
    }
    if (method === 'POST' && path === executePath && intent) {
      const { request_id, resume_token } = request.postDataJSON();
      if (
        request_id !== intent.request_id ||
        resume_token !== intent.resume_token
      )
        return reject('Execute did not use the registered intent');
      if (intent.entered_on === futureDay) {
        return json({
          status: 'rejected',
          errors: {
            entered_on: ['The entry date cannot be in the future.'],
            error_code: 'box_entered_on_in_future',
          },
        });
      }
      created = true;
      return json({ status: 'created', box });
    }
    return reject();
  });
}

async function captureDevice(browser, origin, directory, device) {
  const context = await browser.newContext({
    viewport: devices[device],
    hasTouch: device !== 'desktop',
    isMobile: device === 'phone',
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'Europe/Paris',
    colorScheme: 'light',
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  const diagnostics = [];
  const files = [];
  let state = 'bootstrap';
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    await page.clock.install({ time: new Date(`${day}T12:00:00Z`) });
    await mockRequests(context, page, origin, diagnostics);
    const capture = async (name, target) => {
      state = name;
      await target.waitFor();
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const file = `${device}-${name}.png`;
      let previous;
      for (let attempt = 0; attempt < 6; attempt++) {
        await target.evaluate((element) =>
          element.scrollIntoView({ behavior: 'instant', block: 'nearest' }),
        );
        const png = await page.screenshot({
          animations: 'disabled',
          caret: 'hide',
        });
        if (previous?.equals(png)) {
          await writeFile(join(directory, file), png);
          files.push(file);
          return;
        }
        previous = png;
      }
      throw new Error(`Chromium did not settle for ${file}`);
    };
    const button = (name) => page.getByRole('button', { name, exact: true });
    const dialog = page.getByRole('dialog', { name: 'New box', exact: true });
    const phone = device === 'phone';
    const opener = button(phone ? 'Create a box' : 'New box');
    const search = page.getByRole('combobox', {
      name: 'Search a species, strain or code',
    });
    const selected = page.getByRole('option', {
      name: new RegExp(strain.code),
    });
    const location = page.getByRole('combobox', {
      name: 'Location',
      exact: true,
    });
    const submit = button('Create box');
    const polyps = page.locator('#create-box-initial-polyps');
    const dna = page.getByRole('textbox', { name: 'DNA evidence (optional)' });
    const note = page.getByRole('textbox', { name: 'Note (optional)' });
    const date = page
      .locator('form')
      .filter({ has: polyps })
      .locator('input[type="date"]');

    await page.goto(origin);
    await opener.waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(await submit.count(), 0);
    await capture('closed', opener);
    await opener.click();
    if (!phone) await dialog.waitFor();
    await capture(
      'strain-load-error',
      page
        .getByRole('alert')
        .filter({ hasText: 'Synthetic strain lookup failed.' }),
    );
    await button('Retry').click();
    await selected.waitFor();
    await location
      .locator(`option[value="${zone.id}"]`)
      .waitFor({ state: 'attached' });
    await capture('open', search);

    await search.fill('echantillon');
    assert.equal(
      await page.getByRole('listbox').getByRole('option').count(),
      1,
    );
    await capture('search-results', selected);
    await search.fill('no-synthetic-match');
    await capture(
      'search-empty',
      page.getByText('No strain matches this search.'),
    );
    await search.fill('echantillon');
    await selected.click();
    await location.selectOption(String(zone.id));

    await polyps.fill('-1');
    await dna.fill('not-a-url');
    await note.focus();
    await capture(
      'invalid-polyp-count',
      page.locator('#create-box-initial-polyps-error'),
    );
    await capture('invalid-dna-url', page.locator('#create-box-dna-error'));
    assert(await submit.isDisabled());
    await polyps.fill('0');
    await dna.fill(evidenceUrl);
    await note.fill(notes);
    await capture('dna-and-notes', note);

    await date.fill(futureDay);
    await submit.click();
    await capture(
      'rejected-entry-date',
      page
        .getByRole('alert')
        .filter({ hasText: 'The entry date cannot be in the future.' }),
    );
    await date.fill(day);
    await submit.click();
    const waiting = page.getByText(
      'Connection to the server interrupted. Creation will resume automatically.',
    );
    const retryNow = button('Retry now');
    for (let retry = 0; retry < 6; retry++) {
      await waiting.waitFor();
      if (await retryNow.isVisible()) break;
      // Advance the app's retry timer without waiting for real backoff.
      await Promise.all([
        Promise.race([
          page.waitForResponse(
            (item) =>
              item.url() === `${origin}${intentPath}` && item.status() === 503,
          ),
          retryNow.waitFor(),
        ]),
        page.clock.fastForward(30_000),
      ]);
    }
    await capture('creation-retry', retryNow);
    await retryNow.click();
    await capture(
      'created-result',
      page
        .getByRole('complementary', { name: 'Box created' })
        .getByText(box.global_code, { exact: true }),
    );

    // The member species entry point exists on every device, unlike Administration.
    await page.goto(`${origin}/species/${species.id}`);
    await button('New box').click();
    const locked = dialog.getByRole('group', { name: 'Selected strain' });
    await locked.getByText(strain.name, { exact: true }).waitFor();
    await dialog
      .locator(`option[value="${zone.id}"]`)
      .waitFor({ state: 'attached' });
    assert.equal(
      await dialog
        .getByRole('combobox', { name: 'Search a species, strain or code' })
        .count(),
      0,
    );
    await capture('locked-strain', locked);
    assert.deepEqual(diagnostics, [], 'Unexpected browser errors or requests');
    return files;
  } catch (error) {
    if (diagnostics.length) console.error(diagnostics.join('\n'));
    throw new Error(`${device}: failed at or after ${state} (${directory})`, {
      cause: error,
    });
  } finally {
    await context.close();
  }
}

async function captureProject(browser, root, outDir, directory) {
  // Use emitted CSS chunks, without loading local dotenv files or a backend proxy.
  await build({ root, envDir: false, build: { outDir }, logLevel: 'warn' });
  const server = await preview({
    root,
    configFile: false,
    envDir: false,
    build: { outDir },
    preview: { host: '127.0.0.1', port: 0 },
  });
  try {
    const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
    const files = [];
    for (const device of Object.keys(devices)) {
      files.push(...(await captureDevice(browser, origin, directory, device)));
    }
    return files;
  } finally {
    await server.close();
  }
}

async function main(output, ref = 'origin/main') {
  const revision = (
    await runFile(
      'git',
      ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
      { cwd: repo },
    )
  ).stdout.trim();
  const evidence = output
    ? resolve(output)
    : await mkdtemp(join(tmpdir(), 'polypbase-create-box-pixels-'));
  if (output) await mkdir(evidence);
  console.log(`Create-box pixel evidence: ${evidence}`);
  const temp = await mkdtemp(join(tmpdir(), 'polypbase-create-box-source-'));
  let browser;
  try {
    const archive = join(temp, 'main.tar');
    const tree = join(temp, 'main');
    await mkdir(tree);
    await runFile(
      'git',
      ['archive', '--output', archive, revision, 'frontend'],
      { cwd: repo },
    );
    await runFile('tar', ['-xf', '../main.tar'], { cwd: tree });
    const reference = join(tree, 'frontend');
    const lock = 'package-lock.json';
    assert(
      (await readFile(join(reference, lock))).equals(
        await readFile(join(frontend, lock)),
      ),
      'Archived reference and the checkout must use the same frontend lockfile',
    );
    await symlink(
      join(frontend, 'node_modules'),
      join(reference, 'node_modules'),
      'junction',
    );

    const [before, after, diff] = ['main', 'branch', 'diff'].map((name) =>
      join(evidence, name),
    );
    await Promise.all(
      [before, after, diff].map((directory) => mkdir(directory)),
    );
    browser = await chromium.launch({
      args: [
        '--disable-background-networking',
        '--proxy-server=http://127.0.0.1:1',
        '--disable-gpu',
        '--disable-gpu-rasterization',
        '--disable-partial-raster',
        '--disable-skia-runtime-opts',
        '--num-raster-threads=1',
        '--force-color-profile=srgb',
        '--run-all-compositor-stages-before-draw',
      ],
    });
    console.log(
      `Chromium ${browser.version()}; archived reference ${revision}`,
    );
    const baseline = await captureProject(
      browser,
      reference,
      join(temp, 'vite-main'),
      before,
    );
    const current = await captureProject(
      browser,
      frontend,
      join(temp, 'vite-branch'),
      after,
    );
    assert.deepEqual(current, baseline, 'Capture lists must match');
    const decoder = await browser.newPage();
    let changed = 0;
    for (const file of baseline) {
      const count = await comparePixels(
        decoder,
        join(before, file),
        join(after, file),
        join(diff, file),
      );
      if (count) changed++;
      console.log(`${file}: ${count} different pixels`);
    }
    assert.equal(
      changed,
      0,
      `${changed} of ${baseline.length} captures differ; see ${diff}`,
    );
    console.log(`${baseline.length} exact pixel matches`);
  } finally {
    await browser?.close();
    await rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

const { values } = parseArgs({
  options: {
    help: { type: 'boolean' },
    ref: { type: 'string' },
    output: { type: 'string' },
  },
});
if (values.help) {
  console.log(
    'Usage: node scripts/qa-create-box-css-browser.mjs [--ref REVISION] [--output NEW_DIRECTORY]',
  );
  console.log(
    'Captures archived origin/main and the working tree, then compares every RGBA pixel.',
  );
} else {
  await main(values.output, values.ref);
}
