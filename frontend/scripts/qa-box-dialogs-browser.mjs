import assert from 'node:assert/strict';
import { test } from 'node:test';
import react from '@vitejs/plugin-react';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const cases = [
  ['move', 'Emplacement actuel', 'Zone démo A'],
  ['subculture', 'Disponible', '12 polypes'],
  ['deactivate', 'Emplacement actuel', 'Zone démo A'],
  ['reactivate', 'Dernier emplacement connu', 'Zone démo A'],
  ['reactivate-empty'],
];
test('box dialogs share a compact identity and usable controls at 1440 and 390 px', async () => {
  const server = await createServer({
    configFile: false,
    envDir: false,
    plugins: [react()],
    server: { host: '127.0.0.1', port: 0 },
    define: { __API_PROXY_ORIGIN__: 'null' },
  });
  const capture = process.argv.includes('--capture');
  let browser;
  try {
    await server.listen();
    browser = await chromium.launch();
    for (const width of [1440, 390]) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 1000 },
      });
      const errors = [];
      page.setDefaultTimeout(5000);
      page.on('pageerror', (error) => errors.push(error.message));
      await page.route('**/api/boxes/1/subcultures/code-preview/**', (route) =>
        route.fulfill({
          json: {
            reserved: false,
            children: [
              { position: 1, global_code: 'DEMO.002', box_number: '002' },
            ],
          },
        }),
      );
      for (const [action, label, value] of cases) {
        await page.goto(
          new URL(
            `/scripts/fixtures/box-dialogs.html?action=${action}`,
            server.resolvedUrls.local[0],
          ).href,
        );
        const dialog = page.getByRole('dialog');
        const identity = dialog
          .getByText('DEMO.001', { exact: true })
          .locator('../..');
        if (action === 'reactivate-empty') {
          assert.equal(await identity.locator('dt, dd').count(), 0);
          assert.equal(await identity.getByRole('button').count(), 0);
          const zone = dialog.getByRole('combobox');
          assert.equal(await zone.evaluate((node) => node.required), true);
          assert.equal(await zone.inputValue(), '');
          assert.ok(await dialog.locator('button[type="submit"]').isDisabled());
          if (capture)
            await page.screenshot({
              path: `../.local-docs/${action}-${width}.png`,
            });
          assert.deepEqual(errors, []);
          continue;
        }
        assert.equal(await identity.locator('dt').textContent(), label);
        assert.equal(await identity.locator('dd > span').textContent(), value);
        assert.equal(await identity.locator('a').count(), 0);
        assert.deepEqual(
          await identity.evaluate((node) => {
            const styles = getComputedStyle(node);
            return [
              styles.backgroundColor,
              styles.borderLeftWidth,
              styles.borderBottomWidth,
            ];
          }),
          ['rgba(0, 0, 0, 0)', '0px', '1px'],
        );
        assert.ok(
          await dialog.evaluate((node) => node.clientWidth >= node.scrollWidth),
        );
        assert.ok(
          await dialog
            .locator('form')
            .evaluate((node) => node.clientWidth >= node.scrollWidth),
        );
        assert.equal(await dialog.locator('details').count(), 0);
        if (action === 'reactivate') {
          assert.equal(await identity.locator('dd > span').count(), 1);
          assert.equal(
            await dialog
              .getByText('Dernier emplacement connu : Zone démo A', {
                exact: true,
              })
              .count(),
            0,
          );
        }
        if (capture)
          await page.screenshot({
            path: `../.local-docs/${action}-${width}.png`,
          });
        if (action === 'subculture') await checkSubculture(dialog, page);
        if (action === 'reactivate') await checkReuse(dialog, page);
        assert.deepEqual(errors, []);
      }
      await page.close();
    }
  } finally {
    await browser?.close();
    await server.close();
  }
});

async function checkSubculture(dialog, page) {
  const checkbox = dialog.getByRole('checkbox');
  assert.ok(await checkbox.isChecked());
  assert.ok(
    await checkbox.evaluate((input) => {
      const control = input.getBoundingClientRect();
      const label = input.parentElement
        .querySelector('span')
        .getBoundingClientRect();
      const field = input.form.querySelector('select').getBoundingClientRect();
      return (
        control.width < 24 &&
        control.height < 24 &&
        control.right < label.left &&
        Math.abs(control.left - field.left) < 2 &&
        Math.abs(control.bottom + control.top - label.bottom - label.top) < 2 &&
        label.height < 25
      );
    }),
    'native checkbox starts at the form edge, left of its single-line label',
  );
  const submit = dialog.locator('button[type="submit"]');
  await submit.click();
  assert.equal(
    await page.evaluate(
      () => window.submission.children[0].copy_planned_weekday,
    ),
    true,
  );
  await checkbox.focus();
  await page.keyboard.press('Space');
  assert.equal(await checkbox.isChecked(), false);
  await submit.click();
  assert.equal(
    await page.evaluate(
      () => window.submission.children[0].copy_planned_weekday,
    ),
    false,
  );
}

async function checkReuse(dialog, page) {
  const submit = dialog.locator('button[type="submit"]');
  assert.ok(await submit.isDisabled());
  await page.keyboard.press('Tab');
  const reuse = dialog.getByRole('button', { name: 'Réutiliser', exact: true });
  assert.equal(
    await reuse.locator('..').evaluate((node) => node.tagName),
    'DD',
  );
  assert.equal(
    await reuse.locator('..').locator('> span').textContent(),
    'Zone démo A',
  );
  assert.ok(
    await reuse.evaluate(
      (node) =>
        node.matches(':focus-visible') &&
        getComputedStyle(node).boxShadow !== 'none',
    ),
  );
  await page.keyboard.press('Enter');
  assert.equal(await dialog.getByRole('combobox').inputValue(), '12');
  assert.ok(await submit.isEnabled());
}
