// From frontend/: node --test scripts/qa-movement-edit-browser.mjs
//
// Real-API browser checks for the Admin movement actions of the box sheet.
// The build and a fresh in-memory SQLite database (seed_demo_data) run on a
// loopback port through visual-baseline-server.py; nothing else is touched.
// The movement history of the synthetic box is built through the real past
// insertion API. Set MOVEMENT_QA_CAPTURES to a directory outside the
// repository to save 1440 px captures for the pull request.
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
const port = '18176';
const base = new URL(`http://127.0.0.1:${port}`);
const instant = '2026-11-18T12:00:00.000Z';
const admin = { email: 'demo_admin@example.test', password: 'polypbase-demo' };
const captures = process.env.MOVEMENT_QA_CAPTURES;
const boxCode = 'DEMO-VOL-0002';
const unprovenBoxCode = 'AAU-1.003-ATL';
// Paris dates in distinct ISO weeks, each into one demo location.
const history = [
  ['2026-08-03', 'Cabinet 10 C'],
  ['2026-09-07', 'Cabinet 15 C'],
  ['2026-10-05', 'Cabinet 20 C'],
  ['2026-10-26', 'Cabinet 10 C'],
  ['2026-11-09', 'Cabinet 15 C'],
  ['2026-11-16', 'Cabinet 10 C'],
];

let workspace;
let server;
let browser;
let page;
let organizationId;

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
    ],
    { cwd: repo, env, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  const exited = new Promise((resolve) => child.once('close', resolve));
  const lines = createInterface({ input: child.stdout });
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Movement QA backend startup timed out')),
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
      reject(new Error(`Movement QA backend exited: ${code}`)),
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

/** A same-origin API call from the signed-in page, with the CSRF token. */
async function api(method, path, body) {
  return page.evaluate(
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
    { method, path, body, org: organizationId },
  );
}

async function boxByCode(code) {
  const { status, data } = await api(
    'GET',
    `/api/boxes/by-code/${encodeURIComponent(code)}/`,
  );
  assert.equal(status, 200, `box ${code}`);
  return (await api('GET', `/api/boxes/${data.id}/`)).data;
}

async function capture(name) {
  if (!captures) return;
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  );
  const box = (await dialog().count()) ? await dialog().boundingBox() : null;
  const viewport = page.viewportSize();
  const margin = 24;
  const clip = box
    ? {
        x: Math.max(0, box.x - margin),
        y: Math.max(0, box.y - margin),
        width: Math.min(viewport.width, box.width + 2 * margin),
        height: Math.min(viewport.height, box.height + 2 * margin),
      }
    : undefined;
  await page.screenshot({ path: join(captures, `${name}.png`), clip });
}

async function openDetails(code) {
  await page.goto(new URL(`/boxes/${encodeURIComponent(code)}`, base).href);
  await page.getByRole('tab', { name: 'Détails' }).click();
}

/** Rows list newest first; `which` picks among rows with the same summary. */
async function openRowMenu(name, which = 'first') {
  const row = page.getByRole('row', { name })[which]();
  await row.scrollIntoViewIfNeeded();
  const trigger = row.getByRole('button', { name: 'Plus d’actions' });
  await trigger.click();
  return trigger;
}

const dialog = () => page.getByRole('dialog');

/** Words of the dialog title and buttons drawn on more than one line. */
const brokenWords = () =>
  dialog().evaluate((node) => {
    const broken = [];
    for (const element of node.querySelectorAll('h2, footer button')) {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        if (
          text.parentElement.closest('[aria-hidden="true"]:not([data-shown])')
        )
          continue;
        for (const match of text.data.matchAll(/\S+/g)) {
          const range = document.createRange();
          range.setStart(text, match.index);
          range.setEnd(text, match.index + match[0].length);
          const lines = new Set(
            [...range.getClientRects()].map((rect) => Math.round(rect.top)),
          );
          if (lines.size > 1) broken.push(match[0]);
        }
      }
    }
    return broken;
  });

/** Top edges of the title, the close button and the footer buttons. */
const dialogRows = () =>
  dialog().evaluate((node) => {
    const top = (element) => Math.round(element.getBoundingClientRect().top);
    return {
      title: top(node.querySelector('h2')),
      close: top(node.querySelector('.box-dialog-close')),
      buttons: [...node.querySelectorAll('footer button')].map(top),
    };
  });
const removeButton = (name = 'Supprimer') =>
  dialog().getByRole('button', { name, exact: true });

before(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'polypbase-movement-qa-'));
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
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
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
  page = await context.newPage();
  page.setDefaultTimeout(15_000);
  await page.clock.setFixedTime(new Date(instant));
  await page.goto(new URL('/login?next=%2F', base).href);
  const login = page.locator('.login-screen');
  await login.locator('input[type=email]').fill(admin.email);
  await login.locator('input[type=password]').fill(admin.password);
  await login.locator('button[type=submit]').click();
  await page
    .locator('.pilotage-flow, .organization-choice-page')
    .first()
    .waitFor();
  const profile = await page.evaluate(async () =>
    (await fetch('/api/profile/')).json(),
  );
  organizationId = profile.memberships.find(
    (membership) => membership.role === 'admin',
  ).organization.id;

  const zones = (await api('GET', '/api/thermal-zones/')).data;
  const zoneId = Object.fromEntries(
    (zones.results ?? zones).map((zone) => [zone.name, zone.id]),
  );
  for (const [date, zone] of history) {
    const box = await boxByCode(boxCode);
    const inserted = await api('POST', `/api/boxes/${box.id}/movements/`, {
      date,
      to_thermal_zone_id: zoneId[zone],
      notes: '',
      expected_revision: box.movement_history_revision,
    });
    assert.equal(inserted.status, 200, JSON.stringify(inserted.data));
  }
});

after(async () => {
  await browser?.close();
  await server?.stop();
  if (workspace) await rm(workspace, { recursive: true, force: true });
});

test('previews the last movement: the box is back in its previous location', async () => {
  await openDetails(boxCode);
  const trigger = await openRowMenu(/Cabinet 15 C → Cabinet 10 C/);
  await capture('menu');
  await page
    .getByRole('menuitem', { name: 'Supprimer le déplacement' })
    .click();
  await assert.doesNotReject(
    removeButton().and(page.locator(':enabled')).waitFor(),
  );
  await dialog()
    .getByRole('heading', { name: 'Supprimer ce déplacement ?' })
    .waitFor();
  const text = await dialog().textContent();
  assert.match(text, new RegExp(boxCode));
  assert.match(text, /Les relevés ne changent pas\./);
  assert.doesNotMatch(text, /La boîte|courbe de température/);
  assert.deepEqual(
    await dialog().locator('figure figcaption').allTextContents(),
    ['Avant', 'Après'],
  );
  assert.equal(
    await page.evaluate(() => document.activeElement?.textContent),
    'Annuler',
  );
  // The compact dialog of the approved design: about 460 px wide.
  const width = (await dialog().boundingBox()).width;
  assert.ok(width > 440 && width <= 460, `dialog width ${width}`);
  // At its normal width the close button sits beside the title and the
  // buttons share one row.
  const rows = await dialogRows();
  assert.ok(rows.close < rows.title + 40 && rows.close > rows.title - 40);
  assert.equal(new Set(rows.buttons).size, 1);
  assert.deepEqual(await brokenWords(), []);
  await capture('removal-last');
  await dialog().getByRole('button', { name: 'Annuler' }).click();
  assert.equal(await dialog().count(), 0);
  assert.equal(
    await trigger.evaluate((node) => node === document.activeElement),
    true,
  );
});

test('previews a return that the server removes together', async () => {
  await openRowMenu(/Cabinet 10 C → Cabinet 15 C/);
  await page
    .getByRole('menuitem', { name: 'Supprimer le déplacement' })
    .click();
  await removeButton().and(page.locator(':enabled')).waitFor();
  await dialog()
    .getByRole('heading', { name: 'Supprimer ces 2 déplacements ?' })
    .waitFor();
  await capture('removal-pair');
  await page.keyboard.press('Escape');
  assert.equal(await dialog().count(), 0);
});

test('a location cut short by a resize opens a tooltip above the dialog', async () => {
  await openRowMenu(/Cabinet 15 C → Cabinet 10 C/);
  await page
    .getByRole('menuitem', { name: 'Supprimer le déplacement' })
    .click();
  await removeButton().and(page.locator(':enabled')).waitFor();
  const triggers = dialog().getByRole('button', { name: 'Cabinet 15 C' });
  assert.equal(await triggers.count(), 0);
  // Narrow the dialog after it opened: the bars are measured again.
  await dialog().evaluate((node) => {
    node.style.width = '240px';
  });
  await triggers.first().waitFor();
  // Narrow, every word of the title and the buttons stays whole.
  assert.deepEqual(await brokenWords(), []);
  // Reached from the keyboard, inside the dialog's focus loop.
  for (let step = 0; step < 8; step += 1) {
    if (
      await triggers.first().evaluate((node) => node === document.activeElement)
    )
      break;
    await page.keyboard.press('Shift+Tab');
  }
  assert.equal(
    await triggers.first().evaluate((node) => node === document.activeElement),
    true,
  );
  const tooltip = page.getByRole('tooltip');
  assert.equal(await tooltip.textContent(), 'Cabinet 15 C');
  await capture('removal-tooltip');
  const box = await tooltip.boundingBox();
  assert.ok(box);
  // The tooltip is the topmost element where it shows, above the backdrop.
  // It ignores the pointer, so it takes hits for this one probe only.
  assert.equal(
    await page.evaluate(
      ([x, y]) => {
        const node = document.querySelector('[role="tooltip"]');
        node.style.pointerEvents = 'auto';
        const hit = document.elementFromPoint(x, y)?.getAttribute('role');
        node.style.pointerEvents = '';
        return hit ?? null;
      },
      [box.x + box.width / 2, box.y + box.height / 2],
    ),
    'tooltip',
  );
  await page.keyboard.press('Escape');
  assert.equal(await tooltip.count(), 0);
  assert.equal(await dialog().count(), 1);
  await page.keyboard.press('Escape');
  assert.equal(await dialog().count(), 0);
});

test('removes a middle movement and keeps it in the journal', async () => {
  const before = await boxByCode(boxCode);
  const target = before.movements.find((movement) =>
    movement.moved_at.startsWith('2026-09-07'),
  );
  assert.ok(target, 'the synthetic movement of 7 Sept. exists');
  // Two rows go from Cabinet 10 C to Cabinet 15 C: 7 Sept. is the older one.
  await openRowMenu(/Cabinet 10 C → Cabinet 15 C/, 'last');
  await page
    .getByRole('menuitem', { name: 'Supprimer le déplacement' })
    .click();
  await removeButton().and(page.locator(':enabled')).waitFor();
  await dialog()
    .getByRole('heading', { name: 'Supprimer ce déplacement ?' })
    .waitFor();
  await dialog().getByLabel('Motif (facultatif)').fill('Saisie en double');
  await capture('removal-middle');

  const apply = `**/movements/${target.id}/removal/apply/`;
  const sent = [];
  const unknown = () =>
    dialog().getByText('Résultat inconnu.', { exact: true }).waitFor();
  // The request never reaches Django: the box still holds the movement.
  await page.route(
    apply,
    (route) => {
      sent.push(route.request().postDataJSON());
      return route.abort('connectionreset');
    },
    { times: 1 },
  );
  await removeButton().click();
  await unknown();
  assert.equal(await dialog().getByRole('alert').count(), 0);
  const reason = dialog().getByLabel('Motif (facultatif)');
  assert.equal(await reason.inputValue(), 'Saisie en double');
  assert.equal(await reason.isDisabled(), true);
  await capture('removal-unknown');
  // Closed and reopened, the dialog keeps the request it sent.
  await dialog().getByRole('button', { name: 'Annuler' }).click();
  await openRowMenu(/Cabinet 10 C → Cabinet 15 C/, 'last');
  await page
    .getByRole('menuitem', { name: 'Supprimer le déplacement' })
    .click();
  await unknown();
  // Django writes but the answer is lost: a fresh read proves the removal.
  await page.route(
    apply,
    async (route) => {
      sent.push(route.request().postDataJSON());
      await route.fetch();
      await route.abort('connectionreset');
    },
    { times: 1 },
  );
  await removeButton('Réessayer').and(page.locator(':enabled')).click();
  await dialog().waitFor({ state: 'detached' });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0], 'the retry is the same request');
  assert.equal(sent[0].reason, 'Saisie en double');

  const afterRemoval = await boxByCode(boxCode);
  assert.equal(
    afterRemoval.movements.some((movement) => movement.id === target.id),
    false,
  );
  assert.equal(afterRemoval.movements.length, before.movements.length - 1);
  // Details follows the corrected history; the next move now leaves Cabinet 10 C.
  await page
    .getByRole('row', { name: /Cabinet 10 C → Cabinet 20 C/ })
    .waitFor();
  assert.equal(
    await page
      .getByRole('row', { name: /Cabinet 15 C → Cabinet 20 C/ })
      .count(),
    0,
  );
  const journal = await api(
    'GET',
    `/api/boxes/${afterRemoval.id}/modifications/`,
  );
  assert.ok(
    JSON.stringify(journal.data).includes('box_movement_removed'),
    'the removal receipt is in the journal',
  );
});

test('refuses an unproven movement with its date and Close only', async () => {
  await openDetails(unprovenBoxCode);
  await openRowMenu(/Déplacement/);
  await page
    .getByRole('menuitem', { name: 'Supprimer le déplacement' })
    .click();
  await dialog()
    .getByRole('heading', { name: 'Suppression impossible' })
    .waitFor();
  assert.equal(
    await dialog().getByRole('alert').textContent(),
    'Les emplacements autour du 18 avr. 2026 sont incertains.',
  );
  // The close button of the heading and Close.
  assert.deepEqual(
    await dialog()
      .getByRole('button')
      .evaluateAll((nodes) =>
        nodes.map(
          (node) => node.getAttribute('aria-label') ?? node.textContent,
        ),
      ),
    ['Fermer', 'Fermer'],
  );
  assert.equal(await dialog().locator('figure, input').count(), 0);
  await capture('removal-refusal');
  await dialog()
    .locator('footer')
    .getByRole('button', { name: 'Fermer' })
    .click();
});

test('moves a movement to another week as a day without time', async () => {
  await openDetails(boxCode);
  const before = await boxByCode(boxCode);
  const target = before.movements.find((movement) =>
    movement.moved_at.startsWith('2026-10-05'),
  );
  assert.ok(target, 'the synthetic movement of 5 Oct. exists');
  // An older movement: offered to an Admin on desktop for its date only.
  await openRowMenu(/Cabinet 10 C → Cabinet 20 C/);
  await page.getByRole('menuitem', { name: 'Corriger le déplacement' }).click();
  const editor = dialog();
  await editor
    .getByRole('heading', { name: 'Corriger le déplacement' })
    .waitFor();
  // The device is in Paris: the labels do not repeat it.
  const day = editor.getByLabel('Date', { exact: true });
  const time = editor.getByLabel('Heure', { exact: true });
  // An older movement: no destination field, and nothing read only.
  assert.equal(await editor.locator('select, [readonly]').count(), 0);
  assert.deepEqual(
    await editor.locator('figure figcaption').allTextContents(),
    ['Avant', 'Après'],
  );
  const width = (await editor.boundingBox()).width;
  assert.ok(width > 440 && width <= 460, `dialog width ${width}`);
  assert.equal(await day.inputValue(), '2026-10-05');
  assert.equal(await time.inputValue(), '12:00:00');
  // Positions inside the editor, so page scrolling does not count.
  const layout = () =>
    editor.evaluate((form) => {
      const top = form.getBoundingClientRect().top;
      return [...form.querySelectorAll('input, textarea, select')]
        .filter((node) => node.type !== 'time')
        .map((node) => {
          const box = node.getBoundingClientRect();
          return [box.left, box.top - top, box.width, box.height];
        });
    });
  const fields = await layout();
  // An empty day stays in its own field: the time keeps its value.
  const save = editor.getByRole('button', { name: 'Enregistrer' });
  assert.equal(await save.isDisabled(), true, 'nothing changed yet');
  await day.fill('');
  await editor.getByText('Indiquez une date valide.').waitFor();
  assert.equal(await time.inputValue(), '12:00:00');
  assert.equal(await save.isDisabled(), true);
  // The bars keep the recorded day, never the empty one.
  assert.equal(await editor.locator('figure s, figure del').count(), 0);
  await capture('correction-invalid-day');
  await day.fill('2026-10-12');
  // The time steps aside without moving the other fields.
  await time.waitFor({ state: 'hidden' });
  assert.deepEqual(await layout(), fields);
  assert.match(await editor.textContent(), /12 oct\. 2026/);
  assert.equal(await save.isDisabled(), false);
  await capture('correction');
  // Narrowed to tablet width, the draft waits with what was typed.
  await page.setViewportSize({ width: 1000, height: 1000 });
  const note = 'Seul un administrateur sur ordinateur peut enregistrer.';
  await editor.getByText(note, { exact: false }).waitFor();
  assert.equal(await day.inputValue(), '2026-10-12');
  assert.equal(
    await editor.getByRole('button', { name: 'Annuler' }).isDisabled(),
    false,
  );
  await capture('correction-access-lost');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await editor.getByText(note, { exact: false }).waitFor({ state: 'detached' });
  await save.click();
  await editor.waitFor({ state: 'detached' });

  const corrected = (await boxByCode(boxCode)).movements.find(
    (movement) => movement.id === target.id,
  );
  // Stored at noon Europe/Paris on the chosen day.
  assert.equal(
    new Date(corrected.moved_at).toISOString(),
    '2026-10-12T10:00:00.000Z',
  );
  assert.equal(corrected.revision, target.revision + 1);
  await page
    .getByRole('row', { name: /Cabinet 10 C → Cabinet 20 C/ })
    .getByText('12 oct. 2026, 12:00')
    .waitFor();
});

test('refuses a day past the next movement with its date', async () => {
  await openRowMenu(/Cabinet 10 C → Cabinet 20 C/);
  await page.getByRole('menuitem', { name: 'Corriger le déplacement' }).click();
  const editor = dialog();
  await editor.getByLabel('Date', { exact: true }).fill('2026-11-02');
  await editor.getByRole('button', { name: 'Enregistrer' }).click();
  assert.match(
    await editor.getByRole('alert').textContent(),
    /dépasse le déplacement du 26 oct\. 2026/,
  );
  await editor.getByRole('button', { name: 'Annuler' }).click();
});

test('keeps a removal sent before the dialog closed and retries it exactly', async () => {
  await openDetails(boxCode);
  const before = await boxByCode(boxCode);
  const target = before.movements.find((movement) =>
    movement.moved_at.startsWith('2026-10-26'),
  );
  assert.ok(target, 'the synthetic movement of 26 Oct. exists');
  await openRowMenu(/Cabinet 20 C → Cabinet 10 C/);
  await page
    .getByRole('menuitem', { name: 'Supprimer le déplacement' })
    .click();
  await removeButton().and(page.locator(':enabled')).waitFor();
  await dialog().getByLabel('Motif (facultatif)').fill('Doublon');

  const apply = `**/movements/${target.id}/removal/apply/`;
  const sent = [];
  let arrived;
  const reached = new Promise((resolve) => {
    arrived = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let lost;
  const answered = new Promise((resolve) => {
    lost = resolve;
  });
  // Django writes the removal while the dialog is gone; its answer is lost.
  await page.route(
    apply,
    async (route) => {
      sent.push(route.request().postDataJSON());
      arrived();
      await gate;
      await route.fetch();
      await route.abort('connectionreset');
      lost();
    },
    { times: 1 },
  );
  await removeButton().click();
  await reached;
  // Narrowed below the desktop width, the box sheet unmounts the dialog.
  await page.setViewportSize({ width: 1000, height: 1000 });
  await dialog().waitFor({ state: 'detached' });
  release();
  await answered;
  // Back on desktop the dialog opens again. Its first box read fails too:
  // only a retry can tell the result.
  await page.route(`**/api/boxes/${before.id}/`, (route) => route.abort(), {
    times: 1,
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await dialog().getByText('Résultat inconnu.', { exact: true }).waitFor();
  const reason = dialog().getByLabel('Motif (facultatif)');
  assert.equal(await reason.inputValue(), 'Doublon');
  assert.equal(await reason.isDisabled(), true);
  await page.route(
    apply,
    (route) => {
      sent.push(route.request().postDataJSON());
      return route.continue();
    },
    { times: 1 },
  );
  await removeButton('Réessayer').and(page.locator(':enabled')).click();
  await dialog().waitFor({ state: 'detached' });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0], 'the retry is the same request');
  assert.equal(sent[0].reason, 'Doublon');

  // Django replayed the first removal: one row is gone, and only that one.
  const afterRemoval = await boxByCode(boxCode);
  assert.equal(afterRemoval.movements.length, before.movements.length - 1);
  assert.deepEqual(
    afterRemoval.movements.map((movement) => movement.id).sort(),
    before.movements
      .map((movement) => movement.id)
      .filter((id) => id !== target.id)
      .sort(),
  );
  await page
    .getByRole('row', { name: /Cabinet 20 C → Cabinet 15 C/ })
    .waitFor();
});

test('completes a removal answered while the dialog was closed', async () => {
  await openDetails(boxCode);
  const before = await boxByCode(boxCode);
  const target = before.movements.find((movement) =>
    movement.moved_at.startsWith('2026-11-09'),
  );
  assert.ok(target, 'the synthetic movement of 9 Nov. exists');
  await openRowMenu(/Cabinet 20 C → Cabinet 15 C/);
  await page
    .getByRole('menuitem', { name: 'Supprimer le déplacement' })
    .click();
  await removeButton().and(page.locator(':enabled')).waitFor();

  const removal = `/movements/${target.id}/removal/`;
  const requests = [];
  const track = (request) => {
    if (request.url().includes(removal)) requests.push(request.url());
  };
  page.on('request', track);
  let arrived;
  const reached = new Promise((resolve) => {
    arrived = resolve;
  });
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let done;
  const answered = new Promise((resolve) => {
    done = resolve;
  });
  // Django removes and answers 200 while the dialog is gone.
  await page.route(
    `**${removal}apply/`,
    async (route) => {
      arrived();
      await gate;
      await route.continue();
      done();
    },
    { times: 1 },
  );
  await removeButton().click();
  await reached;
  await page.setViewportSize({ width: 1000, height: 1000 });
  await dialog().waitFor({ state: 'detached' });
  release();
  await answered;
  await page
    .getByRole('status')
    .filter({ hasText: 'Déplacement supprimé.' })
    .waitFor({ state: 'attached' });
  await page.setViewportSize({ width: 1440, height: 1000 });
  // Back on desktop the removal is done: no dialog, no second request.
  await page
    .getByRole('row', { name: /Cabinet 20 C → Cabinet 10 C/ })
    .waitFor();
  assert.equal(await dialog().count(), 0);
  assert.equal(
    await page
      .getByRole('status')
      .filter({ hasText: 'Déplacement supprimé.' })
      .count(),
    1,
  );
  page.off('request', track);
  assert.equal(requests.length, 1, requests.join('\n'));
  assert.match(requests[0], /apply\/$/);

  const afterRemoval = await boxByCode(boxCode);
  assert.equal(afterRemoval.movements.length, before.movements.length - 1);
  assert.equal(
    afterRemoval.movements.some((movement) => movement.id === target.id),
    false,
  );
});

test('a phone corrects the latest movement in the same dialog, with hold-to-save', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  try {
    await openDetails(boxCode);
    const trigger = page
      .getByRole('row')
      .getByRole('button', { name: 'Plus d’actions' })
      .first();
    await trigger.scrollIntoViewIfNeeded();
    await trigger.click();
    await page
      .getByRole('menuitem', { name: 'Corriger le déplacement' })
      .click();
    const editor = dialog();
    await editor
      .getByRole('heading', { name: 'Corriger le déplacement' })
      .waitFor();
    const box = await editor.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390, 'inside the screen');
    // The latest movement: its destination can be corrected.
    assert.equal(await editor.locator('select').count(), 1);
    const day = editor.getByLabel('Date', { exact: true });
    const time = editor.getByLabel('Heure', { exact: true });
    const [dayBox, timeBox] = [
      await day.boundingBox(),
      await time.boundingBox(),
    ];
    assert.equal(Math.round(dayBox.y), Math.round(timeBox.y), 'side by side');
    // Saving is held, never a plain submit.
    const save = editor.getByRole('button', {
      name: 'Maintenir pour modifier',
    });
    assert.equal(await save.isDisabled(), true);
    await editor.getByLabel('Note').fill('Note corrigée');
    assert.equal(await save.isDisabled(), false);
    // The buttons share the row and every word stays whole.
    assert.deepEqual(await brokenWords(), []);
    const rows = await dialogRows();
    assert.equal(new Set(rows.buttons).size, 1);
    await capture('correction-phone');
    await editor.getByRole('button', { name: 'Annuler' }).click();
    await editor.waitFor({ state: 'detached' });
    assert.equal(
      await trigger.evaluate((node) => node === document.activeElement),
      true,
      'focus is back on the menu button',
    );
  } finally {
    await page.setViewportSize({ width: 1440, height: 1000 });
  }
});

for (const [label, width, height, save] of [
  ['a 1024 px desktop', 1024, 768, 'Enregistrer'],
  ['a portrait tablet', 820, 1180, 'Maintenir pour modifier'],
]) {
  test(`${label} shows the same compact correction dialog`, async () => {
    await page.setViewportSize({ width, height });
    try {
      await openDetails(boxCode);
      const trigger = page
        .getByRole('row')
        .getByRole('button', { name: 'Plus d’actions' })
        .first();
      await trigger.scrollIntoViewIfNeeded();
      await trigger.click();
      await page
        .getByRole('menuitem', { name: 'Corriger le déplacement' })
        .click();
      const editor = dialog();
      await editor
        .getByRole('heading', { name: 'Corriger le déplacement' })
        .waitFor();
      const box = await editor.boundingBox();
      assert.ok(
        box.width > 440 && box.width <= 460,
        `dialog width ${box.width}`,
      );
      assert.ok(box.y >= 0 && box.y + box.height <= height, 'fits the screen');
      assert.equal(
        await editor.getByRole('button', { name: save }).isDisabled(),
        true,
      );
      assert.deepEqual(await brokenWords(), []);
      await capture(`correction-${width}`);
      await page.keyboard.press('Escape');
      await editor.waitFor({ state: 'detached' });
      assert.equal(
        await trigger.evaluate((node) => node === document.activeElement),
        true,
        'Escape returns the focus to the menu button',
      );
    } finally {
      await page.setViewportSize({ width: 1440, height: 1000 });
    }
  });
}
